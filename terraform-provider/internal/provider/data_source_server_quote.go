package provider

import (
	"context"

	"github.com/hashicorp/terraform-plugin-framework-validators/int64validator"
	"github.com/hashicorp/terraform-plugin-framework-validators/listvalidator"
	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/datasource/schema"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/apidly/terraform-provider-apidly/internal/client"
)

// ---- apidly_server_quote ----
//
// POST /servers?dryRun=1: the same body as a server request, every check the API runs on it, and the hourly price it
// would lock, with nothing created, charged or recorded. A data source, not a resource attribute, because it is read on
// every plan (prices move) and has its own rate limit (30 a minute per key), so a configuration opts in to it.

// NewServerQuoteDataSource is the apidly_server_quote factory.
func NewServerQuoteDataSource() datasource.DataSource { return &serverQuoteDataSource{} }

type serverQuoteDataSource struct{ c *client.Client }

// quoteLabel is sent when the configuration gives no label: the API's request schema needs one, and a dry run
// records nothing, so it is never seen.
const quoteLabel = "terraform-quote"

type serverQuoteModel struct {
	PlanID                types.String `tfsdk:"plan_id"`
	TemplateID            types.String `tfsdk:"template_id"`
	DiskGb                types.Int64  `tfsdk:"disk_gb"`
	Label                 types.String `tfsdk:"label"`
	Pricing               types.String `tfsdk:"pricing"`
	FallbackPlanIDs       types.List   `tfsdk:"fallback_plan_ids"`
	SSHKeyIDs             types.Set    `tfsdk:"ssh_key_ids"`
	VolumeID              types.String `tfsdk:"volume_id"`
	Constraints           types.Object `tfsdk:"constraints"`
	QuotedPlanID          types.String `tfsdk:"quoted_plan_id"`
	QuotedTemplateID      types.String `tfsdk:"quoted_template_id"`
	QuotedPricing         types.String `tfsdk:"quoted_pricing"`
	HourlyPriceMicros     types.String `tfsdk:"hourly_price_micros"`
	HourlyPriceUsd        types.String `tfsdk:"hourly_price_usd"`
	StorageHourlyMicros   types.String `tfsdk:"storage_hourly_micros"`
	StorageHourlyUsd      types.String `tfsdk:"storage_hourly_usd"`
	TotalHourlyMicros     types.String `tfsdk:"total_hourly_micros"`
	TotalHourlyUsd        types.String `tfsdk:"total_hourly_usd"`
	ConsentHourlyMicros   types.String `tfsdk:"consent_hourly_micros"`
	ConsentHourlyUsd      types.String `tfsdk:"consent_hourly_usd"`
	BalanceMicros         types.String `tfsdk:"balance_micros"`
	BalanceUsd            types.String `tfsdk:"balance_usd"`
	RequiredBalanceMicros types.String `tfsdk:"required_balance_micros"`
	RequiredBalanceUsd    types.String `tfsdk:"required_balance_usd"`
	Blockers              types.List   `tfsdk:"blockers"`
	Launchable            types.Bool   `tfsdk:"launchable"`
}

var blockerAttrTypes = map[string]attr.Type{"code": types.StringType, "message": types.StringType}

