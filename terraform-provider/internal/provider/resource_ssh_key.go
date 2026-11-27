package provider

import (
	"context"
	"strings"

	"github.com/hashicorp/terraform-plugin-framework-validators/stringvalidator"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/planmodifier"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/stringplanmodifier"
	"github.com/hashicorp/terraform-plugin-framework/schema/validator"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/apidly/terraform-provider-apidly/internal/client"
)

var (
	_ resource.Resource                = (*sshKeyResource)(nil)
	_ resource.ResourceWithImportState = (*sshKeyResource)(nil)
)

// NewSSHKeyResource is the apidly_ssh_key factory.
func NewSSHKeyResource() resource.Resource { return &sshKeyResource{} }

type sshKeyResource struct{ c *client.Client }

type sshKeyModel struct {
	ID          types.String `tfsdk:"id"`
	Name        types.String `tfsdk:"name"`
	PublicKey   types.String `tfsdk:"public_key"`
	Fingerprint types.String `tfsdk:"fingerprint"`
	CreatedAt   types.String `tfsdk:"created_at"`
}

var sshKeyErr = errOpts{Scope: "full", Resource: "apidly_ssh_key"}

func (r *sshKeyResource) Metadata(_ context.Context, req resource.MetadataRequest, resp *resource.MetadataResponse) {
	resp.TypeName = req.ProviderTypeName + "_ssh_key"
}

// samePublicKey compares keys after trimming surrounding whitespace (file() adds a trailing newline).
func samePublicKey(a, b string) bool { return strings.TrimSpace(a) == strings.TrimSpace(b) }

func (r *sshKeyResource) Schema(_ context.Context, _ resource.SchemaRequest, resp *resource.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "An SSH public key of the organization. Servers that already carry a key keep it after the key is deleted.",
		Attributes: map[string]schema.Attribute{
			"id": schema.StringAttribute{Computed: true, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
			"name": schema.StringAttribute{Required: true, Description: "Name, 1 to 60 characters. Changes in place.",
				Validators: []validator.String{stringvalidator.LengthBetween(1, 60)}},
			"public_key": schema.StringAttribute{Required: true,
				Description: "OpenSSH public key. Surrounding whitespace is ignored when comparing. A change replaces the key.",
				Validators:  []validator.String{stringvalidator.LengthBetween(1, 8192)},
				PlanModifiers: []planmodifier.String{stringplanmodifier.RequiresReplaceIf(
					func(_ context.Context, req planmodifier.StringRequest, resp *stringplanmodifier.RequiresReplaceIfFuncResponse) {
						resp.RequiresReplace = !samePublicKey(req.PlanValue.ValueString(), req.StateValue.ValueString())
					}, "Replaced when the key itself changes (whitespace is ignored).", "Replaced when the key itself changes (whitespace is ignored).")},
			},
			"fingerprint": schema.StringAttribute{Computed: true, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
			"created_at":  schema.StringAttribute{Computed: true, PlanModifiers: []planmodifier.String{stringplanmodifier.UseStateForUnknown()}},
		},
	}
}

func (r *sshKeyResource) Configure(_ context.Context, req resource.ConfigureRequest, resp *resource.ConfigureResponse) {
	r.c = clientFrom(req.ProviderData, &resp.Diagnostics)
}

func (r *sshKeyResource) fill(m *sshKeyModel, k *client.SSHKey) {
	m.ID = types.StringValue(k.ID)
	m.Name = types.StringValue(k.Name)
	if m.PublicKey.IsNull() || m.PublicKey.IsUnknown() || !samePublicKey(m.PublicKey.ValueString(), k.PublicKey) {
		m.PublicKey = types.StringValue(k.PublicKey)
	}
	m.Fingerprint = types.StringValue(k.Fingerprint)
	m.CreatedAt = types.StringValue(k.CreatedAt)
}

func (r *sshKeyResource) Create(ctx context.Context, req resource.CreateRequest, resp *resource.CreateResponse) {
	if r.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var plan sshKeyModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	if resp.Diagnostics.HasError() {
		return
	}
	k, err := r.c.CreateSSHKey(ctx, plan.Name.ValueString(), plan.PublicKey.ValueString())
	if err != nil {
		addAPIError(&resp.Diagnostics, "Adding the SSH key", err, sshKeyErr)
		return
	}
	r.fill(&plan, k)
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

func (r *sshKeyResource) Read(ctx context.Context, req resource.ReadRequest, resp *resource.ReadResponse) {
	if r.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var state sshKeyModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	k, err := r.c.GetSSHKey(ctx, state.ID.ValueString())
	if client.IsGone(err) {
		resp.State.RemoveResource(ctx)
		return
	}
	if err != nil {
		addAPIError(&resp.Diagnostics, "Reading the SSH key", err, sshKeyErr)
		return
	}
	r.fill(&state, k)
	resp.Diagnostics.Append(resp.State.Set(ctx, &state)...)
}

func (r *sshKeyResource) Update(ctx context.Context, req resource.UpdateRequest, resp *resource.UpdateResponse) {
	if r.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var plan, state sshKeyModel
	resp.Diagnostics.Append(req.Plan.Get(ctx, &plan)...)
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	plan.ID = state.ID
	plan.Fingerprint = state.Fingerprint
	plan.CreatedAt = state.CreatedAt
	if !plan.Name.Equal(state.Name) {
		k, err := r.c.RenameSSHKey(ctx, state.ID.ValueString(), plan.Name.ValueString())
		if err != nil {
			addAPIError(&resp.Diagnostics, "Renaming the SSH key", err, sshKeyErr)
			return
		}
		r.fill(&plan, k)
	}
	// A whitespace-only change of public_key lands here: nothing to send, the configured text is kept.
	resp.Diagnostics.Append(resp.State.Set(ctx, &plan)...)
}

func (r *sshKeyResource) Delete(ctx context.Context, req resource.DeleteRequest, resp *resource.DeleteResponse) {
	if r.c == nil {
		notConfigured(&resp.Diagnostics)
		return
	}
	var state sshKeyModel
	resp.Diagnostics.Append(req.State.Get(ctx, &state)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if err := r.c.DeleteSSHKey(ctx, state.ID.ValueString()); err != nil && !client.IsGone(err) {
		addAPIError(&resp.Diagnostics, "Deleting the SSH key", err, sshKeyErr)
	}
}

func (r *sshKeyResource) ImportState(ctx context.Context, req resource.ImportStateRequest, resp *resource.ImportStateResponse) {
	resource.ImportStatePassthroughID(ctx, path.Root("id"), req, resp)
}
