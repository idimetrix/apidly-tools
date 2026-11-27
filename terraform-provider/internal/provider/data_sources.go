package provider

import (
	"context"
	"net/url"
	"strconv"

	"github.com/hashicorp/terraform-plugin-framework-jsontypes/jsontypes"
	"github.com/hashicorp/terraform-plugin-framework-validators/int64validator"
	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/datasource/schema"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/apidly/terraform-provider-apidly/internal/client"
)

var readErr = errOpts{Scope: "read"}

// ---- apidly_plans ----

// NewPlansDataSource is the apidly_plans factory.
func NewPlansDataSource() datasource.DataSource { return &plansDataSource{} }

type plansDataSource struct{ c *client.Client }

type plansModel struct {
	GPU          types.String  `tfsdk:"gpu"`
	MinVRAMGb    types.Float64 `tfsdk:"min_vram_gb"`
	MinRAMGb     types.Float64 `tfsdk:"min_ram_gb"`
	MinVCPUs     types.Float64 `tfsdk:"min_vcpus"`
	Region       types.String  `tfsdk:"region"`
	Hosting      types.String  `tfsdk:"hosting"`
	MaxPriceUsd  types.String  `tfsdk:"max_price_usd"`
	MinPerfIndex types.Float64 `tfsdk:"min_perf_index"`
	MinPerfScore types.Float64 `tfsdk:"min_perf_score"`
	Availability types.String  `tfsdk:"availability"`
	Sort         types.String  `tfsdk:"sort"`
	Limit        types.Int64   `tfsdk:"limit"`
	Plans        types.List    `tfsdk:"plans"`
}

var planAttrTypes = map[string]attr.Type{
	"id": types.StringType, "slug": types.StringType, "name": types.StringType, "gpu_model": types.StringType,
	"gpu_count": types.Int64Type, "vram_gb": types.Int64Type, "vcpus": types.Int64Type, "ram_gb": types.Int64Type,
	"disk_gb": types.Int64Type, "hourly_price_micros": types.StringType, "hourly_price_usd": types.StringType,
	"storage_hourly_micros_per_gb": types.StringType, "storage_hourly_usd_per_gb": types.StringType,
	"interruptible_hourly_price_micros": types.StringType, "interruptible_hourly_price_usd": types.StringType,
	"tier": types.StringType, "availability": types.StringType, "perf": types.Float64Type,
	"performance_index": types.Float64Type,
}

func (d *plansDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_plans"
}

func (d *plansDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	planAttrs := map[string]schema.Attribute{}
	for name, t := range planAttrTypes {
		switch t {
		case types.Int64Type:
			planAttrs[name] = schema.Int64Attribute{Computed: true}
		case types.Float64Type:
			planAttrs[name] = schema.Float64Attribute{Computed: true}
			if name == "perf" {
				planAttrs[name] = schema.Float64Attribute{Computed: true, Description: "Deprecated: same value as performance_index."}
			}
		default:
			planAttrs[name] = schema.StringAttribute{Computed: true}
		}
	}
	resp.Schema = schema.Schema{
		Description: "GPU plans, filtered and sorted by the API. Prices and stock move: this is read on every plan, so pin a chosen id " +
			"with lifecycle { ignore_changes = [plan_id] } on the server if a new cheapest plan should not replace it.",
		Attributes: map[string]schema.Attribute{
			"gpu":           schema.StringAttribute{Optional: true, Validators: []validator.String{stringvalidator.LengthBetween(1, 60)}},
			"min_vram_gb":   schema.Float64Attribute{Optional: true, Description: "Memory of each GPU, GB."},
			"min_ram_gb":    schema.Float64Attribute{Optional: true},
			"min_vcpus":     schema.Float64Attribute{Optional: true},
			"region":        schema.StringAttribute{Optional: true, Validators: []validator.String{stringvalidator.OneOf("na", "eu", "ap", "other")}},
			"hosting":       schema.StringAttribute{Optional: true, Validators: []validator.String{stringvalidator.OneOf("datacenter", "independent", "any")}},
			"max_price_usd": schema.StringAttribute{Optional: true, Validators: []validator.String{usdValidator}},
			"min_perf_index": schema.Float64Attribute{Optional: true,
				Description: "Least Apidly performance index (one GPU of the reference model = 100)."},
			"min_perf_score": schema.Float64Attribute{Optional: true,
				DeprecationMessage: "Use min_perf_index (same scale). Read until 2027-05-31."},
			"availability": schema.StringAttribute{Optional: true, Validators: []validator.String{stringvalidator.OneOf("available", "limited", "unavailable")}},
			"sort": schema.StringAttribute{Optional: true,
				Validators: []validator.String{stringvalidator.OneOf("recommended", "price", "perf", "perf_per_dollar", "vram")}},
			"limit": schema.Int64Attribute{Optional: true, Description: "Stop after this many plans (default: all pages).",
				Validators: []validator.Int64{int64validator.AtLeast(1)}},
			"plans": schema.ListNestedAttribute{Computed: true, NestedObject: schema.NestedAttributeObject{Attributes: planAttrs}},
		},
	}
}

