package provider

import (
	"context"

	"github.com/hashicorp/terraform-plugin-framework-validators/float64validator"
	"github.com/hashicorp/terraform-plugin-framework-validators/int64validator"
	"github.com/hashicorp/terraform-plugin-framework-validators/listvalidator"
	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"time"

	"github.com/hashicorp/terraform-plugin-framework-timeouts/resource/timeouts"
	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/types"
	"github.com/hashicorp/terraform-plugin-framework/types/basetypes"

	"github.com/apidly/terraform-provider-apidly/internal/client"
)

type serverModel struct {
	ID                   types.String   `tfsdk:"id"`
	DeploymentID         types.String   `tfsdk:"deployment_id"`
	Label                types.String   `tfsdk:"label"`
	PlanID               types.String   `tfsdk:"plan_id"`
	TemplateID           types.String   `tfsdk:"template_id"`
	DiskGb               types.Int64    `tfsdk:"disk_gb"`
	SSHKeyIDs            types.Set      `tfsdk:"ssh_key_ids"`
	Env                  types.Map      `tfsdk:"env"`
	VolumeID             types.String   `tfsdk:"volume_id"`
	VolumeMountPath      types.String   `tfsdk:"volume_mount_path"`
	Constraints          types.Object   `tfsdk:"constraints"`
	Pricing              types.String   `tfsdk:"pricing"`
	FallbackPlanIDs      types.List     `tfsdk:"fallback_plan_ids"`
	AllowSelfStop        types.Bool     `tfsdk:"allow_self_stop"`
	WebTerminal          types.Bool     `tfsdk:"web_terminal"`
	Tags                 types.Set      `tfsdk:"tags"`
	Note                 types.String   `tfsdk:"note"`
	AutoExtend           types.Bool     `tfsdk:"auto_extend"`
	KeepOnStartError     types.Bool     `tfsdk:"keep_on_start_error"`
	Automation           types.Object   `tfsdk:"automation"`
	AutomationRules      types.Object   `tfsdk:"automation_rules"`
	PowerState           types.String   `tfsdk:"power_state"`
	Status               types.String   `tfsdk:"status"`
	StatusReason         types.String   `tfsdk:"status_reason"`
	StatusMessage        types.String   `tfsdk:"status_message"`
	StartError           types.String   `tfsdk:"start_error"`
	StartWarning         types.String   `tfsdk:"start_warning"`
	GPUModel             types.String   `tfsdk:"gpu_model"`
	GPUCount             types.Int64    `tfsdk:"gpu_count"`
	VRAMGb               types.Int64    `tfsdk:"vram_gb"`
	VCPUs                types.Int64    `tfsdk:"vcpus"`
	RAMGb                types.Int64    `tfsdk:"ram_gb"`
	Region               types.String   `tfsdk:"region"`
	RegionCode           types.String   `tfsdk:"region_code"`
	Continent            types.String   `tfsdk:"continent"`
	HourlyPriceMicros    types.String   `tfsdk:"hourly_price_micros"`
	HourlyPriceUsd       types.String   `tfsdk:"hourly_price_usd"`
	StorageHourlyMicros  types.String   `tfsdk:"storage_hourly_micros"`
	StorageHourlyUsd     types.String   `tfsdk:"storage_hourly_usd"`
	MaxHourlyPriceMicros types.String   `tfsdk:"max_hourly_price_micros"`
	MaxHourlyPriceUsd    types.String   `tfsdk:"max_hourly_price_usd"`
	AvailableUntil       types.String   `tfsdk:"available_until"`
	InterruptedAt        types.String   `tfsdk:"interrupted_at"`
	ReservedUntil        types.String   `tfsdk:"reserved_until"`
	LaunchMode           types.String   `tfsdk:"launch_mode"`
	StartedAt            types.String   `tfsdk:"started_at"`
	StoppedAt            types.String   `tfsdk:"stopped_at"`
	CreatedAt            types.String   `tfsdk:"created_at"`
	Connection           types.String   `tfsdk:"connection_info"`
	WaitForRunning       types.Bool     `tfsdk:"wait_for_running"`
	MaxHourlyUsd         types.String   `tfsdk:"max_hourly_usd"`
	Timeouts             timeouts.Value `tfsdk:"timeouts"`
}

