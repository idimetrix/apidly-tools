package provider

// Acceptance tests: real HCL through a real Terraform (or OpenTofu) core, against the in-process stub of the API
// (internal/fakeapi). They run only with the standard switch TF_ACC=1, so plain `go test ./...` stays offline and
// quick. They never download a binary: TF_ACC_TERRAFORM_PATH, or else terraform / tofu on PATH, must be installed,
// otherwise they are skipped. Nothing reaches a real host (TestMain refuses non-loopback URLs) and nothing costs money.
//
//	TF_ACC=1 go test ./...                                              # terraform from PATH
//	TF_ACC=1 TF_ACC_TERRAFORM_PATH=$(command -v tofu) go test ./...     # OpenTofu

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/hashicorp/terraform-plugin-framework/providerserver"
	"github.com/hashicorp/terraform-plugin-go/tfprotov6"
	"github.com/hashicorp/terraform-plugin-testing/helper/resource"
	"github.com/hashicorp/terraform-plugin-testing/plancheck"
	"github.com/hashicorp/terraform-plugin-testing/terraform"

	"github.com/apidly/terraform-provider-apidly/internal/fakeapi"
)

// terraformBinary is the local Terraform or OpenTofu the acceptance tests use; "" when TF_ACC is off or none is
// installed (the test is then skipped).
func terraformBinary(t *testing.T) string {
	t.Helper()
	if os.Getenv("TF_ACC") == "" {
		t.Skip("acceptance test: set TF_ACC=1 to run it (needs a local terraform or tofu binary)")
	}
	p := os.Getenv("TF_ACC_TERRAFORM_PATH")
	if p == "" {
		for _, name := range []string{"terraform", "tofu"} {
			if found, err := exec.LookPath(name); err == nil {
				p = found
				t.Setenv("TF_ACC_TERRAFORM_PATH", p)
				break
			}
		}
	}
	if p != "" {
		// OpenTofu resolves the test provider under its own registry host; without these the framework's address
		// does not parse there.
		if strings.HasPrefix(filepath.Base(p), "tofu") {
			if os.Getenv("TF_ACC_PROVIDER_HOST") == "" {
				t.Setenv("TF_ACC_PROVIDER_HOST", "registry.opentofu.org")
			}
			if os.Getenv("TF_ACC_PROVIDER_NAMESPACE") == "" {
				t.Setenv("TF_ACC_PROVIDER_NAMESPACE", "hashicorp")
			}
		}
		return p
	}
	t.Skip("no terraform or tofu binary on PATH and TF_ACC_TERRAFORM_PATH is not set; the tests never download one")
	return ""
}

func tfFake(t *testing.T) *fakeapi.Fake {
	t.Helper()
	terraformBinary(t)
	t.Setenv("CHECKPOINT_DISABLE", "1")
	f := fakeapi.New()
	t.Cleanup(f.Close)
	t.Cleanup(func() {
		checkContract(t, f)
		if n := f.CreatesWithoutKey(); n != 0 {
			t.Errorf("%d creating requests were sent without an Idempotency-Key", n)
		}
	})
	t.Setenv(EnvAPIURL, f.URL())
	t.Setenv(EnvAPIKey, fakeapi.Token)
	return f
}

var factories = map[string]func() (tfprotov6.ProviderServer, error){
	"apidly": providerserver.NewProtocol6WithError(New("test")()),
}

func providerBlock(f *fakeapi.Fake) string {
	return fmt.Sprintf("provider \"apidly\" {\n  api_key = %q\n  api_url = %q\n}\n", fakeapi.Token, f.URL())
}

func noServersLeft(f *fakeapi.Fake) resource.TestCheckFunc {
	return func(*terraform.State) error {
		if n := f.ServerCount(); n != 0 {
			return fmt.Errorf("%d servers left", n)
		}
		return nil
	}
}

func TestTFSSHKey(t *testing.T) {
	f := tfFake(t)
	cfg := func(name string) string {
		return providerBlock(f) + fmt.Sprintf(`
resource "apidly_ssh_key" "laptop" {
  name       = %q
  public_key = "ssh-ed25519 AAAAC3Nza me@laptop\n"
}
`, name)
	}
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		Steps: []resource.TestStep{
			{Config: cfg("laptop"), Check: resource.ComposeTestCheckFunc(
				resource.TestCheckResourceAttrSet("apidly_ssh_key.laptop", "fingerprint"),
				resource.TestCheckResourceAttr("apidly_ssh_key.laptop", "name", "laptop"),
			)},
			{Config: cfg("laptop-2"), ConfigPlanChecks: resource.ConfigPlanChecks{PreApply: []plancheck.PlanCheck{
				plancheck.ExpectResourceAction("apidly_ssh_key.laptop", plancheck.ResourceActionUpdate),
			}}},
			{ResourceName: "apidly_ssh_key.laptop", ImportState: true, ImportStateVerify: true,
				ImportStateVerifyIgnore: []string{"public_key"}},
			// A console rename is drift: the next apply renames it back, in place.
			{PreConfig: func() {
				for _, r := range f.Requests() {
					if r.Method == "POST" && r.Path == "/ssh-keys" {
						f.RenameSSHKey("key_0001", "console")
					}
				}
			}, Config: cfg("laptop-2"), ConfigPlanChecks: resource.ConfigPlanChecks{PreApply: []plancheck.PlanCheck{
				plancheck.ExpectResourceAction("apidly_ssh_key.laptop", plancheck.ResourceActionUpdate),
			}}},
		},
	})
}