// dataConstraintsAttributes is the server's constraints input in data source schema types (same names and limits).
func dataConstraintsAttributes() map[string]schema.Attribute {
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

func (d *serverQuoteDataSource) Metadata(_ context.Context, req datasource.MetadataRequest, resp *datasource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_server_quote"
}

func (d *serverQuoteDataSource) Schema(_ context.Context, _ datasource.SchemaRequest, resp *datasource.SchemaResponse) {
	computed := func(desc string) schema.StringAttribute {
		return schema.StringAttribute{Computed: true, Description: desc}
	}
	resp.Schema = schema.Schema{
		Description: "The hourly price a server request would lock today, and anything that would refuse it, from the API's dry run " +
			"(POST /servers?dryRun=1). Nothing is created, charged or recorded. Read on every plan; the dry run has its own limit of 30 a minute per key. " +
			"Give it the same plan_id, template_id, disk_gb, pricing and fallback_plan_ids as the apidly_server it prices.",
		Attributes: map[string]schema.Attribute{
			"plan_id": schema.StringAttribute{Required: true, Validators: []validator.String{stringvalidator.LengthBetween(1, 64)}},
			"template_id": schema.StringAttribute{Required: true, Validators: []validator.String{stringvalidator.LengthBetween(1, 64)},
				Description: "Template id (use data.apidly_template.x.id to go from a slug to an id)."},
			"disk_gb": schema.Int64Attribute{Required: true, Validators: []validator.Int64{int64validator.Between(1, 2000)}},
			"label": schema.StringAttribute{Optional: true, Validators: []validator.String{stringvalidator.LengthBetween(1, 60)},
				Description: "Label checked as a real request would be (default \"" + quoteLabel + "\"). Nothing is recorded."},
			"pricing": schema.StringAttribute{Optional: true, Validators: []validator.String{stringvalidator.OneOf("on_demand", "interruptible")},
				Description: "on_demand (default) or interruptible."},
			"fallback_plan_ids": schema.ListAttribute{Optional: true, ElementType: types.StringType, Validators: []validator.List{listvalidator.SizeAtMost(2)},
				Description: "Up to 2 plans tried in order when plan_id is out of stock; their highest total is consent_hourly_*."},
			"ssh_key_ids": schema.SetAttribute{Optional: true, ElementType: types.StringType,
				Description: "As on apidly_server: left out, the organization's default keys (a template that needs a key is refused without one)."},
			"volume_id": schema.StringAttribute{Optional: true, Validators: []validator.String{stringvalidator.LengthBetween(1, 64)},
				Description: "A volume to mount; checked as a real request would be (it must be free)."},
			"constraints": schema.SingleNestedAttribute{Optional: true, Attributes: dataConstraintsAttributes(),
				Description: "Hardware needs, as on apidly_server."},
			"quoted_plan_id":        computed("The plan the request would use (the id, also when plan_id is a slug)."),
			"quoted_template_id":    computed("The template the request would use."),
			"quoted_pricing":        computed("on_demand or interruptible."),
			"hourly_price_micros":   computed("Compute per running hour, integer micros as a string (the region or hosting variant's price, or the interruptible price, when one applies)."),
			"hourly_price_usd":      computed(""),
			"storage_hourly_micros": computed("Disk per hour, charged while the server exists (running or stopped), micros."),
			"storage_hourly_usd":    computed(""),
			"total_hourly_micros":   computed("Compute plus disk per running hour, micros. Compare it with a budget in a check block or a precondition."),
			"total_hourly_usd":      computed(""),
			"consent_hourly_micros": computed("Highest hourly total over the plan and its fallback plans; null without fallback_plan_ids."),
			"consent_hourly_usd":    computed(""),
			"balance_micros":        computed("Prepaid balance now. Null when the API key may not view billing (billing.view)."),
			"balance_usd":           computed(""),
			"required_balance_micros": computed("Balance a launch needs: what is running per hour plus this server, at least $1. " +
				"Null without billing.view."),
			"required_balance_usd": computed(""),
			"blockers": schema.ListNestedAttribute{Computed: true, Description: "Why a real request would be refused today " +
				"(insufficient_balance, budget_reached, key_limit_reached), each with a plain sentence saying what to do. Empty when nothing blocks it.",
				NestedObject: schema.NestedAttributeObject{Attributes: map[string]schema.Attribute{
					"code": schema.StringAttribute{Computed: true}, "message": schema.StringAttribute{Computed: true},
				}}},
			"launchable": schema.BoolAttribute{Computed: true, Description: "True when blockers is empty."},
		},
	}
}

func (d *serverQuoteDataSource) Configure(_ context.Context, req datasource.ConfigureRequest, resp *datasource.ConfigureResponse) {
	d.c = clientFrom(req.ProviderData, &resp.Diagnostics)
}

func (d *serverQuoteDataSource) Read(ctx context.Context, req datasource.ReadRequest, resp *datasource.ReadResponse) {
	if d.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var m serverQuoteModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &m)...)
	if resp.Diagnostics.HasError() {
		return
	}
	body := client.CreateServerRequest{
		PlanID: m.PlanID.ValueString(), TemplateID: m.TemplateID.ValueString(), DiskGb: m.DiskGb.ValueInt64(), Label: quoteLabel,
		Pricing: m.Pricing.ValueString(), VolumeID: m.VolumeID.ValueString(),
		FallbackPlanIDs: listStrings(ctx, m.FallbackPlanIDs, &resp.Diagnostics),
		Constraints:     constraintsFromObject(ctx, m.Constraints, &resp.Diagnostics),
	}
	if !m.Label.IsNull() {
		body.Label = m.Label.ValueString()
	}
	if !m.SSHKeyIDs.IsNull() {
		ids := setStrings(ctx, m.SSHKeyIDs, &resp.Diagnostics)
		if ids == nil {
			ids = []string{}
		}
		body.SSHKeyIDs = &ids
	}
	if resp.Diagnostics.HasError() {
		return
	}
	q, err := d.c.QuoteServer(ctx, body)
	if err != nil {
		addAPIError(&resp.Diagnostics, "Pricing the server request (dry run, nothing created)", err, errOpts{Scope: "servers"})
		return
	}
	m.QuotedPlanID = types.StringValue(q.PlanID)
	m.QuotedTemplateID = types.StringValue(q.TemplateID)
	m.QuotedPricing = types.StringValue(q.Pricing)
	m.HourlyPriceMicros = types.StringValue(q.HourlyPriceMicros)
	m.HourlyPriceUsd = usdOf(q.HourlyPriceUsd, q.HourlyPriceMicros)
	m.StorageHourlyMicros = types.StringValue(q.StorageHourlyMicros)
	m.StorageHourlyUsd = usdOf(q.StorageHourlyUsd, q.StorageHourlyMicros)
	m.TotalHourlyMicros = types.StringValue(q.TotalHourlyMicros)
	m.TotalHourlyUsd = usdOf(q.TotalHourlyUsd, q.TotalHourlyMicros)
	m.ConsentHourlyMicros = strOrNull(q.ConsentHourlyMicros)
	m.ConsentHourlyUsd = usdOfPtr(q.ConsentHourlyUsd, q.ConsentHourlyMicros)
	m.BalanceMicros = strOrNull(q.BalanceMicros)
	m.BalanceUsd = usdOfPtr(q.BalanceUsd, q.BalanceMicros)
	m.RequiredBalanceMicros = strOrNull(q.RequiredBalanceMicros)
	m.RequiredBalanceUsd = usdOfPtr(q.RequiredBalanceUsd, q.RequiredBalanceMicros)
	blockers := make([]attr.Value, 0, len(q.Blockers))
	for _, b := range q.Blockers {
		blockers = append(blockers, types.ObjectValueMust(blockerAttrTypes, map[string]attr.Value{
			"code": types.StringValue(b.Code), "message": types.StringValue(b.Message),
		}))
	}
	m.Blockers = types.ListValueMust(types.ObjectType{AttrTypes: blockerAttrTypes}, blockers)
	m.Launchable = types.BoolValue(len(q.Blockers) == 0)
	resp.Diagnostics.Append(resp.State.Set(ctx, &m)...)
}

// usdOf is the API's dollar twin of a micros amount, or one computed from the micros when the answer had none.
func usdOf(usd, micros string) types.String {
	if usd != "" {
		return types.StringValue(usd)
	}
	n, err := client.ParseMicros(micros)
	if err != nil {
		return types.StringNull()
	}
	return types.StringValue(client.MicrosToUSD(n))
}

func usdOfPtr(usd, micros *string) types.String {
	if micros == nil {
		return types.StringNull()
	}
	if usd != nil {
		return usdOf(*usd, *micros)
	}
	return usdOf("", *micros)
}