// ---- constraints ----

type constraintsModel struct {
	Region       types.String `tfsdk:"region"`
	Hosting      types.String `tfsdk:"hosting"`
	Reliability  types.String `tfsdk:"reliability"`
	MinCPUCores  types.Int64  `tfsdk:"min_cpu_cores"`
	MinRAMGb     types.Int64  `tfsdk:"min_ram_gb"`
	MinDownMbps  types.Int64  `tfsdk:"min_down_mbps"`
	MinUpMbps    types.Int64  `tfsdk:"min_up_mbps"`
	MinCudaMajor types.Int64  `tfsdk:"min_cuda_major"`
	DirectPorts  types.Bool   `tfsdk:"direct_ports"`
}

var constraintsAttrTypes = map[string]attr.Type{
	"region": types.StringType, "hosting": types.StringType, "reliability": types.StringType,
	"min_cpu_cores": types.Int64Type, "min_ram_gb": types.Int64Type, "min_down_mbps": types.Int64Type,
	"min_up_mbps": types.Int64Type, "min_cuda_major": types.Int64Type, "direct_ports": types.BoolType,
}

func strPtr(v types.String) *string {
	if v.IsNull() || v.IsUnknown() {
		return nil
	}
	s := v.ValueString()
	return &s
}

func int64Ptr(v types.Int64) *int64 {
	if v.IsNull() || v.IsUnknown() {
		return nil
	}
	n := v.ValueInt64()
	return &n
}

func boolPtr(v types.Bool) *bool {
	if v.IsNull() || v.IsUnknown() {
		return nil
	}
	b := v.ValueBool()
	return &b
}

func constraintsFromObject(ctx context.Context, o types.Object, diags *diag.Diagnostics) *client.Constraints {
	if o.IsNull() || o.IsUnknown() {
		return nil
	}
	var m constraintsModel
	diags.Append(o.As(ctx, &m, basetypes.ObjectAsOptions{})...)
	return &client.Constraints{
		Region: strPtr(m.Region), Hosting: strPtr(m.Hosting), Reliability: strPtr(m.Reliability),
		MinCPUCores: int64Ptr(m.MinCPUCores), MinRAMGb: int64Ptr(m.MinRAMGb), MinDownMbps: int64Ptr(m.MinDownMbps),
		MinUpMbps: int64Ptr(m.MinUpMbps), MinCudaMajor: int64Ptr(m.MinCudaMajor), DirectPorts: boolPtr(m.DirectPorts),
	}
}

func constraintsToObject(c *client.Constraints) types.Object {
	if c == nil {
		return types.ObjectNull(constraintsAttrTypes)
	}
	i := func(p *int64) types.Int64 {
		if p == nil {
			return types.Int64Null()
		}
		return types.Int64Value(*p)
	}
	b := types.BoolNull()
	if c.DirectPorts != nil {
		b = types.BoolValue(*c.DirectPorts)
	}
	return types.ObjectValueMust(constraintsAttrTypes, map[string]attr.Value{
		"region": strOrNull(c.Region), "hosting": strOrNull(c.Hosting), "reliability": strOrNull(c.Reliability),
		"min_cpu_cores": i(c.MinCPUCores), "min_ram_gb": i(c.MinRAMGb), "min_down_mbps": i(c.MinDownMbps),
		"min_up_mbps": i(c.MinUpMbps), "min_cuda_major": i(c.MinCudaMajor), "direct_ports": b,
	})
}

// ---- automation ----

type automationModel struct {
	MaxRuntimeHours types.Float64 `tfsdk:"max_runtime_hours"`
	Idle            types.Object  `tfsdk:"idle"`
	StopAt          types.String  `tfsdk:"stop_at"`
	DestroyAt       types.String  `tfsdk:"destroy_at"`
	SpendCapCents   types.Int64   `tfsdk:"spend_cap_cents"`
	Schedule        types.Object  `tfsdk:"schedule"`
}

