package provider

import (
	"context"
	"fmt"
	"time"

	"github.com/hashicorp/terraform-plugin-framework-timeouts/resource/timeouts"
	"github.com/hashicorp/terraform-plugin-framework-validators/int64validator"
	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/booldefault"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/int64planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/apidly/terraform-provider-apidly/internal/client"
)

var (
	_ resource.Resource                = (*volumeResource)(nil)
	_ resource.ResourceWithImportState = (*volumeResource)(nil)
)

// NewVolumeResource is the apidly_volume factory.
func NewVolumeResource() resource.Resource { return &volumeResource{} }

type volumeResource struct{ c *client.Client }

var volumeErr = errOpts{Scope: "full", Resource: "apidly_volume"}

const (
	volumeCreateTimeout = 10 * time.Minute
	volumeDeleteTimeout = 10 * time.Minute
)

type volumeModel struct {
	ID                  types.String   `tfsdk:"id"`
	Name                types.String   `tfsdk:"name"`
	SizeGb              types.Int64    `tfsdk:"size_gb"`
	PlanID              types.String   `tfsdk:"plan_id"`
	MaxHourlyUsd        types.String   `tfsdk:"max_hourly_usd"`
	DeletionProtection  types.Bool     `tfsdk:"deletion_protection"`
	Status              types.String   `tfsdk:"status"`
	ServerID            types.String   `tfsdk:"server_id"`
	Region              types.String   `tfsdk:"region"`
	RegionCode          types.String   `tfsdk:"region_code"`
	HourlyPriceMicros   types.String   `tfsdk:"hourly_price_micros"`
	HourlyPriceUsd      types.String   `tfsdk:"hourly_price_usd"`
	Attachable          types.Bool     `tfsdk:"attachable"`
	ScheduledDeletionAt types.String   `tfsdk:"scheduled_deletion_at"`
	CreatedAt           types.String   `tfsdk:"created_at"`
	Timeouts            timeouts.Value `tfsdk:"timeouts"`
}

func (r *volumeResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_volume"
}

func (r *volumeResource) Schema(ctx context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	useState := []planmodifier.String{stringplanmodifier.UseStateForUnknown()}
	resp.Schema = schema.Schema{
		Description: "A persistent volume. It lives on one machine; a server of the same plan on that machine mounts it with volume_id. " +
			"Deleting a volume deletes its data for good, so deletion_protection is on by default.",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{Computed: true, PlanModifiers: useState},
			"name": schema.StringAttribute{Required: true, Description: "Name, 1 to 60 characters. Changes in place.",
				Validators: []validator.String{stringvalidator.LengthBetween(1, 60)}},
			"size_gb": schema.Int64Attribute{Required: true, Description: "Size in GB (10 to 2000). A volume cannot be resized: a change replaces it (and its data).",
				PlanModifiers: []planmodifier.Int64{int64planmodifier.RequiresReplace()},
				Validators:    []validator.Int64{int64validator.Between(10, 2000)}},
			"plan_id": schema.StringAttribute{Required: true, Description: "GPU plan the volume is for (it is placed on a machine that offers it). A change replaces it.",
				PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplace()},
				Validators:    []validator.String{stringvalidator.LengthBetween(1, 80)}},
			"max_hourly_usd": schema.StringAttribute{Optional: true, Validators: []validator.String{usdValidator},
				Description: "Guard: create fails, with nothing created, when the quoted hourly price is higher."},
			"deletion_protection": schema.BoolAttribute{Optional: true, Computed: true, Default: booldefault.StaticBool(true),
				Description: "While true (the default), destroy fails and nothing is sent. Set false and apply before destroying."},
			"status":                schema.StringAttribute{Computed: true},
			"server_id":             schema.StringAttribute{Computed: true, Description: "Server it is mounted on."},
			"region":                schema.StringAttribute{Computed: true, PlanModifiers: useState},
			"region_code":           schema.StringAttribute{Computed: true, PlanModifiers: useState},
			"hourly_price_micros":   schema.StringAttribute{Computed: true, PlanModifiers: useState},
			"hourly_price_usd":      schema.StringAttribute{Computed: true, PlanModifiers: useState},
			"attachable":            schema.BoolAttribute{Computed: true},
			"scheduled_deletion_at": schema.StringAttribute{Computed: true},
			"created_at":            schema.StringAttribute{Computed: true, PlanModifiers: useState},
			"timeouts":              timeouts.Attributes(ctx, timeouts.Opts{Create: true, Delete: true}),
		},
	}
}