func (d *plansDataSource) Configure(_ context.Context, req datasource.ConfigureRequest, resp *datasource.ConfigureResponse) {
	d.c = clientFrom(req.ProviderData, &resp.Diagnostics)
}

func floatQuery(q url.Values, k string, v types.Float64) {
	if !v.IsNull() && !v.IsUnknown() {
		q.Set(k, strconv.FormatFloat(v.ValueFloat64(), 'f', -1, 64))
	}
}

func strQuery(q url.Values, k string, v types.String) {
	if !v.IsNull() && !v.IsUnknown() && v.ValueString() != "" {
		q.Set(k, v.ValueString())
	}
}

func planObject(p client.Plan) attr.Value {
	perf := types.Float64Null()
	if p.PerformanceIndex != nil {
		perf = types.Float64Value(*p.PerformanceIndex)
	} else if p.Perf != nil {
		perf = types.Float64Value(*p.Perf)
	}
	return types.ObjectValueMust(planAttrTypes, map[string]attr.Value{
		"id": types.StringValue(p.ID), "slug": strOrNullEmpty(p.Slug), "name": types.StringValue(p.Name),
		"gpu_model": types.StringValue(p.GPUModel), "gpu_count": types.Int64Value(p.GPUCount), "vram_gb": types.Int64Value(p.VRAMGb),
		"vcpus": types.Int64Value(p.VCPUs), "ram_gb": types.Int64Value(p.RAMGb), "disk_gb": types.Int64Value(p.DiskGb),
		"hourly_price_micros": types.StringValue(p.HourlyPriceMicros), "hourly_price_usd": strOrNullEmpty(p.HourlyPriceUsd),
		"storage_hourly_micros_per_gb": strOrNullEmpty(p.StorageHourlyMicrosPerGb), "storage_hourly_usd_per_gb": strOrNullEmpty(p.StorageHourlyUsdPerGb),
		"interruptible_hourly_price_micros": strOrNull(p.InterruptibleHourlyPriceMicros),
		"interruptible_hourly_price_usd":    strOrNull(p.InterruptibleHourlyPriceUsd),
		"tier":                              strOrNullEmpty(p.Tier), "availability": types.StringValue(p.Availability), "perf": perf,
		"performance_index": perf,
	})
}

func (d *plansDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	if d.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var m plansModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &m)...)
	if resp.Diagnostics.HasError() {
		return
	}
	q := url.Values{}
	strQuery(q, "gpu", m.GPU)
	floatQuery(q, "minVramGb", m.MinVRAMGb)
	floatQuery(q, "minRamGb", m.MinRAMGb)
	floatQuery(q, "minVcpus", m.MinVCPUs)
	strQuery(q, "region", m.Region)
	strQuery(q, "hosting", m.Hosting)
	strQuery(q, "maxPriceUsd", m.MaxPriceUsd)
	if m.MinPerfIndex.IsNull() || m.MinPerfIndex.IsUnknown() {
		floatQuery(q, "minPerfIndex", m.MinPerfScore)
	} else {
		floatQuery(q, "minPerfIndex", m.MinPerfIndex)
	}
	strQuery(q, "availability", m.Availability)
	strQuery(q, "sort", m.Sort)
	limit := 0
	if !m.Limit.IsNull() {
		limit = int(m.Limit.ValueInt64())
	}
	plans, err := d.c.ListPlans(ctx, q, limit)
	if err != nil {
		addAPIError(&resp.Diagnostics, "Listing plans", err, readErr)
		return
	}
	vals := make([]attr.Value, 0, len(plans))
	for _, p := range plans {
		vals = append(vals, planObject(p))
	}
	m.Plans = types.ListValueMust(types.ObjectType{AttrTypes: planAttrTypes}, vals)
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}

// ---- apidly_templates and apidly_template ----

