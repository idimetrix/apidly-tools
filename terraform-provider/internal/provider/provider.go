// Package provider implements the apidly Terraform provider with terraform-plugin-framework.
package provider

import (
	"context"
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/provider"
	"github.com/hashicorp/terraform-plugin-framework/provider/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/apidly/terraform-provider-apidly/internal/client"
)

// Version is the provider's release version. scripts/release/pack.mjs reads it (`Version = "x.y.z"`) to name the
// release archives, so bump it here and nowhere else.
const Version = "0.1.0"

// UserAgent is the User-Agent of every API request. It names this provider and the Terraform core only.
func UserAgent(version, terraformVersion string) string {
	if terraformVersion == "" {
		terraformVersion = "unknown"
	}
	return client.UserAgentPrefix + version + " (terraform/" + terraformVersion + ")"
}

// Environment variables shared with the CLI, the SDKs and the MCP server.
const (
	EnvAPIKey = "APIDLY_API_KEY"
	EnvAPIURL = "APIDLY_API_URL"
)

var _ provider.Provider = (*apidlyProvider)(nil)

type apidlyProvider struct {
	version string
}

// New returns a provider factory for providerserver.
func New(version string) func() provider.Provider {
	return func() provider.Provider { return &apidlyProvider{version: version} }
}

type providerModel struct {
	APIKey         types.String `tfsdk:"api_key"`
	APIURL         types.String `tfsdk:"api_url"`
	RequestTimeout types.String `tfsdk:"request_timeout"`
}

func (p *apidlyProvider) Metadata(_ context.Context, _ provider.MetadataRequest, resp *provider.MetadataResponse) {
	resp.TypeName = "apidly"
	resp.Version = p.version
}

func (p *apidlyProvider) Schema(_ context.Context, _ provider.SchemaRequest, resp *provider.SchemaResponse) {
	resp.Schema = schema.Schema{
		Description: "Manage Apidly Cloud GPU servers, volumes, SSH keys and serverless endpoints.",
		Attributes: map[string]schema.Attribute{
			"api_key": schema.StringAttribute{
				Optional:    true,
				Sensitive:   true,
				Description: "API key (apc_live_... or apc_test_...). Defaults to the APIDLY_API_KEY environment variable. A server token (apc_srv_...) cannot manage resources and is refused.",
			},
			"api_url": schema.StringAttribute{
				Optional:    true,
				Description: "Base URL of the service. Defaults to APIDLY_API_URL, then https://apidly.com. /api/v1 is appended.",
			},
			"request_timeout": schema.StringAttribute{
				Optional:    true,
				Description: "Timeout of one HTTP call, as a duration (default 60s). Long operations use each resource's timeouts block.",
			},
		},
	}
}

func (p *apidlyProvider) Configure(ctx context.Context, req provider.ConfigureRequest, resp *provider.ConfigureResponse) {
	var cfg providerModel
	resp.Diagnostics.Append(req.Config.Get(ctx, &cfg)...)
	if resp.Diagnostics.HasError() {
		return
	}
	if cfg.APIKey.IsUnknown() || cfg.APIURL.IsUnknown() || cfg.RequestTimeout.IsUnknown() {
		// Known only after apply of something else; resources report "not configured" if they are reached.
		return
	}

	key := os.Getenv(EnvAPIKey)
	if !cfg.APIKey.IsNull() {
		key = cfg.APIKey.ValueString()
	}
	key = strings.TrimSpace(key)
	switch {
	case key == "":
		resp.Diagnostics.AddAttributeError(path.Root("api_key"), "Missing API key",
			"Set the "+EnvAPIKey+" environment variable or the provider's api_key. Create a key in the console under API keys.")
		return
	case strings.HasPrefix(key, "apc_srv_"):
		resp.Diagnostics.AddAttributeError(path.Root("api_key"), "A server token cannot manage resources",
			"This is a server token (apc_srv_...), which only lets a server act on itself. Use an API key (apc_live_... or apc_test_...).")
		return
	case !strings.HasPrefix(key, "apc_live_") && !strings.HasPrefix(key, "apc_test_"):
		resp.Diagnostics.AddAttributeError(path.Root("api_key"), "Not an API key",
			"API keys start with apc_live_ or apc_test_.")
		return
	}

	base := os.Getenv(EnvAPIURL)
	if !cfg.APIURL.IsNull() {
		base = cfg.APIURL.ValueString()
	}
	if strings.TrimSpace(base) == "" {
		base = client.DefaultBaseURL
	}
	if err := client.CheckBaseURL(strings.TrimRight(strings.TrimSpace(base), "/")); err != nil {
		resp.Diagnostics.AddAttributeError(path.Root("api_url"), "Invalid api_url", err.Error())
		return
	}

	timeout := 60 * time.Second
	if !cfg.RequestTimeout.IsNull() && cfg.RequestTimeout.ValueString() != "" {
		d, err := time.ParseDuration(cfg.RequestTimeout.ValueString())
		if err != nil || d <= 0 {
			resp.Diagnostics.AddAttributeError(path.Root("request_timeout"), "Invalid request_timeout",
				fmt.Sprintf("%q is not a positive duration such as 60s or 2m.", cfg.RequestTimeout.ValueString()))
			return
		}
		timeout = d
	}

	tfVersion := req.TerraformVersion
	c, err := client.New(client.Options{
		BaseURL:        base,
		APIKey:         key,
		RequestTimeout: timeout,
		UserAgent:      UserAgent(p.version, tfVersion),
	})
	if err != nil {
		resp.Diagnostics.AddError("Could not set up the API client", err.Error())
		return
	}
	if testClientHook != nil {
		testClientHook(c)
	}
	resp.ResourceData = c
	resp.DataSourceData = c
}

// testClientHook lets tests replace the client's sleep (no test waits for real). Nil outside tests.
var testClientHook func(*client.Client)

func (p *apidlyProvider) Resources(_ context.Context) []func() resource.Resource {
	return []func() resource.Resource{
		NewSSHKeyResource,
		NewServerResource,
		NewVolumeResource,
		NewEndpointResource,
		NewTemplateResource,
	}
}

func (p *apidlyProvider) DataSources(_ context.Context) []func() datasource.DataSource {
	return []func() datasource.DataSource{
		NewPlansDataSource,
		NewTemplatesDataSource,
		NewTemplateDataSource,
		NewServerQuoteDataSource,
	}
}
