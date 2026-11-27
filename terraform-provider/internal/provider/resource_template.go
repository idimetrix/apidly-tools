package provider

import (
	"bytes"
	"context"
	"encoding/json"
	"reflect"
	"sort"

	"github.com/hashicorp/terraform-plugin-framework-validators/int64validator"
	"github.com/hashicorp/terraform-plugin-framework-validators/mapvalidator"
	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/int64default"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringdefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/apidly/terraform-provider-apidly/internal/client"
)

var (
	_ resource.Resource                = (*templateResource)(nil)
	_ resource.ResourceWithImportState = (*templateResource)(nil)
)

// NewTemplateResource is the apidly_template factory: one of the organization's own templates
// (POST /templates, PATCH and DELETE /templates/{id}). Every input changes in place; nothing forces a replacement.
func NewTemplateResource() resource.Resource { return &templateResource{} }

type templateResource struct{ c *client.Client }

type templatePortModel struct {
	Port     types.Int64  `tfsdk:"port"`
	Protocol types.String `tfsdk:"protocol"`
	Label    types.String `tfsdk:"label"`
}

type templateResourceModel struct {
	ID                types.String `tfsdk:"id"`
	Slug              types.String `tfsdk:"slug"`
	Name              types.String `tfsdk:"name"`
	Summary           types.String `tfsdk:"summary"`
	Description       types.String `tfsdk:"description"`
	Image             types.String `tfsdk:"image"`
	Tag               types.String `tfsdk:"tag"`
	LaunchMode        types.String `tfsdk:"launch_mode"`
	Env               types.Map    `tfsdk:"env"`
	SecretEnv         types.Map    `tfsdk:"secret_env"`
	SecretEnvKeys     types.Set    `tfsdk:"secret_env_keys"`
	Ports             types.List   `tfsdk:"ports"`
	StartScript       types.String `tfsdk:"start_script"`
	OnStart           types.String `tfsdk:"on_start"`
	Args              types.String `tfsdk:"args"`
	AppPort           types.Int64  `tfsdk:"app_port"`
	DefaultDiskGb     types.Int64  `tfsdk:"default_disk_gb"`
	MinVRAMGb         types.Int64  `tfsdk:"min_vram_gb"`
	RecommendedVRAMGb types.Int64  `tfsdk:"recommended_vram_gb"`
	ConstraintsJSON   types.String `tfsdk:"constraints_json"`
	RegistryID        types.String `tfsdk:"registry_id"`
	Revision          types.Int64  `tfsdk:"revision"`
	CreatedAt         types.String `tfsdk:"created_at"`
}

var templateErr = errOpts{Scope: "full", Resource: "apidly_template"}

var templatePortType = types.ObjectType{AttrTypes: map[string]attr.Type{
	"port": types.Int64Type, "protocol": types.StringType, "label": types.StringType,
}}

func (r *templateResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_template"
}

// jsonObjectValidator checks that a string is a JSON object.
type jsonObjectValidator struct{}

func (jsonObjectValidator) Description(context.Context) string { return "must be a JSON object" }
func (v jsonObjectValidator) MarkdownDescription(ctx context.Context) string {
	return v.Description(ctx)
}
func (jsonObjectValidator) ValidateString(_ context.Context, req validator.StringRequest, resp *validator.StringResponse) {
	if req.ConfigValue.IsNull() || req.ConfigValue.IsUnknown() {
		return
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(req.ConfigValue.ValueString()), &m); err != nil || m == nil {
		resp.Diagnostics.AddAttributeError(req.Path, "Not a JSON object",
			`Use jsonencode({ minRamGb = 32 }) or a JSON object such as {"minRamGb": 32}.`)
	}
}

var envNameValidators = []validator.Map{mapvalidator.KeysAre(stringvalidator.RegexMatches(envNamePattern,
	"must start with a letter or _ and hold only letters, digits and _ (up to 64)"))}