var templateAttrTypes = map[string]attr.Type{
	"id": types.StringType, "slug": types.StringType, "name": types.StringType, "category": types.StringType,
	"image": types.StringType, "launch_mode": types.StringType, "default_disk_gb": types.Int64Type,
	"min_vram_gb": types.Int64Type, "recommended_vram_gb": types.Int64Type, "custom": types.BoolType,
}

var portAttrTypes = map[string]attr.Type{"port": types.Int64Type, "protocol": types.StringType, "label": types.StringType}

func templateValues(t client.Template) map[string]attr.Value {
	rec := types.Int64Null()
	if t.RecommendedVRAMGb != nil {
		rec = types.Int64Value(*t.RecommendedVRAMGb)
	}
	return map[string]attr.Value{
		"id": types.StringValue(t.ID), "slug": strOrNullEmpty(t.Slug), "name": types.StringValue(t.Name),
		"category": strOrNullEmpty(t.Category), "image": types.StringValue(t.Image), "launch_mode": types.StringValue(t.LaunchMode),
		"default_disk_gb": types.Int64Value(t.DefaultDiskGb), "min_vram_gb": types.Int64Value(t.MinVRAMGb),
		"recommended_vram_gb": rec, "custom": types.BoolValue(t.Custom),
	}
}

func templateSchemaAttrs(idRequired bool) map[string]schema.Attribute {
	out := map[string]schema.Attribute{}
	for name, t := range templateAttrTypes {
		switch t {
		case types.Int64Type:
			out[name] = schema.Int64Attribute{Computed: true}
		case types.BoolType:
			out[name] = schema.BoolAttribute{Computed: true}
		default:
			out[name] = schema.StringAttribute{Computed: true}
		}
	}
	if idRequired {
		out["id"] = schema.StringAttribute{Required: true, Description: "Template id or catalogue slug (for example pytorch). Read back as the id."}
	}
	return out
}

// NewTemplatesDataSource is the apidly_templates factory.
func NewTemplatesDataSource() datasource.DataSource { return &templatesDataSource{} }

type templatesDataSource struct{ c *client.Client }

type templatesModel struct {
	Q         types.String `tfsdk:"q"`
	Category  types.String `tfsdk:"category"`
	Source    types.String `tfsdk:"source"`
	VRAMGb    types.Int64  `tfsdk:"vram_gb"`
	Templates types.List   `tfsdk:"templates"`
}

// templateCategories are the API's template categories.
var templateCategories = []string{"base", "llm", "image", "notebook", "training", "custom"}

func (d *templatesDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_templates"
}

func (d *templatesDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Public templates and the organization's own, optionally filtered by the API's search (every filter set must match).",
		Attributes: map[string]schema.Attribute{
			"q": schema.StringAttribute{Optional: true, Validators: []validator.String{stringvalidator.LengthBetween(1, 60)},
				Description: "Text found in the name, slug, summary, image or category (case-insensitive, 1 to 60 characters)."},
			"category": schema.StringAttribute{Optional: true, Validators: []validator.String{stringvalidator.OneOf(templateCategories...)},
				Description: "Only this category: base, llm, image, notebook, training or custom."},
			"source": schema.StringAttribute{Optional: true, Validators: []validator.String{stringvalidator.OneOf("builtin", "own")},
				Description: "builtin: the public catalogue only; own: the organization's own templates only."},
			"vram_gb": schema.Int64Attribute{Optional: true, Validators: []validator.Int64{int64validator.Between(1, 2048)},
				Description: "Only templates that run on a GPU with this much memory, GB (their min_vram_gb is at most this)."},
			"templates": schema.ListNestedAttribute{Computed: true, NestedObject: schema.NestedAttributeObject{Attributes: templateSchemaAttrs(false)}},
		},
	}
}

func (d *templatesDataSource) Configure(_ context.Context, req datasource.ConfigureRequest, resp *datasource.ConfigureResponse) {
	d.c = clientFrom(req.ProviderData, &resp.Diagnostics)
}

func (d *templatesDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	if d.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var m templatesModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &m)...)
	if resp.Diagnostics.HasError() {
		return
	}
	q := url.Values{}
	strQuery(q, "q", m.Q)
	strQuery(q, "category", m.Category)
	strQuery(q, "source", m.Source)
	if !m.VRAMGb.IsNull() && !m.VRAMGb.IsUnknown() {
		q.Set("vramGb", strconv.FormatInt(m.VRAMGb.ValueInt64(), 10))
	}
	list, err := d.c.ListTemplates(ctx, q)
	if err != nil {
		addAPIError(&resp.Diagnostics, "Listing templates", err, readErr)
		return
	}
	vals := make([]attr.Value, 0, len(list))
	for _, t := range list {
		vals = append(vals, types.ObjectValueMust(templateAttrTypes, templateValues(t)))
	}
	m.Templates = types.ListValueMust(types.ObjectType{AttrTypes: templateAttrTypes}, vals)
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}

