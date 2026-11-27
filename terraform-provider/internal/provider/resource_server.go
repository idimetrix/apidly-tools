package provider

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/hashicorp/terraform-plugin-framework-timeouts/resource/timeouts"
	"github.com/hashicorp/terraform-plugin-framework-validators/int64validator"
	"github.com/hashicorp/terraform-plugin-framework-validators/mapvalidator"
	"github.com/hashicorp/terraform-plugin-framework-validators/setvalidator"
	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/booldefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/boolplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/int64planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/listplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/mapplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/objectplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/setplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringdefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/tfsdk"
	"github.com/hashicorp/terraform-plugin-framework/types"
	"github.com/hashicorp/terraform-plugin-go/tftypes"

	"github.com/apidly/terraform-provider-apidly/internal/client"
)

var (
	_ resource.Resource                = (*serverResource)(nil)
	_ resource.ResourceWithImportState = (*serverResource)(nil)
	_ resource.ResourceWithModifyPlan  = (*serverResource)(nil)
)

// NewServerResource is the apidly_server factory.
func NewServerResource() resource.Resource { return &serverResource{} }

type serverResource struct{ c *client.Client }

var serverErr = errOpts{Scope: "servers", Resource: "apidly_server"}

const (
	serverCreateTimeout = 60 * time.Minute
	serverUpdateTimeout = 20 * time.Minute
	serverDeleteTimeout = 20 * time.Minute
)