func (r *templateResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	computed := func(desc string) schema.StringAttribute {
		return schema.StringAttribute{Computed: true, Description: desc, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}}
	}
	resp.Schema = schema.Schema{
		Description: "One of your organization's own templates: the image, start command, ports, variables and hardware needs a " +
			"server or endpoint starts with. Every setting changes in place (the template keeps its id and its revision " +
			"history); servers already running keep the setup they were started with. Deleting a template that servers or " +
			"requests still use hides it instead.",
		Attributes: map[string]schema.Attribute{
			"id":   schema.StringAttribute{Computed: true, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
			"slug": schema.StringAttribute{Computed: true, Description: "Short handle of the template, when it has one."},
			"name": schema.StringAttribute{Required: true, Description: "Name, 1 to 60 characters.",
				Validators: []validator.String{stringvalidator.LengthBetween(1, 60)}},
			"summary": schema.StringAttribute{Optional: true, Description: "One line shown in the template list, up to 280 characters.",
				Validators: []validator.String{stringvalidator.LengthAtMost(280)}},
			"description": schema.StringAttribute{Optional: true, Description: "Longer description, up to 8000 characters.",
				Validators: []validator.String{stringvalidator.LengthAtMost(8000)}},
			"image": schema.StringAttribute{Required: true, Description: "Container image without the tag, for example `ghcr.io/acme/trainer`.",
				Validators: []validator.String{stringvalidator.LengthBetween(1, 255)}},
			"tag": schema.StringAttribute{Optional: true, Computed: true, Default: stringdefault.StaticString("latest"),
				Description: "Image tag. Default `latest`."},
			"launch_mode": schema.StringAttribute{Required: true, Description: "`ssh`, `jupyter` or `app`.",
				Validators: []validator.String{stringvalidator.OneOf("ssh", "jupyter", "app")}},
			"env": schema.MapAttribute{Optional: true, ElementType: types.StringType,
				Description: "Variables every server of this template starts with (names and values are stored in the template and visible to your team). Use `secret_env` for passwords and tokens.",
				Validators:  envNameValidators},
			"secret_env": schema.MapAttribute{Optional: true, Sensitive: true, ElementType: types.StringType,
				Description: "Secret variables. Values are stored encrypted and never returned by the API, so Terraform keeps them from your configuration and notices only names added or removed outside Terraform.",
				Validators:  envNameValidators},
			"secret_env_keys": schema.SetAttribute{Computed: true, ElementType: types.StringType,
				Description: "Names of the secret variables the template holds."},
			"ports": schema.ListNestedAttribute{Optional: true, Description: "Ports the container listens on (up to 64).",
				NestedObject: schema.NestedAttributeObject{Attributes: map[string]schema.Attribute{
					"port": schema.Int64Attribute{Required: true, Validators: []validator.Int64{int64validator.Between(1, 65535)}},
					"protocol": schema.StringAttribute{Optional: true, Computed: true, Default: stringdefault.StaticString("tcp"),
						Description: "`tcp` (default) or `udp`.", Validators: []validator.String{stringvalidator.OneOf("tcp", "udp")}},
					"label": schema.StringAttribute{Optional: true, Validators: []validator.String{stringvalidator.LengthAtMost(40)}},
				}}},
			"start_script": schema.StringAttribute{Optional: true, Description: "Shell script run when a server starts, up to 8000 characters.",
				Validators: []validator.String{stringvalidator.LengthAtMost(8000),
					stringvalidator.ConflictsWith(path.MatchRoot("on_start"))}},
			"on_start": schema.StringAttribute{Optional: true, Description: "Deprecated name of start_script.",
				DeprecationMessage: "Use start_script (same meaning). on_start is read until 2027-05-31.",
				Validators:         []validator.String{stringvalidator.LengthAtMost(8000)}},
			"args": schema.StringAttribute{Optional: true, Description: "Container arguments; left out, the image's own command runs.",
				Validators: []validator.String{stringvalidator.LengthAtMost(2000)}},
			"app_port": schema.Int64Attribute{Optional: true, Description: "Port of the web app opened from the console (launch mode `app`).",
				Validators: []validator.Int64{int64validator.Between(1, 65535)}},
			"default_disk_gb": schema.Int64Attribute{Optional: true, Computed: true, Default: int64default.StaticInt64(50),
				Description: "Disk size suggested for a new server, 10 to 2000 GB. Default 50.", Validators: []validator.Int64{int64validator.Between(10, 2000)}},
			"min_vram_gb": schema.Int64Attribute{Optional: true, Computed: true, Default: int64default.StaticInt64(0),
				Description: "Smallest GPU memory the template runs on, 0 to 640 GB. Default 0.", Validators: []validator.Int64{int64validator.Between(0, 640)}},
			"recommended_vram_gb": schema.Int64Attribute{Optional: true, Description: "GPU memory recommended, 1 to 640 GB.",
				Validators: []validator.Int64{int64validator.Between(1, 640)}},
			"constraints_json": schema.StringAttribute{Optional: true,
				Description: "Hardware needs as a JSON object (`jsonencode({ minRamGb = 32, hosting = \"datacenter\" })`): any of `minGpuCount`, `minRamGb`, `minDiskGb`, `minDownMbps`, `minUpMbps`, `minCpuCores`, `minCudaMajor`, `region`, `hosting`, `reliability`, `directPorts`, the GPU generation and model lists and `readyProbe`. Plans that miss them are refused for this template.",
				Validators:  []validator.String{jsonObjectValidator{}}},
			"registry_id": schema.StringAttribute{Optional: true, Description: "Private registry login used to pull the image.",
				Validators: []validator.String{stringvalidator.LengthBetween(1, 64)}},
			"revision":   schema.Int64Attribute{Computed: true, Description: "Saved revision the template is at; every change adds one."},
			"created_at": computed("When the template was created."),
		},
	}
}