func TestTFServer(t *testing.T) {
	f := tfFake(t)
	f.StartPolls = 2
	f.DefaultAutomation = map[string]any{"idle": map[string]any{"thresholdPct": 5, "minutes": 30}}
	cfg := func(label, extra string) string {
		return providerBlock(f) + fmt.Sprintf(`
data "apidly_plans" "cheap" {
  min_vram_gb  = 24
  availability = "available"
  sort         = "price"
}

data "apidly_template" "pytorch" {
  id = "pytorch"
}

resource "apidly_server" "trainer" {
  label       = %q
  plan_id     = data.apidly_plans.cheap.plans[0].id
  template_id = data.apidly_template.pytorch.id
  disk_gb     = 40
  tags        = ["team:ml"]
  env = {
    HF_TOKEN = "secret:HF_TOKEN"
  }
  max_hourly_usd = "1"
  %s
}

`, label, extra)
	}
	var serverID string
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		CheckDestroy:             noServersLeft(f),
		Steps: []resource.TestStep{
			{Config: cfg("trainer", ""), Check: resource.ComposeTestCheckFunc(
				resource.TestCheckResourceAttr("apidly_server.trainer", "status", "running"),
				resource.TestCheckResourceAttr("apidly_server.trainer", "power_state", "running"),
				resource.TestCheckResourceAttr("apidly_server.trainer", "plan_id", "plan_small"),
				resource.TestCheckResourceAttr("apidly_server.trainer", "automation_rules.idle.minutes", "30"),
				resource.TestCheckResourceAttrWith("apidly_server.trainer", "connection_info", func(v string) error {
					if !regexp.MustCompile(`"host":"203\.0\.113\.10"`).MatchString(v) {
						return fmt.Errorf("connection_info = %s", v)
					}
					return nil
				}),
				func(s *terraform.State) error {
					serverID = s.RootModule().Resources["apidly_server.trainer"].Primary.ID
					return nil
				},
			)},
			// Re-plan with no change: empty (defaults read back as computed, no diff).
			{Config: cfg("trainer", ""), PlanOnly: true},
			// Stopped by automation outside Terraform: power_state is not set, so the plan stays empty.
			{PreConfig: func() { f.SetServerStatus(serverID, "stopped", nil) }, Config: cfg("trainer", ""), PlanOnly: true},
			// In-place changes; still no start.
			{Config: cfg("trainer-2", `note = "hello"
  automation = { max_runtime_hours = 4 }`),
				ConfigPlanChecks: resource.ConfigPlanChecks{PreApply: []plancheck.PlanCheck{
					plancheck.ExpectResourceAction("apidly_server.trainer", plancheck.ResourceActionUpdate),
				}},
				Check: resource.ComposeTestCheckFunc(
					resource.TestCheckResourceAttr("apidly_server.trainer", "label", "trainer-2"),
					resource.TestCheckResourceAttr("apidly_server.trainer", "status", "stopped"),
					resource.TestCheckResourceAttr("apidly_server.trainer", "automation.max_runtime_hours", "4"),
					resource.TestCheckResourceAttr("apidly_server.trainer", "automation_rules.max_runtime_hours", "4"),
					resource.TestCheckResourceAttr("apidly_server.trainer", "automation_rules.idle.minutes", "30"),
					func(*terraform.State) error {
						if n := f.Count("POST", "/servers/"+serverID+"/start"); n != 0 {
							return fmt.Errorf("server was started %d times without power_state", n)
						}
						return nil
					},
				)},
			{Config: cfg("trainer-2", `note = "hello"
  automation = { max_runtime_hours = 4 }`), PlanOnly: true},
			// Dropping a rule the configuration set clears it.
			{Config: cfg("trainer-2", `note = "hello"
  automation = {}`), Check: resource.ComposeTestCheckFunc(
				resource.TestCheckNoResourceAttr("apidly_server.trainer", "automation_rules.max_runtime_hours"),
				resource.TestCheckResourceAttr("apidly_server.trainer", "automation_rules.idle.minutes", "30"),
			)},
			// power_state set: apply starts it.
			{Config: cfg("trainer-2", `power_state = "running"`), Check: resource.ComposeTestCheckFunc(
				resource.TestCheckResourceAttr("apidly_server.trainer", "status", "running"),
			)},
			{ResourceName: "apidly_server.trainer", ImportState: true, ImportStateVerify: true,
				ImportStateVerifyIgnore: []string{"env", "max_hourly_usd", "timeouts", "automation", "status", "connection_info", "started_at", "stopped_at"}},
		},
	})
}