func (r *volumeResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData, &resp.Diagnostics)
}

func fillVolume(m *volumeModel, v *client.Volume) {
	m.ID = types.StringValue(v.ID)
	m.Name = types.StringValue(v.Name)
	m.SizeGb = types.Int64Value(v.SizeGb)
	if v.PlanID != nil {
		m.PlanID = types.StringValue(*v.PlanID)
	} else if m.PlanID.IsUnknown() {
		m.PlanID = types.StringNull()
	}
	m.Status = types.StringValue(v.Status)
	m.ServerID = strOrNull(v.InstanceID)
	m.Region = strOrNull(v.Region)
	m.RegionCode = strOrNull(v.RegionCode)
	m.HourlyPriceMicros = strOrNullEmpty(v.HourlyPriceMicros)
	m.HourlyPriceUsd = strOrNullEmpty(v.HourlyPriceUsd)
	m.Attachable = types.BoolValue(v.Attachable)
	m.ScheduledDeletionAt = strOrNull(v.ScheduledDeletionAt)
	m.CreatedAt = strOrNullEmpty(v.CreatedAt)
	if m.DeletionProtection.IsNull() || m.DeletionProtection.IsUnknown() {
		m.DeletionProtection = types.BoolValue(true)
	}
	if m.Timeouts.IsNull() || m.Timeouts.IsUnknown() {
		m.Timeouts = timeouts.Value{Object: types.ObjectNull(timeoutsAttrTypes(true, false, true))}
	}
}

// quote returns the offer's hourly micros, checking max_hourly_usd.
func (r *volumeResource) quote(ctx context.Context, plan volumeModel, diags *diag.Diagnostics) (string, bool) {
	offer, err := r.c.VolumeOffer(ctx, plan.PlanID.ValueString(), plan.SizeGb.ValueInt64())
	if err != nil {
		addAPIError(diags, "Quoting the volume", err, volumeErr)
		return "", false
	}
	if max, ok := usdToMicrosDiag(plan.MaxHourlyUsd, path.Root("max_hourly_usd"), diags); ok {
		price, err := client.ParseMicros(offer.HourlyMicros)
		if err != nil {
			diags.AddError("Unexpected volume quote", err.Error())
			return "", false
		}
		if price > max {
			diags.AddAttributeError(path.Root("max_hourly_usd"), "The volume costs more than max_hourly_usd",
				fmt.Sprintf("A %d GB volume for plan %s costs $%s/hour, above max_hourly_usd = %s. Nothing was created.",
					plan.SizeGb.ValueInt64(), plan.PlanID.ValueString(), client.MicrosToUSD(price), plan.MaxHourlyUsd.ValueString()))
			return "", false
		}
	}
	if diags.HasError() {
		return "", false
	}
	return offer.HourlyMicros, true
}

