package provider

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"time"

	"github.com/hashicorp/terraform-plugin-framework-timeouts/resource/timeouts"
	"github.com/hashicorp/terraform-plugin-framework-validators/int64validator"
	"github.com/hashicorp/terraform-plugin-framework-validators/mapvalidator"
	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/boolplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/int64planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/listplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"
	"github.com/hashicorp/terraform-plugin-framework/types/basetypes"

	"github.com/apidly/terraform-provider-apidly/internal/client"
)

var (
	_ resource.Resource                   = (*endpointResource)(nil)
	_ resource.ResourceWithImportState    = (*endpointResource)(nil)
	_ resource.ResourceWithValidateConfig = (*endpointResource)(nil)
)

// NewEndpointResource is the apidly_endpoint factory.
func NewEndpointResource() resource.Resource { return &endpointResource{} }

type endpointResource struct{ c *client.Client }

var endpointErr = errOpts{Scope: "full", Resource: "apidly_endpoint"}

const (
	endpointCreateTimeout = 30 * time.Minute
	endpointUpdateTimeout = 30 * time.Minute
	endpointDeleteTimeout = 15 * time.Minute
)

type endpointModel struct {
	ID                 types.String   `tfsdk:"id"`
	Name               types.String   `tfsdk:"name"`
	Model              types.String   `tfsdk:"model"`
	HFTokenSecret      types.String   `tfsdk:"hf_token_secret"`
	PlanID             types.String   `tfsdk:"plan_id"`
	TemplateID         types.String   `tfsdk:"template_id"`
	DiskGb             types.Int64    `tfsdk:"disk_gb"`
	Env                types.Map      `tfsdk:"env"`
	Constraints        types.Object   `tfsdk:"constraints"`
	HTTPPort           types.Int64    `tfsdk:"http_port"`
	HealthPath         types.String   `tfsdk:"health_path"`
	MinWorkers         types.Int64    `tfsdk:"min_workers"`
	MaxWorkers         types.Int64    `tfsdk:"max_workers"`
	IdleSeconds        types.Int64    `tfsdk:"idle_seconds"`
	TargetConcurrency  types.Int64    `tfsdk:"target_concurrency"`
	StartupSeconds     types.Int64    `tfsdk:"startup_seconds"`
	ColdStartNote      types.String   `tfsdk:"cold_start_note"`
	MinWarmWorkers     types.Int64    `tfsdk:"min_warm_workers"`
	WarmPercent        types.Int64    `tfsdk:"warm_percent"`
	MaxQueueSeconds    types.Int64    `tfsdk:"max_queue_seconds"`
	TargetQueueSeconds types.Int64    `tfsdk:"target_queue_seconds"`
	JobMode            types.String   `tfsdk:"job_mode"`
	JobTimeoutSeconds  types.Int64    `tfsdk:"job_timeout_seconds"`
	RolloutMaxSurge    types.Int64    `tfsdk:"rollout_max_surge"`
	AutoRollback       types.Bool     `tfsdk:"auto_rollback"`
	RateLimitPerMinute types.Int64    `tfsdk:"rate_limit_per_minute"`
	FallbackPlanIDs    types.List     `tfsdk:"fallback_plan_ids"`
	MaxHourlySpendUsd  types.String   `tfsdk:"max_hourly_spend_usd"`
	ModelCache         types.Object   `tfsdk:"model_cache"`
	State              types.String   `tfsdk:"state"`
	PausedReason       types.String   `tfsdk:"paused_reason"`
	URL                types.String   `tfsdk:"url"`
	OpenAIBaseURL      types.String   `tfsdk:"openai_base_url"`
	APIKind            types.String   `tfsdk:"api_kind"`
	DesiredWorkers     types.Int64    `tfsdk:"desired_workers"`
	DesiredWarm        types.Int64    `tfsdk:"desired_warm"`
	EnvKeys            types.List     `tfsdk:"env_keys"`
	CreatedAt          types.String   `tfsdk:"created_at"`
	WorkerHourlyMicros types.String   `tfsdk:"worker_hourly_micros"`
	WorkerHourlyUsd    types.String   `tfsdk:"worker_hourly_usd"`
	MaxHourlyUsd       types.String   `tfsdk:"max_hourly_usd"`
	Timeouts           timeouts.Value `tfsdk:"timeouts"`
}

var modelCacheAttrTypes = map[string]attr.Type{"enabled": types.BoolType, "size_gb": types.Int64Type}

