package provider

// Acceptance tests (TF_ACC=1, real Terraform core, in-process stub) for what the API added in 0.1.29 and after. Every
// Config step ends with the framework's check that the plan after apply is empty (no perpetual diff).

import (
	"fmt"
	"strings"
	"testing"

	"github.com/hashicorp/terraform-plugin-testing/helper/resource"
	"github.com/hashicorp/terraform-plugin-testing/plancheck"

	"github.com/apidly/terraform-provider-apidly/internal/client"
)

func TestAccEndpointAutoRollbackAndRateLimit(t *testing.T) {
	f := tfFake(t)
	cfg := func(extra string) string {
		return providerBlock(f) + fmt.Sprintf(`
resource "apidly_endpoint" "e" {
  name        = "chat"
  plan_id     = "plan_small"
  template_id = "tpl_pytorch"
  disk_gb     = 60
  max_workers = 2
  %s
}
`, extra)
	}
	var id string
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		Steps: []resource.TestStep{
			{Config: cfg("auto_rollback = true\n  rate_limit_per_minute = 600"), Check: resource.ComposeTestCheckFunc(
				saveID("apidly_endpoint.e", &id),
				resource.TestCheckResourceAttr("apidly_endpoint.e", "auto_rollback", "true"),
				resource.TestCheckResourceAttr("apidly_endpoint.e", "rate_limit_per_minute", "600"),
			)},
			{Config: cfg("auto_rollback = true\n  rate_limit_per_minute = 600"), PlanOnly: true},
			// Changed in place, never replaced.
			{Config: cfg("auto_rollback = false\n  rate_limit_per_minute = 120"),
				ConfigPlanChecks: expectAction("apidly_endpoint.e", plancheck.ResourceActionUpdate),
				Check: resource.ComposeTestCheckFunc(
					resource.TestCheckResourceAttr("apidly_endpoint.e", "auto_rollback", "false"),
					resource.TestCheckResourceAttr("apidly_endpoint.e", "rate_limit_per_minute", "120"),
				)},
			// Changed in the console: the next apply puts it back.
			{PreConfig: func() {
				f.EditEndpoint(id, func(e *client.Endpoint) { n := int64(7); e.RateLimitPerMinute = &n; e.AutoRollback = true })
			}, Config: cfg("auto_rollback = false\n  rate_limit_per_minute = 120"),
				ConfigPlanChecks: expectAction("apidly_endpoint.e", plancheck.ResourceActionUpdate),
				Check: fakeCheck(func() error {
					e, _ := f.Endpoint(id)
					if e.RateLimitPerMinute == nil || *e.RateLimitPerMinute != 120 || e.AutoRollback {
						return fmt.Errorf("drift not corrected: %+v", e)
					}
					return nil
				})},
			// Removing the limit returns to the platform limit (null).
			{Config: cfg("auto_rollback = false"), ConfigPlanChecks: expectAction("apidly_endpoint.e", plancheck.ResourceActionUpdate),
				Check: resource.ComposeTestCheckFunc(
					resource.TestCheckNoResourceAttr("apidly_endpoint.e", "rate_limit_per_minute"),
					fakeCheck(func() error {
						if e, _ := f.Endpoint(id); e.RateLimitPerMinute != nil {
							return fmt.Errorf("limit not cleared: %d", *e.RateLimitPerMinute)
						}
						return nil
					}),
				)},
			{Config: cfg("auto_rollback = false\n  rate_limit_per_minute = 1200")},
			{ResourceName: "apidly_endpoint.e", ImportState: true, ImportStateVerify: true,
				ImportStateVerifyIgnore: []string{"env", "model", "hf_token_secret", "timeouts", "max_hourly_usd"}},
		},
	})
}