func (r *volumeResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	if r.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var plan volumeModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	timeout, d := plan.Timeouts.Create(ctx, volumeCreateTimeout)
	resp.Diagnostics.Append(d...)
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	shown, ok := r.quote(ctx, plan, &resp.Diagnostics)
	if !ok {
		return
	}
	v, err := r.c.CreateVolume(ctx, plan.Name.ValueString(), plan.SizeGb.ValueInt64(), plan.PlanID.ValueString(), shown)
	if client.HasCode(err, "price_changed") {
		// One re-quote, and one retry when still under max_hourly_usd (a new body needs a new idempotency key).
		if shown, ok = r.quote(ctx, plan, &resp.Diagnostics); !ok {
			return
		}
		v, err = r.c.CreateVolume(ctx, plan.Name.ValueString(), plan.SizeGb.ValueInt64(), plan.PlanID.ValueString(), shown)
	}
	if err != nil {
		addAPIError(&resp.Diagnostics, "Creating the volume", err, volumeErr)
		return
	}
	fillVolume(&plan, v)

	err = poll(ctx, func() (bool, string, error) {
		switch v.Status {
		case "creating", "pending", "provisioning":
		default:
			return true, v.Status, nil
		}
		cur, err := r.c.GetVolume(ctx, v.ID)
		if err != nil {
			return false, "", err
		}
		v = cur
		return false, v.Status, nil
	})
	if err != nil {
		resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
		addAPIError(&resp.Diagnostics, "Waiting for the volume", err, volumeErr)
		return
	}
	fillVolume(&plan, v)
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

func (r *volumeResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	if r.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var state volumeModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	v, err := r.c.GetVolume(ctx, state.ID.ValueString())
	if client.IsGone(err) {
		resp.State.RemoveResource(ctx)
		return
	}
	if err != nil {
		addAPIError(&resp.Diagnostics, "Reading the volume", err, volumeErr)
		return
	}
	fillVolume(&state, v)
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (r *volumeResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	if r.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var plan, state volumeModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	next := plan
	if !plan.Name.Equal(state.Name) {
		v, err := r.c.RenameVolume(ctx, state.ID.ValueString(), plan.Name.ValueString())
		if err != nil {
			addAPIError(&resp.Diagnostics, "Renaming the volume", err, volumeErr)
			return
		}
		fillVolume(&next, v)
	} else {
		v, err := r.c.GetVolume(ctx, state.ID.ValueString())
		if err != nil {
			addAPIError(&resp.Diagnostics, "Reading the volume", err, volumeErr)
			return
		}
		fillVolume(&next, v)
	}
	next.DeletionProtection = plan.DeletionProtection
	next.MaxHourlyUsd = plan.MaxHourlyUsd
	resp.Diagnostics.Append(resp.State.Set(ctx, &next)...)
}

func (r *volumeResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	if r.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var state volumeModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if state.DeletionProtection.IsNull() || state.DeletionProtection.ValueBool() {
		resp.Diagnostics.AddError("Volume has deletion_protection on",
			fmt.Sprintf("Volume %s was not deleted: deletion_protection is true, and deleting a volume deletes its data for good. "+
				"Set deletion_protection = false, run apply, then destroy.", state.ID.ValueString()))
		return
	}
	timeout, d := state.Timeouts.Delete(ctx, volumeDeleteTimeout)
	resp.Diagnostics.Append(d...)
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	// The API asks for the current name, read from the live volume just before.
	v, err := r.c.GetVolume(ctx, state.ID.ValueString())
	if client.IsGone(err) {
		return
	}
	if err != nil {
		addAPIError(&resp.Diagnostics, "Reading the volume before deleting it", err, volumeErr)
		return
	}
	// A volume is released a little after the server that mounted it is destroyed (and a waiting request holds it),
	// so 409 volume_attached / volume_reserved is retried within the delete timeout; the server's own destroy, which
	// Terraform runs first when the server references this volume, has already been sent.
	var inUse *client.APIError
	err = poll(ctx, func() (bool, string, error) {
		err := r.c.DeleteVolume(ctx, v.ID, v.Name)
		if err == nil || client.IsGone(err) {
			return true, "", nil
		}
		if e, ok := client.AsAPIError(err); ok && e.Status == 409 && client.HasCode(err, "volume_attached", "volume_reserved", "invalid_state") {
			inUse = e
			return false, e.Code, nil
		}
		return false, "", err
	})
	if err == nil {
		return
	}
	if inUse != nil && isDeadline(err) {
		resp.Diagnostics.AddError("The volume is in use",
			"Destroy or detach the server that mounts it first (reference apidly_volume.<name>.id from the server so Terraform orders this). "+
				"It was still in use at the end of the delete timeout. API: "+inUse.Message+"\n"+apiDetail(inUse))
		return
	}
	addAPIError(&resp.Diagnostics, "Deleting the volume", err, volumeErr)
}

func (r *volumeResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
}