type idleModel struct {
	ThresholdPct types.Int64 `tfsdk:"threshold_pct"`
	Minutes      types.Int64 `tfsdk:"minutes"`
}

type scheduleModel struct {
	Timezone types.String `tfsdk:"timezone"`
	Windows  types.List   `tfsdk:"windows"`
}

type windowModel struct {
	Days  types.List   `tfsdk:"days"`
	Start types.String `tfsdk:"start"`
	Stop  types.String `tfsdk:"stop"`
	Count types.Int64  `tfsdk:"count"`
}

var (
	idleAttrTypes   = map[string]attr.Type{"threshold_pct": types.Int64Type, "minutes": types.Int64Type}
	windowAttrTypes = map[string]attr.Type{
		"days": types.ListType{ElemType: types.StringType}, "start": types.StringType, "stop": types.StringType, "count": types.Int64Type,
	}
	scheduleAttrTypes = map[string]attr.Type{
		"timezone": types.StringType, "windows": types.ListType{ElemType: types.ObjectType{AttrTypes: windowAttrTypes}},
	}
	automationAttrTypes = map[string]attr.Type{
		"max_runtime_hours": types.Float64Type,
		"idle":              types.ObjectType{AttrTypes: idleAttrTypes},
		"stop_at":           types.StringType,
		"destroy_at":        types.StringType,
		"spend_cap_cents":   types.Int64Type,
		"schedule":          types.ObjectType{AttrTypes: scheduleAttrTypes},
	}
)

// automationRuleNames are the Terraform names of the rules, in API order.
var automationRuleNames = []string{"max_runtime_hours", "idle", "stop_at", "destroy_at", "spend_cap_cents", "schedule"}

var automationAPIName = map[string]string{
	"max_runtime_hours": "maxRuntimeHours", "idle": "idle", "stop_at": "stopAt", "destroy_at": "destroyAt",
	"spend_cap_cents": "spendCapCents", "schedule": "schedule",
}

func automationNull() types.Object { return types.ObjectNull(automationAttrTypes) }

// sameInstant reports whether two RFC 3339 strings name the same instant.
func sameInstant(a, b string) bool {
	if a == b {
		return true
	}
	ta, err1 := time.Parse(time.RFC3339Nano, a)
	tb, err2 := time.Parse(time.RFC3339Nano, b)
	return err1 == nil && err2 == nil && ta.Equal(tb)
}

// automationToObject converts API rules; prior keeps the configured spelling of equal timestamps.
func automationToObject(r *client.AutomationRules, prior types.Object) types.Object {
	var priorAttrs map[string]attr.Value
	if !prior.IsNull() && !prior.IsUnknown() {
		priorAttrs = prior.Attributes()
	}
	keepTime := func(name string, v *string) types.String {
		if v == nil {
			return types.StringNull()
		}
		if p, ok := priorAttrs[name].(types.String); ok && !p.IsNull() && !p.IsUnknown() && sameInstant(p.ValueString(), *v) {
			return p
		}
		return types.StringValue(*v)
	}
	vals := map[string]attr.Value{
		"max_runtime_hours": types.Float64Null(),
		"idle":              types.ObjectNull(idleAttrTypes),
		"stop_at":           keepTime("stop_at", r.StopAt),
		"destroy_at":        keepTime("destroy_at", r.DestroyAt),
		"spend_cap_cents":   types.Int64Null(),
		"schedule":          types.ObjectNull(scheduleAttrTypes),
	}
	if r.MaxRuntimeHours != nil {
		vals["max_runtime_hours"] = types.Float64Value(*r.MaxRuntimeHours)
	}
	if r.Idle != nil {
		vals["idle"] = types.ObjectValueMust(idleAttrTypes, map[string]attr.Value{
			"threshold_pct": types.Int64Value(r.Idle.ThresholdPct), "minutes": types.Int64Value(r.Idle.Minutes),
		})
	}
	if r.SpendCapCents != nil {
		vals["spend_cap_cents"] = types.Int64Value(*r.SpendCapCents)
	}
	if r.Schedule != nil {
		windows := make([]attr.Value, 0, len(r.Schedule.Windows))
		for _, w := range r.Schedule.Windows {
			count := types.Int64Null()
			if w.Count != nil {
				count = types.Int64Value(*w.Count)
			}
			windows = append(windows, types.ObjectValueMust(windowAttrTypes, map[string]attr.Value{
				"days": stringList(w.Days), "start": types.StringValue(w.Start), "stop": types.StringValue(w.Stop), "count": count,
			}))
		}
		vals["schedule"] = types.ObjectValueMust(scheduleAttrTypes, map[string]attr.Value{
			"timezone": types.StringValue(r.Schedule.Timezone),
			"windows":  types.ListValueMust(types.ObjectType{AttrTypes: windowAttrTypes}, windows),
		})
	}
	return types.ObjectValueMust(automationAttrTypes, vals)
}