func (r *templateResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData, &resp.Diagnostics)
}

// ---- body ----

func optString(v types.String) any {
	if v.IsNull() || v.IsUnknown() {
		return ""
	}
	return v.ValueString()
}

func optInt(v types.Int64) any {
	if v.IsNull() || v.IsUnknown() {
		return nil
	}
	return v.ValueInt64()
}

func templatePorts(ctx context.Context, l types.List, diags *diag.Diagnostics) []map[string]any {
	out := []map[string]any{}
	if l.IsNull() || l.IsUnknown() {
		return out
	}
	var ports []templatePortModel
	diags.Append(l.ElementsAs(ctx, &ports, false)...)
	for _, p := range ports {
		m := map[string]any{"port": p.Port.ValueInt64(), "protocol": "tcp"}
		if !p.Protocol.IsNull() && !p.Protocol.IsUnknown() {
			m["protocol"] = p.Protocol.ValueString()
		}
		if !p.Label.IsNull() && !p.Label.IsUnknown() {
			m["label"] = p.Label.ValueString()
		}
		out = append(out, m)
	}
	return out
}

func constraintsBody(v types.String) map[string]any {
	m := map[string]any{}
	if !v.IsNull() && !v.IsUnknown() {
		_ = json.Unmarshal([]byte(v.ValueString()), &m)
	}
	return m
}

func strMapBody(ctx context.Context, m types.Map, diags *diag.Diagnostics) map[string]string {
	if out := mapStrings(ctx, m, diags); out != nil {
		return out
	}
	return map[string]string{}
}

// templateBody builds the API body. With prior nil (create) it holds every configured field; with prior set (update)
// only the fields whose value changed, and a field removed from the configuration is sent as its empty value, so the
// template matches the file again.
func templateBody(ctx context.Context, plan, prior *templateResourceModel, diags *diag.Diagnostics) map[string]any {
	body := map[string]any{}
	changed := func(a, b attr.Value) bool { return prior == nil || !a.Equal(b) }
	set := func(key string, isNull bool, a, b attr.Value, v func() any) {
		if prior == nil && isNull {
			return
		}
		if changed(a, b) {
			body[key] = v()
		}
	}
	var p templateResourceModel
	if prior != nil {
		p = *prior
	}
	body["name"] = plan.Name.ValueString()
	if prior != nil && plan.Name.Equal(p.Name) {
		delete(body, "name")
	}
	set("image", false, plan.Image, p.Image, func() any { return plan.Image.ValueString() })
	set("launchMode", false, plan.LaunchMode, p.LaunchMode, func() any { return plan.LaunchMode.ValueString() })
	set("tag", plan.Tag.IsNull(), plan.Tag, p.Tag, func() any { return plan.Tag.ValueString() })
	set("summary", plan.Summary.IsNull(), plan.Summary, p.Summary, func() any { return optString(plan.Summary) })
	set("description", plan.Description.IsNull(), plan.Description, p.Description, func() any { return optString(plan.Description) })
	script, priorScript := startScriptOf(*plan), startScriptOf(p)
	set("startScript", script.IsNull(), script, priorScript, func() any { return optString(script) })
	set("args", plan.Args.IsNull(), plan.Args, p.Args, func() any { return optString(plan.Args) })
	set("appPort", plan.AppPort.IsNull(), plan.AppPort, p.AppPort, func() any { return optInt(plan.AppPort) })
	set("defaultDiskGb", plan.DefaultDiskGb.IsNull(), plan.DefaultDiskGb, p.DefaultDiskGb, func() any { return plan.DefaultDiskGb.ValueInt64() })
	set("minVramGb", plan.MinVRAMGb.IsNull(), plan.MinVRAMGb, p.MinVRAMGb, func() any { return plan.MinVRAMGb.ValueInt64() })
	set("recommendedVramGb", plan.RecommendedVRAMGb.IsNull(), plan.RecommendedVRAMGb, p.RecommendedVRAMGb, func() any { return optInt(plan.RecommendedVRAMGb) })
	set("registryId", plan.RegistryID.IsNull(), plan.RegistryID, p.RegistryID, func() any {
		if plan.RegistryID.IsNull() {
			return nil
		}
		return plan.RegistryID.ValueString()
	})
	set("env", plan.Env.IsNull(), plan.Env, p.Env, func() any { return strMapBody(ctx, plan.Env, diags) })
	set("secretEnv", plan.SecretEnv.IsNull(), plan.SecretEnv, p.SecretEnv, func() any { return strMapBody(ctx, plan.SecretEnv, diags) })
	set("ports", plan.Ports.IsNull(), plan.Ports, p.Ports, func() any { return templatePorts(ctx, plan.Ports, diags) })
	if prior == nil {
		if !plan.ConstraintsJSON.IsNull() {
			body["constraints"] = constraintsBody(plan.ConstraintsJSON)
		}
	} else if !sameConstraints(plan.ConstraintsJSON, p.ConstraintsJSON) {
		body["constraints"] = constraintsBody(plan.ConstraintsJSON)
	}
	return body
}