// intFields lists the scaling integers: Terraform name, API name, range.
var endpointIntFields = []struct {
	tf, api  string
	min, max int64
	get      func(m *endpointModel) *types.Int64
	fromAPI  func(e *client.Endpoint) int64
}{
	{"min_workers", "minWorkers", 0, 10, func(m *endpointModel) *types.Int64 { return &m.MinWorkers }, func(e *client.Endpoint) int64 { return e.MinWorkers }},
	{"max_workers", "maxWorkers", 1, 20, func(m *endpointModel) *types.Int64 { return &m.MaxWorkers }, func(e *client.Endpoint) int64 { return e.MaxWorkers }},
	{"idle_seconds", "idleSeconds", 60, 86400, func(m *endpointModel) *types.Int64 { return &m.IdleSeconds }, func(e *client.Endpoint) int64 { return e.IdleSeconds }},
	{"target_concurrency", "targetConcurrency", 1, 256, func(m *endpointModel) *types.Int64 { return &m.TargetConcurrency }, func(e *client.Endpoint) int64 { return e.TargetConcurrency }},
	{"startup_seconds", "startupSeconds", 120, 7200, func(m *endpointModel) *types.Int64 { return &m.StartupSeconds }, func(e *client.Endpoint) int64 { return e.StartupSeconds }},
	{"min_warm_workers", "minWarmWorkers", 0, 10, func(m *endpointModel) *types.Int64 { return &m.MinWarmWorkers }, func(e *client.Endpoint) int64 { return e.MinWarmWorkers }},
	{"warm_percent", "warmPercent", 0, 500, func(m *endpointModel) *types.Int64 { return &m.WarmPercent }, func(e *client.Endpoint) int64 { return e.WarmPercent }},
	{"max_queue_seconds", "maxQueueSeconds", 0, 900, func(m *endpointModel) *types.Int64 { return &m.MaxQueueSeconds }, func(e *client.Endpoint) int64 { return e.MaxQueueSeconds }},
	{"target_queue_seconds", "targetQueueSeconds", 1, 120, func(m *endpointModel) *types.Int64 { return &m.TargetQueueSeconds }, func(e *client.Endpoint) int64 { return e.TargetQueueSeconds }},
	{"job_timeout_seconds", "jobTimeoutSeconds", 10, 3600, func(m *endpointModel) *types.Int64 { return &m.JobTimeoutSeconds }, func(e *client.Endpoint) int64 { return e.JobTimeoutSeconds }},
	{"rollout_max_surge", "rolloutMaxSurge", 1, 5, func(m *endpointModel) *types.Int64 { return &m.RolloutMaxSurge }, func(e *client.Endpoint) int64 { return e.RolloutMaxSurge }},
}

var healthPathPattern = regexp.MustCompile(`^/[A-Za-z0-9._~!$&'()*+,;=:@%/-]*$`)

func (r *endpointResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_endpoint"
}