// NewTemplateDataSource is the apidly_template factory.
func NewTemplateDataSource() datasource.DataSource { return &templateDataSource{} }

type templateDataSource struct{ c *client.Client }

type templateModel struct {
	ID                types.String         `tfsdk:"id"`
	Slug              types.String         `tfsdk:"slug"`
	Name              types.String         `tfsdk:"name"`
	Category          types.String         `tfsdk:"category"`
	Image             types.String         `tfsdk:"image"`
	LaunchMode        types.String         `tfsdk:"launch_mode"`
	DefaultDiskGb     types.Int64          `tfsdk:"default_disk_gb"`
	MinVRAMGb         types.Int64          `tfsdk:"min_vram_gb"`
	RecommendedVRAMGb types.Int64          `tfsdk:"recommended_vram_gb"`
	Custom            types.Bool           `tfsdk:"custom"`
	Ports             types.List           `tfsdk:"ports"`
	AppPort           types.Int64          `tfsdk:"app_port"`
	EnvKeys           types.List           `tfsdk:"env_keys"`
	Constraints       jsontypes.Normalized `tfsdk:"constraints"`
}

func (d *templateDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_template"
}

func (d *templateDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	attrs := templateSchemaAttrs(true)
	attrs["ports"] = schema.ListNestedAttribute{Computed: true, NestedObject: schema.NestedAttributeObject{Attributes: map[string]schema.Attribute{
		"port": schema.Int64Attribute{Computed: true}, "protocol": schema.StringAttribute{Computed: true}, "label": schema.StringAttribute{Computed: true},
	}}}
	attrs["app_port"] = schema.Int64Attribute{Computed: true}
	attrs["env_keys"] = schema.ListAttribute{Computed: true, ElementType: types.StringType, Description: "Names of the template's variables."}
	attrs["constraints"] = schema.StringAttribute{Computed: true, CustomType: jsontypes.NormalizedType{},
		Description: "The template's stored hardware needs as JSON ({} = none). Read with jsondecode()."}
	resp.Schema = schema.Schema{Description: "One template, by id or catalogue slug.", Attributes: attrs}
}

func (d *templateDataSource) Configure(_ context.Context, req datasource.ConfigureRequest, resp *datasource.ConfigureResponse) {
	d.c = clientFrom(req.ProviderData, &resp.Diagnostics)
}

func (d *templateDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	if d.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var m templateModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &m)...)
	if resp.Diagnostics.HasError() {
		return
	}
	t, err := d.c.GetTemplate(ctx, m.ID.ValueString())
	if err != nil {
		addAPIError(&resp.Diagnostics, "Reading template "+m.ID.ValueString(), err, readErr)
		return
	}
	v := templateValues(*t)
	m.ID = v["id"].(types.String)
	m.Slug = v["slug"].(types.String)
	m.Name = v["name"].(types.String)
	m.Category = v["category"].(types.String)
	m.Image = v["image"].(types.String)
	m.LaunchMode = v["launch_mode"].(types.String)
	m.DefaultDiskGb = v["default_disk_gb"].(types.Int64)
	m.MinVRAMGb = v["min_vram_gb"].(types.Int64)
	m.RecommendedVRAMGb = v["recommended_vram_gb"].(types.Int64)
	m.Custom = v["custom"].(types.Bool)
	ports := make([]attr.Value, 0, len(t.Ports))
	for _, p := range t.Ports {
		ports = append(ports, types.ObjectValueMust(portAttrTypes, map[string]attr.Value{
			"port": types.Int64Value(p.Port), "protocol": types.StringValue(p.Protocol), "label": strOrNullEmpty(p.Label),
		}))
	}
	m.Ports = types.ListValueMust(types.ObjectType{AttrTypes: portAttrTypes}, ports)
	if t.AppPort != nil {
		m.AppPort = types.Int64Value(*t.AppPort)
	} else {
		m.AppPort = types.Int64Null()
	}
	keys := make([]string, 0, len(t.Env))
	for k := range t.Env {
		keys = append(keys, k)
	}
	sortStrings(keys)
	m.EnvKeys = stringList(keys)
	if raw := client.RawJSON(t.Constraints); raw != "" {
		m.Constraints = jsontypes.NewNormalizedValue(raw)
	} else {
		m.Constraints = jsontypes.NewNormalizedValue("{}")
	}
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}