// ---- read back ----

// normConstraints decodes a constraints object and drops what the API drops (false, null, empty lists), so a
// configuration that spells those out does not show a difference on every plan.
func normConstraints(raw string) map[string]any {
	m := map[string]any{}
	if raw == "" {
		return m
	}
	if err := json.Unmarshal([]byte(raw), &m); err != nil || m == nil {
		return map[string]any{}
	}
	for k, v := range m {
		if l, isList := v.([]any); v == nil || v == false || (isList && len(l) == 0) {
			delete(m, k)
		}
	}
	return m
}

func sameConstraints(a, b types.String) bool {
	return reflect.DeepEqual(normConstraints(a.ValueString()), normConstraints(b.ValueString()))
}

// emptyAsNull keeps a value left out of the configuration null while the API holds its empty value.
// startScriptOf is the configured start script: start_script, or the deprecated on_start.
func startScriptOf(m templateResourceModel) types.String {
	if m.StartScript.IsNull() {
		return m.OnStart
	}
	return m.StartScript
}

func emptyAsNull(prior types.String, api string) types.String {
	if api == "" && prior.IsNull() {
		return types.StringNull()
	}
	return types.StringValue(api)
}

func derefStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func int64OrNull(p *int64) types.Int64 {
	if p == nil {
		return types.Int64Null()
	}
	return types.Int64Value(*p)
}