func (r *endpointResource) Schema(ctx context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	useState := []planmodifier.String{stringplanmodifier.UseStateForUnknown()}
	optCompStr := func(desc string, v ...validator.String) schema.StringAttribute {
		return schema.StringAttribute{Optional: true, Computed: true, Description: desc, PlanModifiers: useState, Validators: v}
	}
	attrs := map[string]schema.Attribute{
		"id": schema.StringAttribute{Computed: true, PlanModifiers: useState},
		"name": optCompStr("Name, 1 to 40 characters. Required for a manual setup; chosen by the API with model. Changes in place.",
			stringvalidator.LengthBetween(1, 40)),
		"model": schema.StringAttribute{Optional: true, Description: "Create from a model (a Hub id, model page address or slug); the API picks template, plan and disk. Create-only.",
			PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()}, Validators: []validator.String{stringvalidator.LengthBetween(1, 200)}},
		"hf_token_secret": schema.StringAttribute{Optional: true, Description: "With model: name of a stored secret holding a Hub access token for a gated model. Create-only.",
			PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()},
			Validators:    []validator.String{stringvalidator.RegexMatches(regexp.MustCompile(`^[A-Z][A-Z0-9_]{0,63}$`), "must be a secret name such as HF_TOKEN")}},
		"plan_id": schema.StringAttribute{Optional: true, Computed: true, Description: "Plan of the workers (manual setup). A change replaces the endpoint.",
			PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown(), stringplanmodifier.RequiresReplace()},
			Validators:    []validator.String{stringvalidator.LengthBetween(1, 64)}},
		"template_id": optCompStr("Template of the workers. Changes in place (workers are replaced one by one).", stringvalidator.LengthBetween(1, 64)),
		"disk_gb": schema.Int64Attribute{Optional: true, Computed: true, Description: "Disk of each worker, GB. Changes in place (rolling).",
			PlanModifiers: []planmodifier.Int64{int64planmodifier.UseStateForUnknown()}, Validators: []validator.Int64{int64validator.Between(1, 2000)}},
		"env": schema.MapAttribute{Optional: true, Sensitive: true, ElementType: types.StringType,
			Description: "Worker environment. Values are never returned; drift is detected on key names. Changes in place (removed keys are removed).",
			Validators: []validator.Map{mapvalidator.KeysAre(stringvalidator.RegexMatches(envNamePattern, "must be a variable name")),
				mapvalidator.ValueStringsAre(stringvalidator.LengthAtMost(4096))}},
		"constraints": schema.SingleNestedAttribute{Optional: true, Attributes: constraintsSchemaAttributes(),
			Description: "Hardware needs passed to every worker request. Changes in place."},
		"http_port": schema.Int64Attribute{Optional: true, Computed: true, Description: "Worker HTTP port. A change replaces the endpoint.",
			PlanModifiers: []planmodifier.Int64{int64planmodifier.UseStateForUnknown(), int64planmodifier.RequiresReplace()},
			Validators:    []validator.Int64{int64validator.Between(1, 65535)}},
		"health_path":     optCompStr("Health check path.", stringvalidator.LengthAtMost(200), stringvalidator.RegexMatches(healthPathPattern, "must start with / and be a URL path")),
		"cold_start_note": optCompStr("Shown to callers while a worker starts (up to 300 characters).", stringvalidator.LengthAtMost(300)),
		"job_mode":        optCompStr("sync or kit.", stringvalidator.OneOf("sync", "kit")),
		"fallback_plan_ids": schema.ListAttribute{Optional: true, Computed: true, ElementType: types.StringType,
			PlanModifiers: []planmodifier.List{listplanmodifier.UseStateForUnknown()}},
		"auto_rollback": schema.BoolAttribute{Optional: true, Computed: true, PlanModifiers: []planmodifier.Bool{boolplanmodifier.UseStateForUnknown()},
			Description: "When a worker on the new setup fails its health check during a rolling update, roll back to the earlier setup by itself " +
				"instead of pausing (once: an automatic rollback never rolls back again). The API's default is false. Changes in place."},
		"rate_limit_per_minute": schema.Int64Attribute{Optional: true, Validators: []validator.Int64{int64validator.Between(1, 1200)},
			Description: "The endpoint's own proxy limit per minute, all keys together (1 to 1200). It can only lower the platform limit of 1200. " +
				"Left out (or removed): the platform limit. Over it callers get 429 rate_limited with Retry-After. Changes in place."},
		"max_hourly_spend_usd": schema.StringAttribute{Optional: true, Validators: []validator.String{usdValidator},
			Description: "Most all workers may cost together per hour, in dollars (0.01 to 100000). Removing it removes the cap."},
		"model_cache": schema.SingleNestedAttribute{Optional: true, Description: "Per-worker model cache (the feature may be switched off).",
			Attributes: map[string]schema.Attribute{
				"enabled": schema.BoolAttribute{Required: true},
				"size_gb": schema.Int64Attribute{Optional: true, Validators: []validator.Int64{int64validator.Between(10, 1000)}},
			}},
		"state": schema.StringAttribute{Optional: true, Computed: true, PlanModifiers: useState,
			Description: "active, paused or stopped. Left out, Terraform never pauses or resumes the endpoint. The platform pauses an endpoint itself when the balance runs low " +
				"or workers keep failing; with state = \"active\" the next apply resumes it, and it is paused again if the cause is still there.",
			Validators: []validator.String{stringvalidator.OneOf("active", "paused", "stopped")}},
		"paused_reason":        schema.StringAttribute{Computed: true, Description: "manual, runway or failures."},
		"url":                  schema.StringAttribute{Computed: true, PlanModifiers: useState},
		"openai_base_url":      schema.StringAttribute{Computed: true, PlanModifiers: useState},
		"api_kind":             schema.StringAttribute{Computed: true},
		"desired_workers":      schema.Int64Attribute{Computed: true},
		"desired_warm":         schema.Int64Attribute{Computed: true},
		"env_keys":             schema.ListAttribute{Computed: true, ElementType: types.StringType},
		"created_at":           schema.StringAttribute{Computed: true, PlanModifiers: useState},
		"worker_hourly_micros": schema.StringAttribute{Computed: true, Description: "One more worker per hour at today's price, micros."},
		"worker_hourly_usd":    schema.StringAttribute{Computed: true},
		"max_hourly_usd": schema.StringAttribute{Optional: true, Validators: []validator.String{usdValidator},
			Description: "Guard: create fails, with nothing created, when the most the endpoint may cost per hour (the dry-run price, or the spending cap if lower) is higher."},
		"timeouts": timeouts.Attributes(ctx, timeouts.Opts{Create: true, Update: true, Delete: true}),
	}
	for _, f := range endpointIntFields {
		attrs[f.tf] = schema.Int64Attribute{Optional: true, Computed: true,
			PlanModifiers: []planmodifier.Int64{int64planmodifier.UseStateForUnknown()},
			Validators:    []validator.Int64{int64validator.Between(f.min, f.max)}}
	}
	resp.Schema = schema.Schema{
		Description: "A serverless endpoint. Workers are ordinary servers billed by the second while they exist. The platform may have endpoints switched off for the account.",
		Attributes:  attrs,
	}
}