var (
	tagPattern     = regexp.MustCompile(`^[a-z0-9][a-z0-9._:-]{0,31}$`)
	envNamePattern = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)
	rfc3339Pattern = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$`)
	hhmmPattern    = regexp.MustCompile(`^([01]\d|2[0-3]):([0-5]\d)$`)
	usdValidator   = stringvalidator.RegexMatches(regexp.MustCompile(client.USDPattern), "must be a dollar amount such as 1.25 (up to 6 decimals)")
)

func (r *serverResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_server"
}

func constraintsSchemaAttributes() map[string]schema.Attribute {
	return map[string]schema.Attribute{
		"region":         schema.StringAttribute{Optional: true, Validators: []validator.String{stringvalidator.OneOf("na", "eu", "ap", "other")}},
		"hosting":        schema.StringAttribute{Optional: true, Validators: []validator.String{stringvalidator.OneOf("datacenter", "independent")}},
		"reliability":    schema.StringAttribute{Optional: true},
		"min_cpu_cores":  schema.Int64Attribute{Optional: true, Validators: []validator.Int64{int64validator.Between(1, 512)}},
		"min_ram_gb":     schema.Int64Attribute{Optional: true, Validators: []validator.Int64{int64validator.Between(1, 4096)}},
		"min_down_mbps":  schema.Int64Attribute{Optional: true, Validators: []validator.Int64{int64validator.Between(1, 100000)}},
		"min_up_mbps":    schema.Int64Attribute{Optional: true, Validators: []validator.Int64{int64validator.Between(1, 100000)}},
		"min_cuda_major": schema.Int64Attribute{Optional: true, Validators: []validator.Int64{int64validator.Between(11, 30)}},
		"direct_ports":   schema.BoolAttribute{Optional: true},
	}
}

func (r *serverResource) Schema(ctx context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	useState := []planmodifier.String{stringplanmodifier.UseStateForUnknown()}
	useStateInt := []planmodifier.Int64{int64planmodifier.UseStateForUnknown()}
	replaceStr := []planmodifier.String{stringplanmodifier.RequiresReplace()}
	computedStr := func(desc string) schema.StringAttribute {
		return schema.StringAttribute{Computed: true, Description: desc}
	}
	stableStr := func(desc string) schema.StringAttribute {
		return schema.StringAttribute{Computed: true, Description: desc, PlanModifiers: useState}
	}
	stableInt := func(desc string) schema.Int64Attribute {
		return schema.Int64Attribute{Computed: true, Description: desc, PlanModifiers: useStateInt}
	}

	resp.Schema = schema.Schema{
		Description: "A GPU server. Billed while it exists; see power_state for how Terraform treats starts and stops.",
		Attributes: map[string]schema.Attribute{
			"id":            stableStr("Server id."),
			"deployment_id": stableStr("Id of the server request (deployment)."),
			"label": schema.StringAttribute{Required: true, Description: "Label, 1 to 60 characters. Changes in place.",
				Validators: []validator.String{stringvalidator.LengthBetween(1, 60)}},
			"plan_id": schema.StringAttribute{Required: true, PlanModifiers: replaceStr,
				Description: "Plan id (see data.apidly_plans). A change replaces the server.",
				Validators:  []validator.String{stringvalidator.LengthBetween(1, 64)}},
			"template_id": schema.StringAttribute{Required: true, PlanModifiers: replaceStr,
				Description: "Template id; use data.apidly_template.x.id to go from a slug to an id. A change replaces the server.",
				Validators:  []validator.String{stringvalidator.LengthBetween(1, 64)}},
			"disk_gb": schema.Int64Attribute{Required: true, Description: "Disk size in GB (1 to 2000). There is no resize: a change replaces the server.",
				PlanModifiers: []planmodifier.Int64{int64planmodifier.RequiresReplace()},
				Validators:    []validator.Int64{int64validator.Between(1, 2000)}},
			"ssh_key_ids": schema.SetAttribute{Optional: true, Computed: true, ElementType: types.StringType,
				Description:   "SSH key ids to install. Left out: the organization's default keys are installed and read back. [] installs none. A change replaces the server.",
				PlanModifiers: []planmodifier.Set{setplanmodifier.UseStateForUnknown(), setplanmodifier.RequiresReplace()}},
			"env": schema.MapAttribute{Optional: true, Sensitive: true, ElementType: types.StringType,
				Description:   "Environment variables. Values are never returned by the API; drift is detected on the key names only. secret:NAME references pass through. A change replaces the server.",
				PlanModifiers: []planmodifier.Map{mapplanmodifier.RequiresReplace()},
				Validators: []validator.Map{
					mapvalidator.KeysAre(stringvalidator.RegexMatches(envNamePattern, "must be a variable name (letters, digits, _; not starting with a digit; up to 64)")),
					mapvalidator.ValueStringsAre(stringvalidator.LengthAtMost(4096)),
				}},
			"volume_id": schema.StringAttribute{Optional: true, PlanModifiers: replaceStr, Description: "Volume to mount. A change replaces the server.",
				Validators: []validator.String{stringvalidator.LengthBetween(1, 64)}},
			"volume_mount_path": schema.StringAttribute{Optional: true, PlanModifiers: replaceStr, Description: "Where the volume is mounted; needs volume_id.",
				Validators: []validator.String{stringvalidator.AlsoRequires(path.MatchRoot("volume_id"))}},
			"constraints": schema.SingleNestedAttribute{Optional: true, Attributes: constraintsSchemaAttributes(),
				Description:   "Hardware needs for the machine. Create-only: kept in state as sent. A change replaces the server.",
				PlanModifiers: []planmodifier.Object{objectplanmodifier.RequiresReplace()}},
			"pricing": schema.StringAttribute{Optional: true, Computed: true, Default: stringdefault.StaticString("on_demand"),
				Description:   "on_demand (default) or interruptible (may be switched off for the account). A change replaces the server.",
				PlanModifiers: replaceStr, Validators: []validator.String{stringvalidator.OneOf("on_demand", "interruptible")}},
			"fallback_plan_ids": schema.ListAttribute{Optional: true, ElementType: types.StringType,
				Description:   "Plans to try in order when plan_id is out of stock. Create-only.",
				PlanModifiers: []planmodifier.List{listplanmodifier.RequiresReplace()}},
			"allow_self_stop": schema.BoolAttribute{Optional: true, Computed: true, Default: booldefault.StaticBool(false),
				Description: "The server may stop itself with its own token. Create-only.", PlanModifiers: []planmodifier.Bool{boolplanmodifier.RequiresReplace()}},
			"web_terminal": schema.BoolAttribute{Optional: true, Computed: true, Default: booldefault.StaticBool(false),
				Description: "Browser terminal (the feature may be switched off). Create-only.", PlanModifiers: []planmodifier.Bool{boolplanmodifier.RequiresReplace()}},
			"tags": schema.SetAttribute{Optional: true, Computed: true, ElementType: types.StringType,
				Description:   "Up to 10 tags (1-32 characters of a-z 0-9 - _ . :, first a letter or digit). Changes in place. The provider adds no tags of its own.",
				PlanModifiers: []planmodifier.Set{setplanmodifier.UseStateForUnknown()},
				Validators: []validator.Set{setvalidator.SizeAtMost(10),
					setvalidator.ValueStringsAre(stringvalidator.RegexMatches(tagPattern, "must be 1-32 characters of a-z 0-9 - _ . :, starting with a letter or digit"))}},
			"note": schema.StringAttribute{Optional: true, Description: "Plain-text note, up to 2000 characters. Changes in place; removing it clears it.",
				Validators: []validator.String{stringvalidator.LengthBetween(1, 2000)}},
			"auto_extend": schema.BoolAttribute{Optional: true, Computed: true,
				Description:   "Move the server to a new machine shortly before its machine's rental period ends (disk contents are not moved). Not offered with a volume or a reserved term.",
				PlanModifiers: []planmodifier.Bool{boolplanmodifier.UseStateForUnknown()}},
			"keep_on_start_error": schema.BoolAttribute{Optional: true, Computed: true,
				Description:   "Never close this server automatically on a fatal start error.",
				PlanModifiers: []planmodifier.Bool{boolplanmodifier.UseStateForUnknown()}},
			"automation": schema.SingleNestedAttribute{Optional: true, Attributes: automationSchemaAttrs(false),
				Description: "Automatic stop and destroy rules this configuration manages. Left out: the organization's default automatic stop applies " +
					"(see automation_rules) and Terraform does not touch the rules. automation = {} opts out of the defaults at create. " +
					"Only the rules set here are kept in line with the configuration; removing one clears it."},
			"automation_rules": schema.SingleNestedAttribute{Computed: true, Attributes: automationSchemaAttrs(true),
				Description: "The rules in force on the server, read back (organization defaults included)."},
			"power_state": schema.StringAttribute{Optional: true, Computed: true,
				Description: "running or stopped. Left out, Terraform never starts or stops the server, so an automatic stop (idle, max runtime, schedule, spend cap) " +
					"is not undone by the next apply. Set, apply starts or stops the server to match.",
				PlanModifiers: useState, Validators: []validator.String{stringvalidator.OneOf("running", "stopped")}},
			"status":                  computedStr("API status (ten values; power_state folds them)."),
			"status_reason":           computedStr("Machine-readable reason, for example rental_ended."),
			"status_message":          computedStr(""),
			"start_error":             computedStr(""),
			"start_warning":           computedStr(""),
			"gpu_model":               stableStr(""),
			"gpu_count":               stableInt(""),
			"vram_gb":                 stableInt(""),
			"vcpus":                   stableInt(""),
			"ram_gb":                  stableInt(""),
			"region":                  stableStr("Country the server runs in."),
			"region_code":             stableStr("ISO 3166-1 alpha-2 code."),
			"continent":               stableStr(""),
			"hourly_price_micros":     stableStr("Price per running hour, integer micros (millionths of a dollar) as a string."),
			"hourly_price_usd":        stableStr(""),
			"storage_hourly_micros":   stableStr("Storage price per hour for the whole disk, micros."),
			"storage_hourly_usd":      stableStr(""),
			"max_hourly_price_micros": stableStr("Interruptible: the most charged per hour of compute."),
			"max_hourly_price_usd":    stableStr(""),
			"available_until":         computedStr("When the machine's rental period ends."),
			"interrupted_at":          computedStr("Interruptible: when the server was last paused because demand rose; null otherwise."),
			"reserved_until":          computedStr("End of a reserved (prepaid) term on this server; null without one."),
			"launch_mode":             stableStr("ssh, jupyter or app: how the template starts."),
			"started_at":              computedStr(""),
			"stopped_at":              computedStr(""),
			"created_at":              stableStr(""),
			"connection_info": schema.StringAttribute{Computed: true, Sensitive: true,
				Description: "Connection details as JSON (only while running). Read with jsondecode(). Sensitive: for a key whose creator may see them it carries " +
					"the app's sign-in details (a password or an access token). Named connection_info because connection is reserved by Terraform."},
			"wait_for_running": schema.BoolAttribute{Optional: true, Computed: true, Default: booldefault.StaticBool(true),
				Description: "Create waits until the server is running (default true). False returns as soon as the server exists."},
			"max_hourly_usd": schema.StringAttribute{Optional: true, Validators: []validator.String{usdValidator},
				Description: "Guard: plan and create fail, with nothing sent, when the plan's hourly price (compute plus storage for disk_gb) is higher."},
			"timeouts": timeouts.Attributes(ctx, timeouts.Opts{Create: true, Update: true, Delete: true}),
		},
	}
}

func (r *serverResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData, &resp.Diagnostics)
}

func (r *serverResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
}

// ---- price ----

// planHourlyMicros is the plan's price per hour for this server: compute (on-demand or interruptible) plus storage.
func (r *serverResource) planHourlyMicros(ctx context.Context, planID, pricing string, diskGb int64) (int64, *client.Plan, error) {
	pl, err := r.c.FindPlan(ctx, planID)
	if err != nil {
		return 0, nil, err
	}
	if pl == nil {
		return 0, nil, fmt.Errorf("plan %q is not in GET /plans", planID)
	}
	computeS := pl.HourlyPriceMicros
	if pricing == "interruptible" {
		if pl.InterruptibleHourlyPriceMicros == nil {
			return 0, pl, fmt.Errorf("plan %q has no interruptible price right now", planID)
		}
		computeS = *pl.InterruptibleHourlyPriceMicros
	}
	compute, err := client.ParseMicros(computeS)
	if err != nil {
		return 0, pl, err
	}
	var perGb int64
	if pl.StorageHourlyMicrosPerGb != "" {
		if perGb, err = client.ParseMicros(pl.StorageHourlyMicrosPerGb); err != nil {
			return 0, pl, err
		}
	}
	return compute + perGb*diskGb, pl, nil
}

// ModifyPlan shows the hourly price of a new server and enforces max_hourly_usd at plan time.
func (r *serverResource) ModifyPlan(ctx context.Context, req resource.ModifyPlanRequest, resp *resource.ModifyPlanResponse) {
	if req.Plan.Raw.IsNull() {
		return
	}
	var plan, config serverModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.Config.Get(ctx, &config)...)
	if resp.Diagnostics.HasError() {
		return
	}
	creating := req.State.Raw.IsNull()
	var state serverModel
	if !creating {
		resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	}

	if !creating || r.c == nil || plan.PlanID.IsUnknown() || plan.DiskGb.IsUnknown() || plan.Pricing.IsUnknown() || plan.MaxHourlyUsd.IsUnknown() {
		return
	}
	price, _, err := r.planHourlyMicros(ctx, plan.PlanID.ValueString(), plan.Pricing.ValueString(), plan.DiskGb.ValueInt64())
	if err != nil {
		if !plan.MaxHourlyUsd.IsNull() {
			resp.Diagnostics.AddAttributeError(path.Root("max_hourly_usd"), "Could not check the price", err.Error())
		} else {
			resp.Diagnostics.AddWarning("Could not show the price of this server", err.Error())
		}
		return
	}
	if max, ok := usdToMicrosDiag(plan.MaxHourlyUsd, path.Root("max_hourly_usd"), &resp.Diagnostics); ok && price > max {
		resp.Diagnostics.AddAttributeError(path.Root("max_hourly_usd"), "The server costs more than max_hourly_usd",
			fmt.Sprintf("Plan %s costs $%s/hour with %d GB of disk, above max_hourly_usd = %s. Nothing was sent.",
				plan.PlanID.ValueString(), client.MicrosToUSD(price), plan.DiskGb.ValueInt64(), plan.MaxHourlyUsd.ValueString()))
		return
	}
	resp.Diagnostics.AddWarning("apidly_server price",
		fmt.Sprintf("%s (plan %s, %s, %d GB disk) will cost about $%s per hour while it exists (compute plus storage). Prices move; the price at create time applies.",
			plan.Label.ValueString(), plan.PlanID.ValueString(), plan.Pricing.ValueString(), plan.DiskGb.ValueInt64(), client.MicrosToUSD(price)))
}

func nullOf(t attr.Type) attr.Value {
	switch tt := t.(type) {
	case types.ObjectType:
		return types.ObjectNull(tt.AttrTypes)
	}
	switch t {
	case types.StringType:
		return types.StringNull()
	case types.Int64Type:
		return types.Int64Null()
	case types.Float64Type:
		return types.Float64Null()
	case types.BoolType:
		return types.BoolNull()
	}
	return types.StringNull()
}

// ---- fill from the API ----

// fillServer copies the server's fields into m. Prior values (m before the call) decide power_state for
// error/suspended and keep create-only values.
func fillServer(m *serverModel, s *client.Server, diags *diag.Diagnostics) {
	m.ID = types.StringValue(s.ID)
	if s.DeploymentID != nil {
		m.DeploymentID = types.StringValue(*s.DeploymentID)
	} else if m.DeploymentID.IsUnknown() {
		m.DeploymentID = types.StringNull()
	}
	m.Label = types.StringValue(s.Label)
	m.PlanID = types.StringValue(s.PlanID)
	if s.TemplateID != nil {
		m.TemplateID = types.StringValue(*s.TemplateID)
	}
	if s.DiskGb > 0 {
		m.DiskGb = types.Int64Value(s.DiskGb)
	}
	tags := s.Tags
	if tags == nil {
		tags = []string{}
	}
	m.Tags = stringSet(tags)
	m.Note = strOrNull(s.Note)
	if s.Pricing != "" {
		m.Pricing = types.StringValue(s.Pricing)
	}
	m.AutoExtend = types.BoolValue(s.AutoExtend)
	m.KeepOnStartError = types.BoolValue(s.KeepOnStartError)

	m.Status = types.StringValue(s.Status)
	m.StatusReason = strOrNull(s.StatusReason)
	m.StatusMessage = strOrNull(s.StatusMessage)
	m.StartError = strOrNull(s.StartError)
	m.StartWarning = strOrNull(s.StartWarning)
	if folded, ok := foldPowerState(s.Status); ok {
		m.PowerState = types.StringValue(folded)
	} else {
		if m.PowerState.IsUnknown() {
			m.PowerState = types.StringNull()
		}
		if s.Status == "error" || s.Status == "suspended" {
			msg := "The server's status is " + s.Status + "; power_state keeps its previous value."
			if s.StatusMessage != nil && *s.StatusMessage != "" {
				msg += " " + *s.StatusMessage
			}
			diags.AddWarning("Server "+s.ID+" is "+s.Status, msg)
		}
	}
	m.GPUModel = types.StringValue(s.GPUModel)
	m.GPUCount = types.Int64Value(s.GPUCount)
	m.VRAMGb = types.Int64Value(s.VRAMGb)
	m.VCPUs = types.Int64Value(s.VCPUs)
	m.RAMGb = types.Int64Value(s.RAMGb)
	m.Region = strOrNull(s.Region)
	m.RegionCode = strOrNull(s.RegionCode)
	m.Continent = strOrNull(s.Continent)
	m.HourlyPriceMicros = strOrNullEmpty(s.HourlyPriceMicros)
	m.HourlyPriceUsd = strOrNullEmpty(s.HourlyPriceUsd)
	m.StorageHourlyMicros = strOrNullEmpty(s.StorageHourlyMicros)
	m.StorageHourlyUsd = strOrNullEmpty(s.StorageHourlyUsd)
	m.MaxHourlyPriceMicros = strOrNull(s.MaxHourlyPriceMicros)
	m.MaxHourlyPriceUsd = strOrNull(s.MaxHourlyPriceUsd)
	m.AvailableUntil = strOrNull(s.AvailableUntil)
	m.InterruptedAt = strOrNull(s.InterruptedAt)
	m.ReservedUntil = strOrNull(s.ReservedUntil)
	m.LaunchMode = strOrNullEmpty(s.LaunchMode)
	m.StartedAt = strOrNull(s.StartedAt)
	m.StoppedAt = strOrNull(s.StoppedAt)
	m.CreatedAt = strOrNullEmpty(s.CreatedAt)
	// A plain string, not jsontypes.Normalized: the framework logs a custom type's value at TRACE when it compares
	// it (semantic equality), which would print the app's sign-in details into TF_LOG output.
	if raw := client.RawJSON(s.Connection); raw != "" {
		m.Connection = types.StringValue(raw)
	} else {
		m.Connection = types.StringNull()
	}
}

// defaultsForImport fills provider-only and create-only attributes that the API does not return, with the values
// a configuration that leaves them out would plan, so an import does not plan a replacement for them.
func defaultsForImport(m *serverModel) {
	if m.Pricing.IsNull() || m.Pricing.IsUnknown() {
		m.Pricing = types.StringValue("on_demand")
	}
	if m.AllowSelfStop.IsNull() || m.AllowSelfStop.IsUnknown() {
		m.AllowSelfStop = types.BoolValue(false)
	}
	if m.WebTerminal.IsNull() || m.WebTerminal.IsUnknown() {
		m.WebTerminal = types.BoolValue(false)
	}
	if m.WaitForRunning.IsNull() || m.WaitForRunning.IsUnknown() {
		m.WaitForRunning = types.BoolValue(true)
	}
	if m.Constraints.IsUnknown() {
		m.Constraints = types.ObjectNull(constraintsAttrTypes)
	}
	if m.Env.IsUnknown() {
		m.Env = types.MapNull(types.StringType)
	}
	if m.FallbackPlanIDs.IsUnknown() {
		m.FallbackPlanIDs = types.ListNull(types.StringType)
	}
	if m.Timeouts.IsNull() || m.Timeouts.IsUnknown() {
		m.Timeouts = timeouts.Value{Object: types.ObjectNull(timeoutsAttrTypes(true, true, true))}
	}
}

func timeoutsAttrTypes(create, update, del bool) map[string]attr.Type {
	t := map[string]attr.Type{}
	if create {
		t["create"] = types.StringType
	}
	if update {
		t["update"] = types.StringType
	}
	if del {
		t["delete"] = types.StringType
	}
	return t
}

// refresh reads the server and its extras into m. gone=true when it no longer exists.
func (r *serverResource) refresh(ctx context.Context, m *serverModel, diags *diag.Diagnostics) (gone bool, err error) {
	s, err := r.c.GetServer(ctx, m.ID.ValueString())
	if client.IsGone(err) {
		return true, nil
	}
	if err != nil {
		return false, err
	}
	if s.Status == "destroyed" {
		return true, nil
	}
	fillServer(m, s, diags)
	return false, r.refreshExtras(ctx, m, s)
}

func (r *serverResource) refreshExtras(ctx context.Context, m *serverModel, s *client.Server) error {
	req := s.Requested
	if req == nil && !m.DeploymentID.IsNull() && !m.DeploymentID.IsUnknown() && m.DeploymentID.ValueString() != "" {
		// Older answers without `requested`: the request carries the same settings.
		d, err := r.c.GetDeployment(ctx, m.DeploymentID.ValueString())
		switch {
		case err == nil:
			req = d.Requested
			if req == nil {
				req = &client.RequestedSettings{SSHKeyIDs: d.SSHKeyIDs, EnvKeys: d.EnvKeys}
				if d.AllowSelfStop != nil {
					req.AllowSelfStop = *d.AllowSelfStop
				}
			}
		case client.IsGone(err):
		default:
			return err
		}
	}

	// SSH keys: attached keys when the server could be asked, else the keys installed at launch.
	keys, live, err := r.c.GetServerSSHKeys(ctx, s.ID)
	if err != nil && !client.IsGone(err) {
		return err
	}
	switch {
	case err == nil && live:
		ids := []string{}
		for _, k := range keys {
			if k.Attached {
				ids = append(ids, k.ID)
			}
		}
		m.SSHKeyIDs = stringSet(ids)
	case req != nil && req.SSHKeyIDs != nil:
		m.SSHKeyIDs = stringSet(req.SSHKeyIDs)
	case m.SSHKeyIDs.IsUnknown():
		m.SSHKeyIDs = stringSet([]string{})
	}

	rules, err := r.c.GetServerAutomation(ctx, s.ID)
	switch {
	case err == nil:
		m.AutomationRules = automationToObject(rules, m.Automation)
		m.Automation = automationManaged(m.Automation, m.AutomationRules)
	case client.IsGone(err):
		m.AutomationRules = automationNull()
	default:
		return err
	}

	if req != nil {
		applyRequested(m, req)
	}
	return nil
}

// applyRequested copies the create-only settings the server was requested with (so an import recovers them) and
// detects env drift on key names.
func applyRequested(m *serverModel, req *client.RequestedSettings) {
	m.AllowSelfStop = types.BoolValue(req.AllowSelfStop)
	m.WebTerminal = types.BoolValue(req.WebTerminal)
	if req.VolumeID != nil && *req.VolumeID != "" {
		m.VolumeID = types.StringValue(*req.VolumeID)
	} else if req.PlanID != "" {
		m.VolumeID = types.StringNull()
	}
	if req.VolumeMountPath != nil && *req.VolumeMountPath != "" {
		m.VolumeMountPath = types.StringValue(*req.VolumeMountPath)
	} else if req.PlanID != "" {
		m.VolumeMountPath = types.StringNull()
	}
	if req.PlanID != "" {
		// A full `requested` object. plan_id, template_id and disk_gb are what was asked for: a server started on one of
		// its fallback_plan_ids reports that plan as `planId`, and reading it into plan_id would replace the server on
		// every plan. gpu_model and the hardware fields show what it actually runs on.
		m.PlanID = types.StringValue(req.PlanID)
		if req.TemplateID != "" {
			m.TemplateID = types.StringValue(req.TemplateID)
		}
		if req.DiskGb > 0 {
			m.DiskGb = types.Int64Value(req.DiskGb)
		}
		// Constraints and fallback plans as sent.
		if req.Constraints == nil || *req.Constraints == (client.Constraints{}) {
			m.Constraints = types.ObjectNull(constraintsAttrTypes)
		} else {
			m.Constraints = constraintsToObject(req.Constraints)
		}
		if len(req.FallbackPlanIDs) == 0 {
			// A configured empty list stays [] ; anything else reads as not set.
			if m.FallbackPlanIDs.IsUnknown() || m.FallbackPlanIDs.IsNull() || len(m.FallbackPlanIDs.Elements()) > 0 {
				m.FallbackPlanIDs = types.ListNull(types.StringType)
			}
		} else {
			m.FallbackPlanIDs = stringList(req.FallbackPlanIDs)
		}
	}
	// env drift on key names only, once env is in state (an import has no values to compare). envKeys lists only
	// the names sent with the request, never variables the platform sets itself.
	if !m.Env.IsNull() && !m.Env.IsUnknown() && req.EnvKeys != nil {
		prior := map[string]string{}
		for k, v := range m.Env.Elements() {
			if sv, ok := v.(types.String); ok {
				prior[k] = sv.ValueString()
			}
		}
		if next, drift := envAfterDrift(prior, req.EnvKeys); drift {
			m.Env = mapValue(next)
		}
	}
}

// ---- Create ----

func (r *serverResource) createBody(ctx context.Context, plan, config serverModel, diags *diag.Diagnostics) client.CreateServerRequest {
	body := client.CreateServerRequest{
		PlanID: plan.PlanID.ValueString(), TemplateID: plan.TemplateID.ValueString(), Label: plan.Label.ValueString(),
		DiskGb: plan.DiskGb.ValueInt64(), Env: mapStrings(ctx, plan.Env, diags), VolumeID: plan.VolumeID.ValueString(),
		VolumeMountPath: plan.VolumeMountPath.ValueString(), Constraints: constraintsFromObject(ctx, plan.Constraints, diags),
		Pricing: plan.Pricing.ValueString(), FallbackPlanIDs: listStrings(ctx, plan.FallbackPlanIDs, diags),
		AllowSelfStop: plan.AllowSelfStop.ValueBool(), WebTerminal: plan.WebTerminal.ValueBool(),
		Tags: setStrings(ctx, plan.Tags, diags),
	}
	if !config.SSHKeyIDs.IsNull() && !plan.SSHKeyIDs.IsUnknown() {
		ids := setStrings(ctx, plan.SSHKeyIDs, diags)
		if ids == nil {
			ids = []string{}
		}
		body.SSHKeyIDs = &ids
	}
	if !config.Automation.IsNull() {
		if a := automationCreateBody(ctx, plan.Automation, diags); a != nil {
			body.Automation = a
		}
	}
	return body
}

// nullUnknowns replaces every unknown value in the state with null (state written after a partial create).
func nullUnknowns(st *tfsdk.State) error {
	v, err := tftypes.Transform(st.Raw, func(_ *tftypes.AttributePath, val tftypes.Value) (tftypes.Value, error) {
		if !val.IsKnown() {
			return tftypes.NewValue(val.Type(), nil), nil
		}
		return val, nil
	})
	if err != nil {
		return err
	}
	st.Raw = v
	return nil
}

func savePartial(ctx context.Context, st *tfsdk.State, m serverModel, diags *diag.Diagnostics) {
	diags.Append(st.Set(ctx, &m)...)
	if err := nullUnknowns(st); err != nil {
		diags.AddError("Could not save the partial state", err.Error())
	}
}

var deploymentReasonText = map[string]string{
	"no_capacity":          "no machine of this plan had room for it",
	"price_moved":          "the price moved above what was agreed",
	"provider_error":       "the host could not start it",
	"insufficient_balance": "your balance did not cover it; add credit in the console",
	"start_crashed":        "the app stopped while starting",
}

func deploymentFailure(d *client.Deployment) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Server request %s ended %s", d.ID, d.Status)
	if d.Reason != nil && *d.Reason != "" {
		text := deploymentReasonText[*d.Reason]
		if text == "" {
			text = *d.Reason
		}
		fmt.Fprintf(&b, ": %s (reason %s)", text, *d.Reason)
	}
	b.WriteString(".")
	if d.StartError != "" {
		fmt.Fprintf(&b, " Start error: %s.", d.StartError)
	}
	if d.StatusMessage != "" {
		fmt.Fprintf(&b, " %s", d.StatusMessage)
	}
	if t := alternativesText(d.Alternatives); t != "" {
		b.WriteString("\n" + t)
	}
	b.WriteString("\nNothing was added to the Terraform state.")
	return b.String()
}

func (r *serverResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	if r.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var plan, config serverModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.Config.Get(ctx, &config)...)
	if resp.Diagnostics.HasError() {
		return
	}
	timeout, d := plan.Timeouts.Create(ctx, serverCreateTimeout)
	resp.Diagnostics.Append(d...)
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	// Price guard, checked again at create time (prices move between plan and apply).
	if max, ok := usdToMicrosDiag(plan.MaxHourlyUsd, path.Root("max_hourly_usd"), &resp.Diagnostics); ok {
		price, _, err := r.planHourlyMicros(ctx, plan.PlanID.ValueString(), plan.Pricing.ValueString(), plan.DiskGb.ValueInt64())
		if err != nil {
			resp.Diagnostics.AddAttributeError(path.Root("max_hourly_usd"), "Could not check the price; nothing was sent", err.Error())
			return
		}
		if price > max {
			resp.Diagnostics.AddAttributeError(path.Root("max_hourly_usd"), "The server costs more than max_hourly_usd",
				fmt.Sprintf("Plan %s costs $%s/hour now, above max_hourly_usd = %s. Nothing was sent.", plan.PlanID.ValueString(), client.MicrosToUSD(price), plan.MaxHourlyUsd.ValueString()))
			return
		}
	}
	if resp.Diagnostics.HasError() {
		return
	}

	body := r.createBody(ctx, plan, config, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	out, status, err := r.c.CreateServer(ctx, body, client.NewIdempotencyKey())
	if err != nil {
		addAPIError(&resp.Diagnostics, "Creating the server", err, serverErr)
		return
	}

	serverID := ""
	if out.Server != nil && status != 202 {
		serverID = out.Server.ID
	} else {
		// 202: staff review. Nothing is charged yet; wait for the decision.
		dep := out.Deployment
		err := poll(ctx, func() (bool, string, error) {
			cur, err := r.c.GetDeployment(ctx, dep.ID)
			if err != nil {
				return false, "", err
			}
			dep = *cur
			switch cur.Status {
			case "active":
				serverID = client.ServerIDForDeployment(cur)
				return serverID != "", cur.Status, nil
			case "rejected", "failed", "cancelled":
				return true, cur.Status, nil
			default:
				return false, cur.Status, nil
			}
		})
		if err != nil {
			r.abandonRequest(ctx, &dep, err, &resp.Diagnostics)
			return
		}
		if serverID == "" {
			resp.Diagnostics.AddError("The server request did not start a server", deploymentFailure(&dep))
			return
		}
		plan.DeploymentID = types.StringValue(dep.ID)
	}

	// The server exists: save it at once so a later failure leaves a tracked (tainted) resource, not an orphan.
	plan.ID = types.StringValue(serverID)
	if out.Server != nil && out.Server.DeploymentID != nil {
		plan.DeploymentID = types.StringValue(*out.Server.DeploymentID)
	} else if plan.DeploymentID.IsUnknown() {
		plan.DeploymentID = types.StringValue(out.Deployment.ID)
	}
	savePartial(ctx, &resp.State, plan, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}

	// POST /servers has no note, autoExtend or keepOnStartError: set them right after create.
	patch := map[string]any{}
	if !config.Note.IsNull() {
		patch["note"] = config.Note.ValueString()
	}
	if !config.AutoExtend.IsNull() && config.AutoExtend.ValueBool() {
		patch["autoExtend"] = true
	}
	if !config.KeepOnStartError.IsNull() && config.KeepOnStartError.ValueBool() {
		patch["keepOnStartError"] = true
	}
	if len(patch) > 0 {
		if _, err := r.c.UpdateServer(ctx, serverID, patch); err != nil {
			createdButFailed(&resp.Diagnostics, "Setting note, auto_extend or keep_on_start_error on the new server", err, serverID)
			return
		}
	}

	wantStopped := config.PowerState.ValueString() == "stopped"
	if plan.WaitForRunning.ValueBool() || wantStopped {
		if err := r.waitFor(ctx, serverID, "running"); err != nil {
			createdButFailed(&resp.Diagnostics, "Waiting for the server to run", err, serverID)
			return
		}
	}
	if wantStopped {
		if err := r.setPower(ctx, serverID, "stopped"); err != nil {
			createdButFailed(&resp.Diagnostics, "Stopping the new server", err, serverID)
			return
		}
	}

	gone, err := r.refresh(ctx, &plan, &resp.Diagnostics)
	if err == nil && gone {
		err = fmt.Errorf("server %s was destroyed right after it was created", serverID)
	}
	if err != nil {
		createdButFailed(&resp.Diagnostics, "Reading the new server", err, serverID)
		return
	}
	if !config.PowerState.IsNull() {
		plan.PowerState = config.PowerState
	}
	defaultsForImport(&plan)
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

// createdButFailed reports an error after the server exists. Its id is already in the state, so Terraform keeps
// tracking it (no orphan) and marks it tainted; the warning says what that means and how to keep the server.
func createdButFailed(diags *diag.Diagnostics, action string, err error, serverID string) {
	addAPIError(diags, action, err, serverErr)
	diags.AddWarning("Server "+serverID+" exists and is kept in the Terraform state",
		"Terraform marks it tainted, so the next apply destroys it and creates a new one. To keep this server instead, run "+
			"terraform untaint apidly_server.<name> and apply again; the next plan shows anything still different from the configuration.")
}

// abandonRequest reports a server request that Create stopped waiting for (timeout, Ctrl-C, or an error while
// polling). Nothing is in the Terraform state at this point, so the resource is not created and not tainted. A request
// that can still be cancelled (pending_approval, approved) is cancelled, so a later approval cannot start a server,
// and charges, that Terraform does not know about.
func (r *serverResource) abandonRequest(ctx context.Context, dep *client.Deployment, err error, diags *diag.Diagnostics) {
	why := "reading it failed (" + err.Error() + ")"
	switch {
	case isInterrupted(err):
		why = "Terraform was interrupted"
	case isDeadline(err):
		why = "the create timeout ran out"
	}
	waiting := dep.Status == "pending_approval" || dep.Status == "approved"
	if !waiting && dep.Status != "provisioning" {
		if isInterrupted(err) || isDeadline(err) {
			diags.AddError("Waiting for the server request stopped", fmt.Sprintf("Server request %s was %s when %s. Nothing was added to the Terraform state.", dep.ID, dep.Status, why))
			return
		}
		addAPIError(diags, "Waiting for the server request", err, serverErr)
		return
	}
	if dep.Status == "provisioning" {
		// Approved and launching: the API no longer accepts a cancel, and there is no server id to save yet.
		diags.AddError("The server request was still launching",
			fmt.Sprintf("Server request %s was approved and still launching when %s, so it could not be cancelled and nothing was added to the Terraform state. "+
				"The server it starts is billed: once the request shows a server id (console, or GET /api/v1/deployments/%s), either import it with "+
				"terraform import apidly_server.<name> <server id>, or destroy it in the console. Raise timeouts.create to wait longer.", dep.ID, why, dep.ID))
		return
	}
	cctx, ccancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	_, cerr := r.c.CancelDeployment(cctx, dep.ID)
	ccancel()
	state := "waiting for staff approval"
	if dep.Status == "approved" {
		state = "approved but not yet launching"
	}
	msg := fmt.Sprintf("Server request %s was still %s (status %s) when %s. ", dep.ID, state, dep.Status, why)
	if cerr == nil {
		msg += "The provider cancelled it, so a later approval cannot start a server Terraform does not know about. Nothing was charged and nothing was added to the Terraform state."
	} else {
		msg += "Cancelling it failed (" + cerr.Error() + "); cancel it in the console so it cannot start a server Terraform does not know about. Nothing was added to the Terraform state."
	}
	if !isInterrupted(err) {
		msg += " A new organization's first servers wait for a staff review; raise timeouts.create to wait longer for it."
	}
	summary := "The server request was not approved in time"
	if isInterrupted(err) {
		summary = "The server request was cancelled because Terraform was interrupted"
	}
	diags.AddError(summary, msg)
}

// waitFor polls until the server is running or stopped.
func (r *serverResource) waitFor(ctx context.Context, id, want string) error {
	return poll(ctx, func() (bool, string, error) {
		s, err := r.c.GetServer(ctx, id)
		if err != nil {
			return false, "", err
		}
		switch s.Status {
		case want:
			return true, s.Status, nil
		case "error", "suspended", "destroyed":
			msg := fmt.Sprintf("server %s is %s", id, s.Status)
			if s.StatusReason != nil && *s.StatusReason != "" {
				msg += " (" + *s.StatusReason + ")"
			}
			if s.StartError != nil && *s.StartError != "" {
				msg += ", start error " + *s.StartError
			}
			if s.StatusMessage != nil && *s.StatusMessage != "" {
				msg += ": " + *s.StatusMessage
			}
			return false, s.Status, errors.New(msg)
		}
		return false, s.Status, nil
	})
}

// setPower starts or stops the server and waits for the wanted state. 409 invalid_state during a transition is
// retried until ctx ends.
func (r *serverResource) setPower(ctx context.Context, id, want string) error {
	action := "start"
	if want == "stopped" {
		action = "stop"
	}
	var lastStatus string
	err := poll(ctx, func() (bool, string, error) {
		s, err := r.c.GetServer(ctx, id)
		if err != nil {
			return false, "", err
		}
		lastStatus = s.Status
		if s.Status == want {
			return true, s.Status, nil
		}
		switch s.Status {
		case "destroyed":
			return false, s.Status, fmt.Errorf("server %s was destroyed", id)
		case "provisioning", "starting", "restarting", "stopping":
			return false, s.Status, nil // in a transition: wait, then decide
		}
		if want == "running" && s.Status == "interrupted" {
			// The start request is queued until the machine has room at the agreed price.
			if _, err := r.c.ServerAction(ctx, id, action); err != nil && !client.HasCode(err, "invalid_state") {
				return false, s.Status, err
			}
			return false, s.Status, nil
		}
		if _, err := r.c.ServerAction(ctx, id, action); err != nil {
			if client.HasCode(err, "invalid_state") {
				return false, s.Status, nil
			}
			return false, s.Status, err
		}
		return false, s.Status, nil
	})
	if errors.Is(err, errTimeout) && want == "running" && lastStatus == "interrupted" {
		return fmt.Errorf("%w: the server is interrupted; its start request stays queued and it starts when its machine has room at the agreed price", err)
	}
	return err
}

// ---- Read ----

func (r *serverResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	if r.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var state serverModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	gone, err := r.refresh(ctx, &state, &resp.Diagnostics)
	if err != nil {
		// 404 feature_unavailable lands here too: the state is kept (section 10).
		addAPIError(&resp.Diagnostics, "Reading the server", err, serverErr)
		return
	}
	if gone {
		resp.State.RemoveResource(ctx)
		return
	}
	defaultsForImport(&state)
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

// ---- Update ----

func (r *serverResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	if r.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var plan, state, config serverModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	resp.Diagnostics.Append(req.Config.Get(ctx, &config)...)
	if resp.Diagnostics.HasError() {
		return
	}
	timeout, d := plan.Timeouts.Update(ctx, serverUpdateTimeout)
	resp.Diagnostics.Append(d...)
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	id := state.ID.ValueString()

	patch := map[string]any{}
	if !plan.Label.Equal(state.Label) {
		patch["label"] = plan.Label.ValueString()
	}
	if !plan.Note.Equal(state.Note) {
		if plan.Note.IsNull() {
			patch["note"] = nil
		} else {
			patch["note"] = plan.Note.ValueString()
		}
	}
	if !plan.Tags.IsUnknown() && !plan.Tags.Equal(state.Tags) {
		tags := setStrings(ctx, plan.Tags, &resp.Diagnostics)
		if tags == nil {
			tags = []string{}
		}
		patch["tags"] = tags
	}
	if !plan.AutoExtend.IsUnknown() && !plan.AutoExtend.Equal(state.AutoExtend) {
		patch["autoExtend"] = plan.AutoExtend.ValueBool()
	}
	if !plan.KeepOnStartError.IsUnknown() && !plan.KeepOnStartError.Equal(state.KeepOnStartError) {
		patch["keepOnStartError"] = plan.KeepOnStartError.ValueBool()
	}
	if len(patch) > 0 {
		if _, err := r.c.UpdateServer(ctx, id, patch); err != nil {
			addAPIError(&resp.Diagnostics, "Updating the server", err, serverErr)
			return
		}
	}

	if !plan.Automation.Equal(state.Automation) {
		body := automationUpdateBody(ctx, plan.Automation, state.Automation, &resp.Diagnostics)
		if resp.Diagnostics.HasError() {
			return
		}
		if len(body) > 0 {
			if _, err := r.c.PutServerAutomation(ctx, id, body); err != nil {
				addAPIError(&resp.Diagnostics, "Updating the server's automation", err, serverErr)
				return
			}
		}
	}

	// power_state: only when the configuration sets it (an automatic stop is never undone otherwise).
	if !config.PowerState.IsNull() && !config.PowerState.IsUnknown() {
		want := config.PowerState.ValueString()
		if err := r.setPower(ctx, id, want); err != nil {
			addAPIError(&resp.Diagnostics, "Setting power_state to "+want, err, serverErr)
			return
		}
	}

	next := plan
	gone, err := r.refresh(ctx, &next, &resp.Diagnostics)
	if err == nil && gone {
		err = fmt.Errorf("server %s no longer exists", id)
	}
	if err != nil {
		addAPIError(&resp.Diagnostics, "Reading the server after the update", err, serverErr)
		return
	}
	// Values the plan already knew stay as planned (a concurrent automatic stop shows on the next refresh).
	keepPlanned(&next, plan)
	defaultsForImport(&next)
	resp.Diagnostics.Append(resp.State.Set(ctx, &next)...)
}

// keepPlanned restores attributes whose planned value was known, so the result matches the plan.
func keepPlanned(next *serverModel, plan serverModel) {
	if !plan.PowerState.IsUnknown() {
		next.PowerState = plan.PowerState
	}
	if !plan.SSHKeyIDs.IsUnknown() {
		next.SSHKeyIDs = plan.SSHKeyIDs
	}
	if !plan.Env.IsUnknown() {
		next.Env = plan.Env
	}
	next.Automation = plan.Automation
	if !plan.Tags.IsUnknown() {
		next.Tags = plan.Tags
	}
	next.Note = plan.Note
	next.Label = plan.Label
	if !plan.AutoExtend.IsUnknown() {
		next.AutoExtend = plan.AutoExtend
	}
	if !plan.KeepOnStartError.IsUnknown() {
		next.KeepOnStartError = plan.KeepOnStartError
	}
	for _, p := range []struct {
		dst *types.String
		src types.String
	}{
		{&next.DeploymentID, plan.DeploymentID}, {&next.GPUModel, plan.GPUModel}, {&next.Region, plan.Region},
		{&next.RegionCode, plan.RegionCode}, {&next.Continent, plan.Continent}, {&next.HourlyPriceMicros, plan.HourlyPriceMicros},
		{&next.HourlyPriceUsd, plan.HourlyPriceUsd}, {&next.StorageHourlyMicros, plan.StorageHourlyMicros},
		{&next.StorageHourlyUsd, plan.StorageHourlyUsd}, {&next.MaxHourlyPriceMicros, plan.MaxHourlyPriceMicros},
		{&next.MaxHourlyPriceUsd, plan.MaxHourlyPriceUsd}, {&next.CreatedAt, plan.CreatedAt}, {&next.LaunchMode, plan.LaunchMode},
	} {
		if !p.src.IsUnknown() {
			*p.dst = p.src
		}
	}
	for _, p := range []struct {
		dst *types.Int64
		src types.Int64
	}{{&next.GPUCount, plan.GPUCount}, {&next.VRAMGb, plan.VRAMGb}, {&next.VCPUs, plan.VCPUs}, {&next.RAMGb, plan.RAMGb}} {
		if !p.src.IsUnknown() {
			*p.dst = p.src
		}
	}
}

// ---- Delete ----

func (r *serverResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	if r.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var state serverModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	timeout, d := state.Timeouts.Delete(ctx, serverDeleteTimeout)
	resp.Diagnostics.Append(d...)
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	id := state.ID.ValueString()

	sent := false
	err := poll(ctx, func() (bool, string, error) {
		if !sent {
			err := r.c.DeleteServer(ctx, id)
			switch {
			case err == nil:
				sent = true
			case client.IsGone(err):
				return true, "", nil
			case client.HasCode(err, "invalid_state"):
				// A second DELETE of a destroyed server answers invalid_state too; otherwise it is in a
				// transition (provisioning): retry within the delete timeout.
				s, gerr := r.c.GetServer(ctx, id)
				if client.IsGone(gerr) || (gerr == nil && s.Status == "destroyed") {
					return true, "destroyed", nil
				}
				return false, "invalid_state", nil
			default:
				return false, "", err
			}
		}
		s, err := r.c.GetServer(ctx, id)
		if client.IsGone(err) {
			return true, "", nil
		}
		if err != nil {
			return false, "", err
		}
		return s.Status == "destroyed", s.Status, nil
	})
	if err != nil {
		addAPIError(&resp.Diagnostics, "Deleting the server", err, serverErr)
	}
}