func (r *templateResource) fill(ctx context.Context, m *templateResourceModel, t *client.Template, diags *diag.Diagnostics) {
	m.ID = types.StringValue(t.ID)
	m.Slug = types.StringValue(t.Slug)
	m.Name = types.StringValue(t.Name)
	m.Summary = emptyAsNull(m.Summary, t.Summary)
	m.Description = emptyAsNull(m.Description, t.Description)
	m.Image = types.StringValue(t.Image)
	if t.Tag != nil && *t.Tag != "" {
		m.Tag = types.StringValue(*t.Tag)
	} else {
		m.Tag = types.StringValue("latest")
	}
	m.LaunchMode = types.StringValue(t.LaunchMode)
	if len(t.Env) == 0 && m.Env.IsNull() {
		m.Env = types.MapNull(types.StringType)
	} else {
		m.Env = mapValue(t.Env)
	}

	keys := append([]string(nil), t.SecretEnvKeys...)
	sort.Strings(keys)
	m.SecretEnvKeys = stringSet(keys)
	prior := mapStrings(ctx, m.SecretEnv, diags)
	if len(keys) == 0 && m.SecretEnv.IsNull() {
		m.SecretEnv = types.MapNull(types.StringType)
	} else if out, _ := envAfterDrift(prior, keys); out != nil {
		m.SecretEnv = mapValue(out)
	}

	if len(t.Ports) == 0 && m.Ports.IsNull() {
		m.Ports = types.ListNull(templatePortType)
	} else {
		vals := make([]attr.Value, 0, len(t.Ports))
		for _, p := range t.Ports {
			proto := p.Protocol
			if proto == "" {
				proto = "tcp"
			}
			vals = append(vals, types.ObjectValueMust(templatePortType.AttrTypes, map[string]attr.Value{
				"port": types.Int64Value(p.Port), "protocol": types.StringValue(proto), "label": strOrNullEmpty(p.Label),
			}))
		}
		m.Ports = types.ListValueMust(templatePortType, vals)
	}
	script := t.StartScript
	if script == nil {
		script = t.OnStart
	}
	// The value goes to whichever spelling the configuration uses (start_script on import).
	if !m.OnStart.IsNull() && m.StartScript.IsNull() {
		m.OnStart = emptyAsNull(m.OnStart, derefStr(script))
	} else {
		m.StartScript = emptyAsNull(m.StartScript, derefStr(script))
	}
	m.Args = emptyAsNull(m.Args, derefStr(t.Args))
	m.AppPort = int64OrNull(t.AppPort)
	m.DefaultDiskGb = types.Int64Value(t.DefaultDiskGb)
	m.MinVRAMGb = types.Int64Value(t.MinVRAMGb)
	m.RecommendedVRAMGb = int64OrNull(t.RecommendedVRAMGb)
	m.RegistryID = strOrNull(t.RegistryID)

	api := client.RawJSON(t.Constraints)
	switch {
	case len(normConstraints(api)) == 0 && m.ConstraintsJSON.IsNull():
		m.ConstraintsJSON = types.StringNull()
	case !m.ConstraintsJSON.IsNull() && sameConstraints(m.ConstraintsJSON, types.StringValue(api)):
		// Same object: keep the configured text (key order, spacing, explicit false values).
	default:
		var buf bytes.Buffer
		if err := json.Compact(&buf, []byte(api)); err != nil || api == "" {
			m.ConstraintsJSON = types.StringValue("{}")
		} else {
			m.ConstraintsJSON = types.StringValue(buf.String())
		}
	}
	m.Revision = types.Int64Value(t.Revision)
	m.CreatedAt = types.StringValue(t.CreatedAt)
}

// ---- CRUD ----

func (r *templateResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	if r.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var plan templateResourceModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	body := templateBody(ctx, &plan, nil, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	t, err := r.c.CreateTemplate(ctx, body, client.NewIdempotencyKey())
	if err != nil {
		addAPIError(&resp.Diagnostics, "Creating the template", err, templateErr)
		return
	}
	r.fill(ctx, &plan, t, &resp.Diagnostics)
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

func (r *templateResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	if r.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var state templateResourceModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	t, err := r.c.GetTemplate(ctx, state.ID.ValueString())
	if client.IsGone(err) {
		resp.State.RemoveResource(ctx)
		return
	}
	if err != nil {
		addAPIError(&resp.Diagnostics, "Reading the template", err, templateErr)
		return
	}
	if !t.Custom {
		resp.Diagnostics.AddAttributeError(path.Root("id"), "Not one of your organization's templates",
			"Template "+t.ID+" is in the public catalogue, which cannot be managed. Use the apidly_template data source to read it, or copy it into a template of your own.")
		return
	}
	r.fill(ctx, &state, t, &resp.Diagnostics)
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (r *templateResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	if r.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var plan, state templateResourceModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	body := templateBody(ctx, &plan, &state, &resp.Diagnostics)
	if resp.Diagnostics.HasError() {
		return
	}
	plan.ID = state.ID
	var t *client.Template
	var err error
	if len(body) == 0 {
		t, err = r.c.GetTemplate(ctx, state.ID.ValueString())
	} else {
		t, err = r.c.UpdateTemplate(ctx, state.ID.ValueString(), body)
	}
	if err != nil {
		addAPIError(&resp.Diagnostics, "Changing the template", err, templateErr)
		return
	}
	r.fill(ctx, &plan, t, &resp.Diagnostics)
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

func (r *templateResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	if r.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var state templateResourceModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	out, err := r.c.DeleteTemplate(ctx, state.ID.ValueString())
	if err != nil {
		if !client.IsGone(err) {
			addAPIError(&resp.Diagnostics, "Deleting the template", err, templateErr)
		}
		return
	}
	if out.Hidden {
		resp.Diagnostics.AddWarning("The template was hidden, not deleted",
			"Servers or requests still use template "+state.ID.ValueString()+", so it was hidden from your template list instead of deleted. It is removed from the Terraform state; the servers that use it keep running.")
	}
}

func (r *templateResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
}