func (r *endpointResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData, &resp.Diagnostics)
}

// ValidateConfig: either model, or a manual setup (name, plan_id, template_id, disk_gb).
func (r *endpointResource) ValidateConfig(ctx context.Context, req resource.ValidateConfigRequest, resp *resource.ValidateConfigResponse) {
	var cfg endpointModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &cfg)...)
	if resp.Diagnostics.HasError() || cfg.Model.IsUnknown() {
		return
	}
	if !cfg.Model.IsNull() {
		// With model the API chooses these, and the create call does not take them (a strict body); http_port cannot be
		// changed later either. (Scaling and the other settings are sent in a PATCH right after the create.)
		for _, p := range []struct {
			name, what string
			null       bool
		}{
			{"plan_id", "plan", cfg.PlanID.IsNull()},
			{"template_id", "worker template", cfg.TemplateID.IsNull()},
			{"disk_gb", "disk", cfg.DiskGb.IsNull()},
			{"env", "variables", cfg.Env.IsNull()},
			{"http_port", "port", cfg.HTTPPort.IsNull()},
		} {
			if !p.null {
				resp.Diagnostics.AddAttributeError(path.Root(p.name), p.name+" conflicts with model",
					"With model the API chooses the "+p.what+"; leave "+p.name+" out (or use a manual setup without model).")
			}
		}
		return
	}
	if !cfg.HFTokenSecret.IsNull() {
		resp.Diagnostics.AddAttributeError(path.Root("hf_token_secret"), "hf_token_secret needs model", "hf_token_secret is only used when the endpoint is created from a model.")
	}
	for _, p := range []struct {
		name string
		null bool
	}{{"name", cfg.Name.IsNull()}, {"plan_id", cfg.PlanID.IsNull()}, {"template_id", cfg.TemplateID.IsNull()}, {"disk_gb", cfg.DiskGb.IsNull()}} {
		if p.null {
			resp.Diagnostics.AddAttributeError(path.Root(p.name), "Missing "+p.name,
				"Set either model, or a manual setup with name, plan_id, template_id and disk_gb.")
		}
	}
}

func modelCacheBody(ctx context.Context, o types.Object, diags *diag.Diagnostics) any {
	if o.IsNull() || o.IsUnknown() {
		return map[string]any{"enabled": false}
	}
	var m struct {
		Enabled types.Bool  `tfsdk:"enabled"`
		SizeGb  types.Int64 `tfsdk:"size_gb"`
	}
	diags.Append(o.As(ctx, &m, basetypes.ObjectAsOptions{})...)
	return client.ModelCache{Enabled: m.Enabled.ValueBool(), SizeGb: int64Ptr(m.SizeGb)}
}

// spendJSON converts a dollar string to a JSON number without a float.
func spendJSON(v types.String, diags *diag.Diagnostics) any {
	if v.IsNull() || v.IsUnknown() {
		return nil
	}
	m, ok := usdToMicrosDiag(v, path.Root("max_hourly_spend_usd"), diags)
	if !ok {
		return nil
	}
	return json.Number(client.MicrosToJSONNumber(m))
}