// automationRuleJSON converts one rule's Terraform value to its API body value (nil for null).
func automationRuleJSON(ctx context.Context, name string, v attr.Value, diags *diag.Diagnostics) any {
	if v == nil || v.IsNull() || v.IsUnknown() {
		return nil
	}
	switch name {
	case "max_runtime_hours":
		return v.(types.Float64).ValueFloat64()
	case "stop_at", "destroy_at":
		return v.(types.String).ValueString()
	case "spend_cap_cents":
		return v.(types.Int64).ValueInt64()
	case "idle":
		var m idleModel
		diags.Append(v.(types.Object).As(ctx, &m, basetypes.ObjectAsOptions{})...)
		return client.IdleRule{ThresholdPct: m.ThresholdPct.ValueInt64(), Minutes: m.Minutes.ValueInt64()}
	case "schedule":
		var m scheduleModel
		diags.Append(v.(types.Object).As(ctx, &m, basetypes.ObjectAsOptions{})...)
		var ws []windowModel
		diags.Append(m.Windows.ElementsAs(ctx, &ws, false)...)
		s := client.Schedule{Timezone: m.Timezone.ValueString(), Windows: []client.ScheduleWindow{}}
		for _, w := range ws {
			s.Windows = append(s.Windows, client.ScheduleWindow{
				Days: listStrings(ctx, w.Days, diags), Start: w.Start.ValueString(), Stop: w.Stop.ValueString(), Count: int64Ptr(w.Count),
			})
		}
		return s
	}
	return nil
}

// automationCreateBody builds POST /servers `automation` from the configured object: every set rule. An object
// with no rules set is sent as {} (opt out of the organization's defaults).
func automationCreateBody(ctx context.Context, o types.Object, diags *diag.Diagnostics) map[string]any {
	if o.IsNull() || o.IsUnknown() {
		return nil
	}
	body := map[string]any{}
	attrs := o.Attributes()
	for _, name := range automationRuleNames {
		if v := attrs[name]; v != nil && !v.IsNull() && !v.IsUnknown() {
			body[automationAPIName[name]] = automationRuleJSON(ctx, name, v, diags)
		}
	}
	return body
}

// automationUpdateBody builds PUT /servers/{id}/automation: rules whose planned value differs from state; a rule
// planned null (removed from the configuration, or the whole block removed) is sent as null (cleared).
func automationUpdateBody(ctx context.Context, plan, state types.Object, diags *diag.Diagnostics) map[string]any {
	var planAttrs, stateAttrs map[string]attr.Value
	if !plan.IsNull() && !plan.IsUnknown() {
		planAttrs = plan.Attributes()
	}
	if !state.IsNull() && !state.IsUnknown() {
		stateAttrs = state.Attributes()
	}
	body := map[string]any{}
	for _, name := range automationRuleNames {
		pv, sv := planAttrs[name], stateAttrs[name]
		pNull := pv == nil || pv.IsNull()
		sNull := sv == nil || sv.IsNull()
		if pv != nil && pv.IsUnknown() {
			continue
		}
		if pNull && sNull {
			continue
		}
		if !pNull && !sNull && pv.Equal(sv) {
			continue
		}
		body[automationAPIName[name]] = automationRuleJSON(ctx, name, pv, diags)
	}
	return body
}