func TestTFServerPriceGuardFailsPlan(t *testing.T) {
	f := tfFake(t)
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		Steps: []resource.TestStep{{
			Config: providerBlock(f) + `
resource "apidly_server" "x" {
  label          = "x"
  plan_id        = "plan_big"
  template_id    = "tpl_ubuntu"
  disk_gb        = 50
  max_hourly_usd = "0.5"
}
`,
			ExpectError: regexp.MustCompile(`costs more than max_hourly_usd`),
		}},
	})
	if f.Count("POST", "/servers") != 0 {
		t.Fatal("a server request was sent")
	}
}

func TestTFServerReview(t *testing.T) {
	f := tfFake(t)
	f.ReviewServers = true
	f.ApproveAfterPolls = 2
	cfg := providerBlock(f) + `
resource "apidly_server" "x" {
  label       = "reviewed"
  plan_id     = "plan_small"
  template_id = "tpl_ubuntu"
  disk_gb     = 20
}
`
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		CheckDestroy:             noServersLeft(f),
		Steps: []resource.TestStep{
			{Config: cfg, Check: resource.TestCheckResourceAttr("apidly_server.x", "status", "running")},
		},
	})
}

func TestTFServerReviewTimeoutCancels(t *testing.T) {
	f := tfFake(t)
	f.ReviewServers = true
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		Steps: []resource.TestStep{{
			Config: providerBlock(f) + `
resource "apidly_server" "x" {
  label       = "never-approved"
  plan_id     = "plan_small"
  template_id = "tpl_ubuntu"
  disk_gb     = 20
  timeouts = {
    create = "50ms"
  }
}
`,
			ExpectError: regexp.MustCompile(`not approved in time`),
		}},
	})
	if d, _ := f.Deployment("dep_0001"); d.Status != "cancelled" {
		t.Fatalf("request should be cancelled, is %s", d.Status)
	}
}

func TestTFVolume(t *testing.T) {
	f := tfFake(t)
	cfg := func(name string) string {
		return providerBlock(f) + fmt.Sprintf(`
resource "apidly_volume" "data" {
  name                = %q
  size_gb             = 100
  plan_id             = "plan_small"
  max_hourly_usd      = "0.05"
  deletion_protection = false
}
`, name)
	}
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		Steps: []resource.TestStep{
			{Config: cfg("data"), Check: resource.TestCheckResourceAttr("apidly_volume.data", "hourly_price_micros", "20000")},
			{Config: cfg("data-2"), ConfigPlanChecks: resource.ConfigPlanChecks{PreApply: []plancheck.PlanCheck{
				plancheck.ExpectResourceAction("apidly_volume.data", plancheck.ResourceActionUpdate),
			}}},
			{ResourceName: "apidly_volume.data", ImportState: true, ImportStateVerify: true,
				ImportStateVerifyIgnore: []string{"max_hourly_usd", "deletion_protection", "timeouts"}},
		},
	})
}

func TestTFEndpoint(t *testing.T) {
	f := tfFake(t)
	cfg := func(maxWorkers int, extra string) string {
		return providerBlock(f) + fmt.Sprintf(`
resource "apidly_endpoint" "chat" {
  name        = "chat"
  plan_id     = "plan_small"
  template_id = "tpl_pytorch"
  disk_gb     = 60
  max_workers = %d
  env = {
    MODEL = "small"
  }
  %s
}
`, maxWorkers, extra)
	}
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		Steps: []resource.TestStep{
			{Config: cfg(2, ""), Check: resource.ComposeTestCheckFunc(
				resource.TestCheckResourceAttr("apidly_endpoint.chat", "state", "active"),
				resource.TestCheckResourceAttr("apidly_endpoint.chat", "idle_seconds", "300"),
			)},
			{Config: cfg(2, ""), PlanOnly: true},
			{Config: cfg(4, `max_hourly_spend_usd = "3.5"`), Check: resource.ComposeTestCheckFunc(
				resource.TestCheckResourceAttr("apidly_endpoint.chat", "max_workers", "4"),
				resource.TestCheckResourceAttr("apidly_endpoint.chat", "max_hourly_spend_usd", "3.5"),
			)},
			{Config: cfg(4, `max_hourly_spend_usd = "3.5"
  state = "paused"`), Check: resource.TestCheckResourceAttr("apidly_endpoint.chat", "state", "paused")},
			{ResourceName: "apidly_endpoint.chat", ImportState: true, ImportStateVerify: true,
				ImportStateVerifyIgnore: []string{"env", "model", "hf_token_secret", "timeouts", "max_hourly_usd"}},
		},
	})
}