func TestAccEndpointFromModelWithSettings(t *testing.T) {
	f := tfFake(t)
	cfg := func(limit int) string {
		return providerBlock(f) + fmt.Sprintf(`
resource "apidly_endpoint" "m" {
  model                 = "Qwen/Qwen2.5-7B-Instruct"
  max_workers           = 2
  auto_rollback         = true
  rate_limit_per_minute = %d
}
`, limit)
	}
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		Steps: []resource.TestStep{
			{Config: cfg(300), Check: resource.ComposeTestCheckFunc(
				resource.TestCheckResourceAttr("apidly_endpoint.m", "plan_id", "plan_small"),
				resource.TestCheckResourceAttr("apidly_endpoint.m", "rate_limit_per_minute", "300"),
				resource.TestCheckResourceAttr("apidly_endpoint.m", "auto_rollback", "true"),
			)},
			{Config: cfg(60), ConfigPlanChecks: expectAction("apidly_endpoint.m", plancheck.ResourceActionUpdate)},
		},
	})
}

func TestAccServerQuoteTemplatesAndServer(t *testing.T) {
	f := tfFake(t)
	f.PageSize = 1
	cfg := providerBlock(f) + `
data "apidly_templates" "own" {
  source = "own"
}

data "apidly_templates" "notebooks" {
  category = "notebook"
  vram_gb  = 24
  q        = "torch"
}

data "apidly_server_quote" "web" {
  plan_id           = "plan_small"
  template_id       = data.apidly_templates.notebooks.templates[0].id
  disk_gb           = 60
  fallback_plan_ids = ["plan_big"]
}

resource "apidly_server" "web" {
  label             = "web"
  plan_id           = data.apidly_server_quote.web.quoted_plan_id
  template_id       = data.apidly_server_quote.web.quoted_template_id
  disk_gb           = 60
  fallback_plan_ids = ["plan_big"]

  lifecycle {
    precondition {
      condition     = data.apidly_server_quote.web.launchable && tonumber(data.apidly_server_quote.web.consent_hourly_usd) <= 2.5
      error_message = "Over budget or blocked: ${jsonencode(data.apidly_server_quote.web.blockers)}"
    }
  }
}
`
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		CheckDestroy:             noServersLeft(f),
		Steps: []resource.TestStep{
			{Config: cfg, Check: resource.ComposeTestCheckFunc(
				resource.TestCheckResourceAttr("data.apidly_templates.own", "templates.#", "1"),
				resource.TestCheckResourceAttr("data.apidly_templates.own", "templates.0.custom", "true"),
				resource.TestCheckResourceAttr("data.apidly_templates.notebooks", "templates.#", "1"),
				resource.TestCheckResourceAttr("data.apidly_templates.notebooks", "templates.0.id", "tpl_pytorch"),
				resource.TestCheckResourceAttr("data.apidly_server_quote.web", "total_hourly_micros", "306000"),
				resource.TestCheckResourceAttr("data.apidly_server_quote.web", "total_hourly_usd", "0.306000"),
				resource.TestCheckResourceAttr("data.apidly_server_quote.web", "consent_hourly_micros", "2006000"),
				resource.TestCheckResourceAttr("data.apidly_server_quote.web", "blockers.#", "0"),
				resource.TestCheckResourceAttr("apidly_server.web", "launch_mode", "jupyter"),
				resource.TestCheckNoResourceAttr("apidly_server.web", "interrupted_at"),
				resource.TestCheckNoResourceAttr("apidly_server.web", "reserved_until"),
			)},
			// Read again on the next plan (prices move), and still no diff.
			{Config: cfg, PlanOnly: true},
			// A short balance blocks the next launch: the precondition fails the plan of a replacement, and nothing is sent.
			{PreConfig: func() { f.SetBalance(100) }, Config: replaceDisk(cfg), ExpectError: errRE(`Over budget or blocked`)},
			{PreConfig: func() { f.Balance = nil }, ResourceName: "apidly_server.web", ImportState: true, ImportStateVerify: true, Config: cfg,
				ImportStateVerifyIgnore: []string{"env", "max_hourly_usd", "timeouts", "automation", "status", "connection_info", "started_at", "stopped_at"}},
		},
	})
}

// replaceDisk changes the server's disk (a replacement) in the configuration above; the quote keeps its own.
func replaceDisk(cfg string) string {
	const from = "  disk_gb           = 60\n  fallback_plan_ids = [\"plan_big\"]\n\n  lifecycle"
	if !strings.Contains(cfg, from) {
		panic("marker not found")
	}
	return strings.Replace(cfg, from, strings.Replace(from, "60", "80", 1), 1)
}