// maxHourlyMicros is the most the endpoint may cost per hour, all max_workers running. With model, the API's dry run
// prices its own choice (fromModel.maxHourlyMicros). The API accepts a dry run only with model (a manual body answers
// 400 invalid_query), so a manual setup is priced the same way from GET /plans: per worker the plan's compute price
// plus storage for disk_gb (and the model cache), times max_workers (the API's default, 1, when it is left out).
func (r *endpointResource) maxHourlyMicros(ctx context.Context, plan endpointModel, body map[string]any) (int64, error) {
	if !plan.Model.IsNull() && !plan.Model.IsUnknown() {
		s, err := r.c.EndpointDryRunMaxHourlyMicros(ctx, body)
		if err != nil {
			return 0, err
		}
		if s == "" {
			return 0, fmt.Errorf("the API returned no price for model %q (its dry run chose nothing); nothing was created", plan.Model.ValueString())
		}
		return client.ParseMicros(s)
	}
	pl, err := r.c.FindPlan(ctx, plan.PlanID.ValueString())
	if err != nil {
		return 0, err
	}
	if pl == nil {
		return 0, fmt.Errorf("plan %q is not in GET /plans", plan.PlanID.ValueString())
	}
	per, err := client.ParseMicros(pl.HourlyPriceMicros)
	if err != nil {
		return 0, err
	}
	var perGb int64
	if pl.StorageHourlyMicrosPerGb != "" {
		if perGb, err = client.ParseMicros(pl.StorageHourlyMicrosPerGb); err != nil {
			return 0, err
		}
	}
	gb := plan.DiskGb.ValueInt64()
	if mc, ok := body["modelCache"].(client.ModelCache); ok && mc.Enabled && mc.SizeGb != nil {
		gb += *mc.SizeGb
	}
	per += perGb * gb
	workers := int64(1)
	if !plan.MaxWorkers.IsNull() && !plan.MaxWorkers.IsUnknown() {
		workers = plan.MaxWorkers.ValueInt64()
	}
	return per * workers, nil
}

func (r *endpointResource) createBody(ctx context.Context, plan endpointModel, diags *diag.Diagnostics) map[string]any {
	body := map[string]any{}
	setStr := func(k string, v types.String) {
		if !v.IsNull() && !v.IsUnknown() {
			body[k] = v.ValueString()
		}
	}
	setInt := func(k string, v types.Int64) {
		if !v.IsNull() && !v.IsUnknown() {
			body[k] = v.ValueInt64()
		}
	}
	setStr("model", plan.Model)
	setStr("hfTokenSecret", plan.HFTokenSecret)
	setStr("name", plan.Name)
	setStr("planId", plan.PlanID)
	setStr("templateId", plan.TemplateID)
	setInt("diskGb", plan.DiskGb)
	setInt("httpPort", plan.HTTPPort)
	setStr("healthPath", plan.HealthPath)
	setStr("coldStartNote", plan.ColdStartNote)
	setStr("jobMode", plan.JobMode)
	for _, f := range endpointIntFields {
		setInt(f.api, *f.get(&plan))
	}
	if env := mapStrings(ctx, plan.Env, diags); env != nil {
		body["env"] = env
	}
	if c := constraintsFromObject(ctx, plan.Constraints, diags); c != nil {
		body["constraints"] = c
	}
	if ids := listStrings(ctx, plan.FallbackPlanIDs, diags); ids != nil {
		body["fallbackPlanIds"] = ids
	}
	if s := spendJSON(plan.MaxHourlySpendUsd, diags); s != nil {
		body["maxHourlySpendUsd"] = s
	}
	if !plan.ModelCache.IsNull() && !plan.ModelCache.IsUnknown() {
		body["modelCache"] = modelCacheBody(ctx, plan.ModelCache, diags)
	}
	if !plan.AutoRollback.IsNull() && !plan.AutoRollback.IsUnknown() {
		body["autoRollback"] = plan.AutoRollback.ValueBool()
	}
	setInt("rateLimitPerMinute", plan.RateLimitPerMinute)
	return body
}

// endpointModelKeys are the only fields POST /endpoints takes together with model (the API's one-call form is a strict
// object). Everything else a configuration sets is sent in one PATCH right after the create.
var endpointModelKeys = map[string]bool{"model": true, "name": true, "hfTokenSecret": true, "minWorkers": true, "maxWorkers": true, "modelCache": true}

// splitModelBody separates, for a create from model, the create body from the settings PATCH sends next. A manual
// setup is sent whole (follow is nil).
func splitModelBody(body map[string]any) (create, follow map[string]any) {
	if _, ok := body["model"]; !ok {
		return body, nil
	}
	create, follow = map[string]any{}, map[string]any{}
	for k, v := range body {
		if endpointModelKeys[k] {
			create[k] = v
		} else {
			follow[k] = v
		}
	}
	if len(follow) == 0 {
		follow = nil
	}
	return create, follow
}