// automationManaged refreshes the configured rules from the rules in force: a rule set in the configuration takes
// the server's value (so an outside change shows as drift); rules the configuration leaves out stay null.
func automationManaged(managed, inForce types.Object) types.Object {
	if managed.IsNull() || managed.IsUnknown() || inForce.IsNull() || inForce.IsUnknown() {
		return managed
	}
	cur := inForce.Attributes()
	out := map[string]attr.Value{}
	for name, v := range managed.Attributes() {
		if v == nil || v.IsNull() || v.IsUnknown() {
			out[name] = v
			continue
		}
		out[name] = cur[name]
	}
	return types.ObjectValueMust(automationAttrTypes, out)
}

// ---- power state (section 6.2.3) ----

// foldPowerState maps an API status to running/stopped. ok=false for error and suspended (keep the prior value)
// and for destroyed (the resource is gone).
func foldPowerState(status string) (string, bool) {
	switch status {
	case "provisioning", "starting", "running", "restarting":
		return "running", true
	case "stopping", "stopped", "interrupted":
		return "stopped", true
	default:
		return "", false
	}
}

// automationSchemaAttrs is the rules' schema: inputs (computed=false) or the read-back copy (computed=true).
func automationSchemaAttrs(computed bool) map[string]schema.Attribute {
	opt, req := !computed, !computed
	var (
		rfc, hhmm, tz []validator.String
		hours         []validator.Float64
		days          []validator.List
	)
	ints := func(lo, hi int64) []validator.Int64 {
		if computed {
			return nil
		}
		return []validator.Int64{int64validator.Between(lo, hi)}
	}
	if !computed {
		rfc = []validator.String{stringvalidator.RegexMatches(rfc3339Pattern, "must be an RFC 3339 time such as 2026-12-01T18:00:00Z")}
		hhmm = []validator.String{stringvalidator.RegexMatches(hhmmPattern, "must be HH:MM")}
		tz = []validator.String{stringvalidator.LengthBetween(1, 64)}
		hours = []validator.Float64{float64validator.Between(0.25, 2160)}
		days = []validator.List{listvalidator.SizeAtLeast(1)}
	}
	return map[string]schema.Attribute{
		"max_runtime_hours": schema.Float64Attribute{Optional: opt, Computed: computed, Validators: hours,
			Description: "Stop after this many hours of running (0.25 to 2160)."},
		"idle": schema.SingleNestedAttribute{Optional: opt, Computed: computed, Description: "Stop when GPU use stays under threshold_pct for minutes.",
			Attributes: map[string]schema.Attribute{
				"threshold_pct": schema.Int64Attribute{Required: req, Computed: computed, Validators: ints(1, 50)},
				"minutes":       schema.Int64Attribute{Required: req, Computed: computed, Validators: ints(10, 1440)},
			}},
		"stop_at":         schema.StringAttribute{Optional: opt, Computed: computed, Validators: rfc, Description: "Stop at this RFC 3339 time (the disk is kept)."},
		"destroy_at":      schema.StringAttribute{Optional: opt, Computed: computed, Validators: rfc, Description: "Destroy at this RFC 3339 time. Needs the destroy permission."},
		"spend_cap_cents": schema.Int64Attribute{Optional: opt, Computed: computed, Validators: ints(10, 100000000)},
		"schedule": schema.SingleNestedAttribute{Optional: opt, Computed: computed, Description: "Weekly start/stop windows.",
			Attributes: map[string]schema.Attribute{
				"timezone": schema.StringAttribute{Required: req, Computed: computed, Validators: tz},
				"windows": schema.ListNestedAttribute{Required: req, Computed: computed, NestedObject: schema.NestedAttributeObject{Attributes: map[string]schema.Attribute{
					"days":  schema.ListAttribute{Required: req, Computed: computed, ElementType: types.StringType, Validators: days},
					"start": schema.StringAttribute{Required: req, Computed: computed, Validators: hhmm},
					"stop":  schema.StringAttribute{Required: req, Computed: computed, Validators: hhmm},
					"count": schema.Int64Attribute{Optional: opt, Computed: computed, Validators: ints(0, 20)},
				}}},
			}},
	}
}