func fillEndpoint(m *endpointModel, d *client.EndpointDetail) {
	e := &d.Endpoint
	m.ID = types.StringValue(e.ID)
	m.Name = types.StringValue(e.Name)
	m.PlanID = strOrNullEmpty(e.PlanID)
	m.TemplateID = strOrNullEmpty(e.TemplateID)
	m.DiskGb = types.Int64Value(e.DiskGb)
	m.HTTPPort = types.Int64Value(e.HTTPPort)
	m.AutoRollback = types.BoolValue(e.AutoRollback)
	if e.RateLimitPerMinute != nil {
		m.RateLimitPerMinute = types.Int64Value(*e.RateLimitPerMinute)
	} else {
		m.RateLimitPerMinute = types.Int64Null()
	}
	m.HealthPath = types.StringValue(e.HealthPath)
	m.ColdStartNote = types.StringValue(e.ColdStartNote)
	m.JobMode = strOrNullEmpty(e.JobMode)
	for _, f := range endpointIntFields {
		*f.get(m) = types.Int64Value(f.fromAPI(e))
	}
	fb := e.FallbackPlanIDs
	if fb == nil {
		fb = []string{}
	}
	m.FallbackPlanIDs = stringList(fb)

	switch {
	case e.MaxHourlySpendMicros == nil:
		m.MaxHourlySpendUsd = types.StringNull()
	default:
		apiMicros, err := client.ParseMicros(*e.MaxHourlySpendMicros)
		cur, ok := int64(-1), false
		if !m.MaxHourlySpendUsd.IsNull() && !m.MaxHourlySpendUsd.IsUnknown() {
			if v, err := client.USDToMicros(m.MaxHourlySpendUsd.ValueString()); err == nil {
				cur, ok = v, true
			}
		}
		if err == nil && (!ok || cur != apiMicros) {
			m.MaxHourlySpendUsd = types.StringValue(client.MicrosToJSONNumber(apiMicros))
		}
	}

	empty := e.Constraints == nil || *e.Constraints == (client.Constraints{})
	if empty {
		m.Constraints = types.ObjectNull(constraintsAttrTypes)
	} else {
		m.Constraints = constraintsToObject(e.Constraints)
	}

	if e.ModelCache == nil || !e.ModelCache.Enabled {
		if m.ModelCache.IsUnknown() || (!m.ModelCache.IsNull() && m.ModelCache.Attributes()["enabled"].Equal(types.BoolValue(true))) {
			m.ModelCache = types.ObjectNull(modelCacheAttrTypes)
		}
	} else {
		size := types.Int64Null()
		if e.ModelCache.SizeGb != nil {
			size = types.Int64Value(*e.ModelCache.SizeGb)
		}
		m.ModelCache = types.ObjectValueMust(modelCacheAttrTypes, map[string]attr.Value{"enabled": types.BoolValue(true), "size_gb": size})
	}

	m.State = types.StringValue(e.Status)
	m.PausedReason = strOrNull(e.PausedReason)
	m.URL = types.StringValue(e.URL)
	m.OpenAIBaseURL = strOrNullEmpty(e.OpenAIBaseURL)
	m.APIKind = strOrNullEmpty(e.APIKind)
	m.DesiredWorkers = types.Int64Value(e.DesiredWorkers)
	m.DesiredWarm = types.Int64Value(e.DesiredWarm)
	keys := e.EnvKeys
	if keys == nil {
		keys = []string{}
	}
	m.EnvKeys = stringList(keys)
	m.CreatedAt = strOrNullEmpty(e.CreatedAt)
	m.WorkerHourlyMicros = strOrNullEmpty(d.WorkerHourlyMicros)
	m.WorkerHourlyUsd = strOrNullEmpty(d.WorkerHourlyUsd)

	if !m.Env.IsNull() && !m.Env.IsUnknown() {
		prior := map[string]string{}
		for k, v := range m.Env.Elements() {
			if sv, ok := v.(types.String); ok {
				prior[k] = sv.ValueString()
			}
		}
		if next, drift := envAfterDrift(prior, keys); drift {
			m.Env = mapValue(next)
		}
	}
	if m.Timeouts.IsNull() || m.Timeouts.IsUnknown() {
		m.Timeouts = timeouts.Value{Object: types.ObjectNull(timeoutsAttrTypes(true, true, true))}
	}
}

func (r *endpointResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	if r.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var plan, config endpointModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.Config.Get(ctx, &config)...)
	if resp.Diagnostics.HasError() {
		return
	}
	timeout, d := plan.Timeouts.Create(ctx, endpointCreateTimeout)
	resp.Diagnostics.Append(d...)
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	body, follow := splitModelBody(r.createBody(ctx, plan, &resp.Diagnostics))
	if resp.Diagnostics.HasError() {
		return
	}
	if max, ok := usdToMicrosDiag(plan.MaxHourlyUsd, path.Root("max_hourly_usd"), &resp.Diagnostics); ok {
		most, err := r.maxHourlyMicros(ctx, plan, body)
		if err != nil {
			addAPIError(&resp.Diagnostics, "Pricing the endpoint (nothing created)", err, endpointErr)
			return
		}
		if capM, ok := usdToMicrosDiag(plan.MaxHourlySpendUsd, path.Root("max_hourly_spend_usd"), &resp.Diagnostics); ok && capM < most {
			most = capM
		}
		if most > max {
			resp.Diagnostics.AddAttributeError(path.Root("max_hourly_usd"), "The endpoint may cost more than max_hourly_usd",
				fmt.Sprintf("At most $%s/hour, above max_hourly_usd = %s. Nothing was created.", client.MicrosToUSD(most), plan.MaxHourlyUsd.ValueString()))
			return
		}
	}

	e, err := r.c.CreateEndpoint(ctx, body, client.NewIdempotencyKey())
	if err != nil {
		addAPIError(&resp.Diagnostics, "Creating the endpoint", err, endpointErr)
		return
	}
	plan.ID = types.StringValue(e.ID)
	if follow != nil {
		// The settings the one-call form does not take. The endpoint exists already: on a failure it stays in state
		// (Terraform marks it tainted), as after any other failure once a resource exists.
		if _, err := r.c.UpdateEndpoint(ctx, e.ID, follow); err != nil {
			fillEndpoint(&plan, &client.EndpointDetail{Endpoint: *e})
			resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
			addAPIError(&resp.Diagnostics, "Applying the endpoint's settings after creating it from model", err, endpointErr)
			return
		}
	}
	detail, err := r.c.GetEndpoint(ctx, e.ID)
	if err != nil {
		fillEndpoint(&plan, &client.EndpointDetail{Endpoint: *e})
		resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
		addAPIError(&resp.Diagnostics, "Reading the new endpoint", err, endpointErr)
		return
	}
	fillEndpoint(&plan, detail)
	if !config.State.IsNull() && config.State.ValueString() != detail.Endpoint.Status {
		if err := r.setState(ctx, e.ID, detail.Endpoint.Status, config.State.ValueString()); err != nil {
			resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
			addAPIError(&resp.Diagnostics, "Setting the endpoint state", err, endpointErr)
			return
		}
		plan.State = config.State
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

// setState moves an endpoint between active, paused and stopped.
func (r *endpointResource) setState(ctx context.Context, id, current, want string) error {
	var action string
	switch {
	case want == current:
		return nil
	case want == "stopped":
		action = "stop"
	case want == "paused" && current == "active":
		action = "pause"
	case want == "active":
		action = "resume" // works from paused and from stopped
	case want == "paused" && current == "stopped":
		return fmt.Errorf("a stopped endpoint cannot be paused; set state = \"active\" to start it again, or \"stopped\"")
	default:
		return fmt.Errorf("cannot move the endpoint from %s to %s", current, want)
	}
	_, err := r.c.EndpointAction(ctx, id, action)
	return err
}

func (r *endpointResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	if r.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var state endpointModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	d, err := r.c.GetEndpoint(ctx, state.ID.ValueString())
	if client.IsGone(err) {
		resp.State.RemoveResource(ctx)
		return
	}
	if err != nil {
		// 404 feature_unavailable lands here: the state is kept (section 10).
		addAPIError(&resp.Diagnostics, "Reading the endpoint", err, endpointErr)
		return
	}
	fillEndpoint(&state, d)
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (r *endpointResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	if r.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var plan, state, config endpointModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	resp.Diagnostics.Append(req.Config.Get(ctx, &config)...)
	if resp.Diagnostics.HasError() {
		return
	}
	timeout, d := plan.Timeouts.Update(ctx, endpointUpdateTimeout)
	resp.Diagnostics.Append(d...)
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	id := state.ID.ValueString()

	patch := map[string]any{}
	str := func(k string, p, s types.String) {
		if !p.IsUnknown() && !p.IsNull() && !p.Equal(s) {
			patch[k] = p.ValueString()
		}
	}
	num := func(k string, p, s types.Int64) {
		if !p.IsUnknown() && !p.IsNull() && !p.Equal(s) {
			patch[k] = p.ValueInt64()
		}
	}
	str("name", plan.Name, state.Name)
	str("templateId", plan.TemplateID, state.TemplateID)
	num("diskGb", plan.DiskGb, state.DiskGb)
	str("healthPath", plan.HealthPath, state.HealthPath)
	str("coldStartNote", plan.ColdStartNote, state.ColdStartNote)
	str("jobMode", plan.JobMode, state.JobMode)
	for _, f := range endpointIntFields {
		num(f.api, *f.get(&plan), *f.get(&state))
	}
	if !plan.FallbackPlanIDs.IsUnknown() && !plan.FallbackPlanIDs.Equal(state.FallbackPlanIDs) {
		ids := listStrings(ctx, plan.FallbackPlanIDs, &resp.Diagnostics)
		if ids == nil {
			ids = []string{}
		}
		patch["fallbackPlanIds"] = ids
	}
	if !plan.Env.Equal(state.Env) {
		env := mapStrings(ctx, plan.Env, &resp.Diagnostics)
		if env == nil {
			env = map[string]string{}
		}
		patch["env"] = env
		patch["envKeep"] = []string{}
	}
	if !plan.Constraints.Equal(state.Constraints) {
		if c := constraintsFromObject(ctx, plan.Constraints, &resp.Diagnostics); c != nil {
			patch["constraints"] = c
		} else {
			patch["constraints"] = nil
		}
	}
	if !plan.MaxHourlySpendUsd.Equal(state.MaxHourlySpendUsd) {
		patch["maxHourlySpendUsd"] = spendJSON(plan.MaxHourlySpendUsd, &resp.Diagnostics)
	}
	if !plan.ModelCache.Equal(state.ModelCache) {
		patch["modelCache"] = modelCacheBody(ctx, plan.ModelCache, &resp.Diagnostics)
	}
	if !plan.AutoRollback.IsUnknown() && !plan.AutoRollback.IsNull() && !plan.AutoRollback.Equal(state.AutoRollback) {
		patch["autoRollback"] = plan.AutoRollback.ValueBool()
	}
	if !plan.RateLimitPerMinute.Equal(state.RateLimitPerMinute) {
		if plan.RateLimitPerMinute.IsNull() {
			patch["rateLimitPerMinute"] = nil // back to the platform limit
		} else if !plan.RateLimitPerMinute.IsUnknown() {
			patch["rateLimitPerMinute"] = plan.RateLimitPerMinute.ValueInt64()
		}
	}
	if resp.Diagnostics.HasError() {
		return
	}
	if len(patch) > 0 {
		if _, err := r.c.UpdateEndpoint(ctx, id, patch); err != nil {
			addAPIError(&resp.Diagnostics, "Updating the endpoint", err, endpointErr)
			return
		}
	}
	detail, err := r.c.GetEndpoint(ctx, id)
	if err != nil {
		addAPIError(&resp.Diagnostics, "Reading the endpoint", err, endpointErr)
		return
	}
	if !config.State.IsNull() && !config.State.IsUnknown() && config.State.ValueString() != detail.Endpoint.Status {
		if err := r.setState(ctx, id, detail.Endpoint.Status, config.State.ValueString()); err != nil {
			addAPIError(&resp.Diagnostics, "Setting the endpoint state to "+config.State.ValueString(), err, endpointErr)
			return
		}
		if detail, err = r.c.GetEndpoint(ctx, id); err != nil {
			addAPIError(&resp.Diagnostics, "Reading the endpoint", err, endpointErr)
			return
		}
	}
	next := plan
	fillEndpoint(&next, detail)
	// Keep the planned values the plan already knew (configured inputs, kept-from-state computed values).
	if !plan.State.IsUnknown() {
		next.State = plan.State
	}
	next.Env = plan.Env
	next.MaxHourlySpendUsd = plan.MaxHourlySpendUsd
	next.ModelCache = plan.ModelCache
	next.Constraints = plan.Constraints
	resp.Diagnostics.Append(resp.State.Set(ctx, &next)...)
}

func (r *endpointResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	if r.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var state endpointModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	timeout, d := state.Timeouts.Delete(ctx, endpointDeleteTimeout)
	resp.Diagnostics.Append(d...)
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	id := state.ID.ValueString()
	if err := r.c.DeleteEndpoint(ctx, id); err != nil {
		if client.IsGone(err) {
			return
		}
		addAPIError(&resp.Diagnostics, "Deleting the endpoint", err, endpointErr)
		return
	}
	err := poll(ctx, func() (bool, string, error) {
		_, err := r.c.GetEndpoint(ctx, id)
		if client.IsGone(err) {
			return true, "", nil
		}
		return false, "deleting", err
	})
	if err != nil {
		addAPIError(&resp.Diagnostics, "Waiting for the endpoint to be deleted", err, endpointErr)
	}
}

func (r *endpointResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
}
