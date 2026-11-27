package provider

// More acceptance tests (TF_ACC=1, real Terraform core, in-process stub; see terraform_test.go). Each one walks a
// resource through create, drift, update or replacement, failure and recovery, and every Config step ends with the
// framework's own check that the plan after apply is empty (no perpetual diff).

import (
	"fmt"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/hashicorp/terraform-plugin-testing/helper/resource"
	"github.com/hashicorp/terraform-plugin-testing/knownvalue"
	"github.com/hashicorp/terraform-plugin-testing/plancheck"
	"github.com/hashicorp/terraform-plugin-testing/statecheck"
	"github.com/hashicorp/terraform-plugin-testing/terraform"
	"github.com/hashicorp/terraform-plugin-testing/tfjsonpath"

	"github.com/apidly/terraform-provider-apidly/internal/client"
	"github.com/apidly/terraform-provider-apidly/internal/fakeapi"
)

// errRE matches an error whose words Terraform may have wrapped onto several lines.
func errRE(pattern string) *regexp.Regexp {
	return regexp.MustCompile(strings.ReplaceAll(pattern, " ", `\s+`))
}

func expectAction(addr string, a plancheck.ResourceActionType) resource.ConfigPlanChecks {
	return resource.ConfigPlanChecks{PreApply: []plancheck.PlanCheck{plancheck.ExpectResourceAction(addr, a)}}
}

func saveID(addr string, dst *string) resource.TestCheckFunc {
	return func(s *terraform.State) error {
		r, ok := s.RootModule().Resources[addr]
		if !ok {
			return fmt.Errorf("%s not in state", addr)
		}
		*dst = r.Primary.ID
		return nil
	}
}

func fakeCheck(fn func() error) resource.TestCheckFunc {
	return func(*terraform.State) error { return fn() }
}

// ---- apidly_ssh_key ----

func TestAccSSHKeyReplaceAndRecreate(t *testing.T) {
	f := tfFake(t)
	cfg := func(pub string) string {
		return providerBlock(f) + fmt.Sprintf(`
resource "apidly_ssh_key" "k" {
  name       = "laptop"
  public_key = %q
}
`, pub)
	}
	var id string
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		CheckDestroy: func(*terraform.State) error {
			if n := f.Count("GET", "/ssh-keys/"+id); n == 0 {
				return fmt.Errorf("key was never read")
			}
			return nil
		},
		Steps: []resource.TestStep{
			{Config: cfg("ssh-ed25519 AAAAone me@laptop"), Check: saveID("apidly_ssh_key.k", &id)},
			// The trailing newline file() adds is not a new key: Terraform shows a one-time in-place update of the stored
			// text (config differs from state), never a replacement, and the key is not touched.
			{Config: cfg("ssh-ed25519 AAAAone me@laptop\n"), ConfigPlanChecks: expectAction("apidly_ssh_key.k", plancheck.ResourceActionUpdate),
				Check: fakeCheck(func() error {
					if n := f.Count("POST", "/ssh-keys"); n != 1 {
						return fmt.Errorf("the key was created %d times", n)
					}
					return nil
				})},
			{Config: cfg("ssh-ed25519 AAAAone me@laptop\n"), PlanOnly: true},
			// Another key: the API cannot change a key's material, so it is replaced.
			{Config: cfg("ssh-ed25519 AAAAtwo me@laptop"), ConfigPlanChecks: expectAction("apidly_ssh_key.k", plancheck.ResourceActionReplace),
				Check: saveID("apidly_ssh_key.k", &id)},
			// Deleted in the console: the next apply creates it again.
			{PreConfig: func() { f.DeleteSSHKey(id) }, Config: cfg("ssh-ed25519 AAAAtwo me@laptop"),
				ConfigPlanChecks: expectAction("apidly_ssh_key.k", plancheck.ResourceActionCreate), Check: saveID("apidly_ssh_key.k", &id)},
		},
	})
}

// ---- apidly_server ----

const serverCfgBody = `
resource "apidly_server" "x" {
  label       = %q
  plan_id     = "plan_small"
  template_id = "tpl_pytorch"
  disk_gb     = %d
  tags        = ["team:ml"]
  env = {
    HF_TOKEN  = "secret:HF_TOKEN"
    APP_TOKEN = "s3cr3t-env-value"
  }
  %s
}
`

func serverCfg(f *fakeapi.Fake, label string, disk int, extra string) string {
	return providerBlock(f) + fmt.Sprintf(serverCfgBody, label, disk, extra)
}

func TestAccServerDriftReplaceAndSensitive(t *testing.T) {
	f := tfFake(t)
	var id string
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		CheckDestroy:             noServersLeft(f),
		Steps: []resource.TestStep{
			{Config: serverCfg(f, "trainer", 40, ""),
				ConfigPlanChecks: resource.ConfigPlanChecks{PreApply: []plancheck.PlanCheck{
					plancheck.ExpectResourceAction("apidly_server.x", plancheck.ResourceActionCreate),
					plancheck.ExpectSensitiveValue("apidly_server.x", tfjsonpath.New("env")),
				}},
				ConfigStateChecks: []statecheck.StateCheck{
					statecheck.ExpectSensitiveValue("apidly_server.x", tfjsonpath.New("env")),
					// Carries the app's sign-in details.
					statecheck.ExpectSensitiveValue("apidly_server.x", tfjsonpath.New("connection_info")),
					statecheck.ExpectKnownValue("apidly_server.x", tfjsonpath.New("status"), knownvalue.StringExact("running")),
				},
				Check: saveID("apidly_server.x", &id)},
			// Label and tags edited in the console: updated in place, back to the configuration.
			{PreConfig: func() {
				f.EditServer(id, func(s *client.Server) { s.Label = "console"; s.Tags = []string{"other"} })
			}, Config: serverCfg(f, "trainer", 40, ""),
				ConfigPlanChecks: expectAction("apidly_server.x", plancheck.ResourceActionUpdate),
				Check: resource.ComposeTestCheckFunc(
					resource.TestCheckResourceAttr("apidly_server.x", "label", "trainer"),
					resource.TestCheckTypeSetElemAttr("apidly_server.x", "tags.*", "team:ml"),
					fakeCheck(func() error {
						if s, _ := f.Server(id); s.Label != "trainer" {
							return fmt.Errorf("label on the server is %q", s.Label)
						}
						return nil
					}),
				)},
			// A variable added outside Terraform (seen through requested.envKeys): replaced, values never compared.
			{PreConfig: func() {
				s, _ := f.Server(id)
				f.SetDeploymentEnvKeys(*s.DeploymentID, []string{"APP_TOKEN", "EXTRA", "HF_TOKEN"})
			}, Config: serverCfg(f, "trainer", 40, ""),
				ConfigPlanChecks: expectAction("apidly_server.x", plancheck.ResourceActionReplace), Check: saveID("apidly_server.x", &id)},
			// disk_gb has no resize call: replaced.
			{Config: serverCfg(f, "trainer", 50, ""), ConfigPlanChecks: expectAction("apidly_server.x", plancheck.ResourceActionReplace),
				Check: saveID("apidly_server.x", &id)},
			// Destroyed outside Terraform (console, destroyAt, rental end): created again.
			{PreConfig: func() { f.SetServerStatus(id, "destroyed", nil) }, Config: serverCfg(f, "trainer", 50, ""),
				ConfigPlanChecks: expectAction("apidly_server.x", plancheck.ResourceActionCreate), Check: saveID("apidly_server.x", &id)},
			{ResourceName: "apidly_server.x", ImportState: true, ImportStateVerify: true,
				ImportStateVerifyIgnore: []string{"env", "max_hourly_usd", "timeouts", "automation", "status", "connection_info", "started_at", "stopped_at"}},
		},
	})
}

// A server started on one of its fallback plans reports that plan as planId. plan_id stays what was asked for, so
// the plan after apply is empty instead of replacing the server on every run.
func TestAccServerOnFallbackPlanHasNoPerpetualDiff(t *testing.T) {
	f := tfFake(t)
	f.LaunchOnFallback = true
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		CheckDestroy:             noServersLeft(f),
		Steps: []resource.TestStep{
			{Config: serverCfg(f, "fb", 40, `fallback_plan_ids = ["plan_big"]`), Check: resource.ComposeTestCheckFunc(
				resource.TestCheckResourceAttr("apidly_server.x", "plan_id", "plan_small"),
				resource.TestCheckResourceAttr("apidly_server.x", "gpu_model", "Test GPU 80"),
			)},
			{Config: serverCfg(f, "fb", 40, `fallback_plan_ids = ["plan_big"]`), PlanOnly: true},
		},
	})
}

// Production holds a new organization's first server for staff approval: the request goes pending_approval ->
// approved -> provisioning (no server yet) -> active.
func TestAccServerApprovalThenLaunch(t *testing.T) {
	f := tfFake(t)
	f.ReviewServers = true
	f.ApproveAfterPolls = 2
	f.LaunchPolls = 2
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		CheckDestroy:             noServersLeft(f),
		Steps: []resource.TestStep{{Config: serverCfg(f, "reviewed", 40, ""), Check: resource.ComposeTestCheckFunc(
			resource.TestCheckResourceAttr("apidly_server.x", "status", "running"),
			resource.TestCheckResourceAttr("apidly_server.x", "deployment_id", "dep_0001"),
			fakeCheck(func() error {
				seen := map[string]bool{}
				for _, r := range f.Requests() {
					if r.Path == "/deployments/dep_0001" {
						for _, st := range []string{"pending_approval", "approved", "provisioning", "active"} {
							if strings.Contains(string(r.Response), `"status":"`+st+`"`) {
								seen[st] = true
							}
						}
					}
				}
				if !seen["pending_approval"] || !seen["provisioning"] || !seen["active"] {
					return fmt.Errorf("request states seen while polling: %v", seen)
				}
				return nil
			}),
		)}},
	})
}

// Not approved within timeouts.create: a clear error, the request is cancelled, nothing is in the state (so not
// tainted), and the next apply is a plain create.
func TestAccServerApprovalTimeoutLeavesNothing(t *testing.T) {
	f := tfFake(t)
	f.ReviewServers = true
	cfg := serverCfg(f, "waits", 40, `timeouts = { create = "200ms" }`)
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		CheckDestroy:             noServersLeft(f),
		Steps: []resource.TestStep{
			{Config: cfg, ExpectError: errRE(`(?s)not approved in time.*waiting for staff approval.*create timeout ran out.*cancelled it.*Nothing was charged and nothing was added to the Terraform state`)},
			{PreConfig: func() {
				if d, _ := f.Deployment("dep_0001"); d.Status != "cancelled" {
					t.Fatalf("request should be cancelled, is %s", d.Status)
				}
				if f.ServerCount() != 0 {
					t.Fatal("no server may exist")
				}
				f.ApproveAfterPolls = 1
			}, Config: cfg, ConfigPlanChecks: expectAction("apidly_server.x", plancheck.ResourceActionCreate),
				Check: resource.TestCheckResourceAttr("apidly_server.x", "status", "running")},
		},
	})
}

// Approved but still launching when the timeout runs out: the API no longer accepts a cancel; the error says how to
// pick the server up.
func TestAccServerTimeoutWhileLaunching(t *testing.T) {
	f := tfFake(t)
	f.LaunchPolls = 1000
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		Steps: []resource.TestStep{{
			Config:      serverCfg(f, "slow", 40, `timeouts = { create = "200ms" }`),
			ExpectError: errRE(`(?s)still launching.*could not be cancelled.*terraform import apidly_server`),
		}},
	})
	if f.Count("POST", "/deployments/dep_0001/cancel") != 0 {
		t.Fatal("a launching request cannot be cancelled; no cancel should be sent")
	}
}

func TestAccServerInsufficientBalanceThenRecovers(t *testing.T) {
	f := tfFake(t)
	f.SetBalance(0)
	cfg := serverCfg(f, "broke", 40, "")
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		CheckDestroy:             noServersLeft(f),
		Steps: []resource.TestStep{
			{Config: cfg, ExpectError: errRE(`(?s)balance does not cover this.*Nothing was created`)},
			{PreConfig: func() { f.SetBalance(100_000_000) }, Config: cfg,
				ConfigPlanChecks: expectAction("apidly_server.x", plancheck.ResourceActionCreate)},
		},
	})
}

func TestAccServerPlanUnavailableListsAlternatives(t *testing.T) {
	f := tfFake(t)
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		Steps: []resource.TestStep{{
			Config: providerBlock(f) + `
resource "apidly_server" "x" {
  label       = "gone"
  plan_id     = "plan_none"
  template_id = "tpl_ubuntu"
  disk_gb     = 20
}
`,
			ExpectError: errRE(`(?s)out of stock.*plan_id = "plan_small"`),
		}},
	})
	if f.ServerCount() != 0 {
		t.Fatal("no server may exist")
	}
}

// 429 with retry-after on the create and on a read: waited for in full, then the same request again (the create with
// the same Idempotency-Key, so it can never make two servers).
func TestAccServerRetryAfter(t *testing.T) {
	f := tfFake(t)
	f.Script(&fakeapi.Scripted{Method: "POST", Path: "/servers", Status: 429, Code: "rate_limited", Message: "Too many requests. Wait a moment, then try again.",
		Header: map[string]string{"retry-after": "60"}})
	takeSleeps()
	var id string
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		CheckDestroy:             noServersLeft(f),
		Steps: []resource.TestStep{
			{Config: serverCfg(f, "limited", 40, ""), Check: resource.ComposeTestCheckFunc(saveID("apidly_server.x", &id), fakeCheck(func() error {
				var keys []string
				for _, r := range f.Requests() {
					if r.Method == "POST" && r.Path == "/servers" {
						keys = append(keys, r.IdempotencyKey)
					}
				}
				if len(keys) != 2 || keys[0] == "" || keys[0] != keys[1] {
					return fmt.Errorf("want the create twice with one key, got %q", keys)
				}
				if f.ServerCount() != 1 {
					return fmt.Errorf("%d servers", f.ServerCount())
				}
				return nil
			}))},
			{PreConfig: func() {
				f.Script(&fakeapi.Scripted{Method: "GET", Path: "/servers/" + id, Status: 429, Code: "rate_limited", Message: "Too many requests.", Header: map[string]string{"Retry-After": "7"}})
			}, Config: serverCfg(f, "limited", 40, ""), PlanOnly: true},
		},
	})
	got := takeSleeps()
	has := func(d time.Duration) bool {
		for _, s := range got {
			if s == d {
				return true
			}
		}
		return false
	}
	if !has(60*time.Second) || !has(7*time.Second) {
		t.Fatalf("retry-after 60 and 7 must be waited for in full, waits were %v", got)
	}
}

// timeouts.delete is honoured, and a destroy that timed out leaves the server in state; the next destroy finishes.
func TestAccServerDeleteTimeoutThenRecovers(t *testing.T) {
	f := tfFake(t)
	var id string
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		CheckDestroy:             noServersLeft(f),
		Steps: []resource.TestStep{
			{Config: serverCfg(f, "sticky", 40, `timeouts = { delete = "200ms" }`), Check: saveID("apidly_server.x", &id)},
			{PreConfig: func() {
				f.Script(&fakeapi.Scripted{Method: "DELETE", Path: "/servers/" + id, Status: 409, Code: "invalid_state", Message: "The server is busy.", Times: 100000})
			}, Config: providerBlock(f), ExpectError: errRE(`Deleting the server timed out`)},
			{PreConfig: func() {
				if f.ServerCount() != 1 {
					t.Fatal("the server must still exist after a timed-out destroy")
				}
				f.ClearScripts()
			}, Config: providerBlock(f)},
		},
	})
}

// A server mounting a volume, destroyed together: Terraform destroys the server first, the volume is released a
// little later (the API does it asynchronously), and the volume's delete waits for that instead of failing.
func TestAccServerWithVolumeDestroy(t *testing.T) {
	f := tfFake(t)
	f.VolumeReleasePolls = 3
	volume := `
resource "apidly_volume" "data" {
  name                = "data"
  size_gb             = 100
  plan_id             = "plan_small"
  deletion_protection = false
}
`
	server := `
resource "apidly_server" "x" {
  label             = "with-volume"
  plan_id           = "plan_small"
  template_id       = "tpl_ubuntu"
  disk_gb           = 20
  volume_id         = apidly_volume.data.id
  volume_mount_path = "/data"
}
`
	var volID string
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		CheckDestroy: func(*terraform.State) error {
			if f.ServerCount() != 0 || f.VolumeCount() != 0 {
				return fmt.Errorf("left: %d servers, %d volumes", f.ServerCount(), f.VolumeCount())
			}
			return nil
		},
		Steps: []resource.TestStep{
			{Config: providerBlock(f) + volume + server, Check: resource.ComposeTestCheckFunc(
				saveID("apidly_volume.data", &volID),
				resource.TestCheckResourceAttrPair("apidly_server.x", "volume_id", "apidly_volume.data", "id"),
				fakeCheck(func() error {
					if v, _ := f.Volume(volID); v.Status != "attached" {
						return fmt.Errorf("volume is %s", v.Status)
					}
					return nil
				}),
			)},
			// The volume now shows as mounted (computed only: no diff).
			{Config: providerBlock(f) + volume + server, PlanOnly: true},
			{ResourceName: "apidly_server.x", ImportState: true, ImportStateVerify: true,
				ImportStateVerifyIgnore: []string{"env", "max_hourly_usd", "timeouts", "automation", "status", "connection_info", "started_at", "stopped_at"}},
		},
	})
	if n := f.Count("DELETE", "/volumes/"+volID); n < 2 {
		t.Fatalf("the volume's delete should have waited for the release, sent %d times", n)
	}
}

// ---- apidly_volume ----

// deletion_protection defaults to true (owner decision, DESIGN.md section 13.6): destroy fails with nothing sent until
// it is set to false and applied.
func TestAccVolumeDeletionProtectionDefault(t *testing.T) {
	f := tfFake(t)
	cfg := func(extra string) string {
		return providerBlock(f) + fmt.Sprintf(`
resource "apidly_volume" "data" {
  name    = "data"
  size_gb = 50
  plan_id = "plan_small"
  %s
}
`, extra)
	}
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		CheckDestroy: func(*terraform.State) error {
			if f.VolumeCount() != 0 {
				return fmt.Errorf("%d volumes left", f.VolumeCount())
			}
			return nil
		},
		Steps: []resource.TestStep{
			{Config: cfg(""), Check: resource.TestCheckResourceAttr("apidly_volume.data", "deletion_protection", "true")},
			{Config: providerBlock(f), ExpectError: errRE(`(?s)deletion_protection is true.*Set deletion_protection = false, run apply, then destroy`)},
			{PreConfig: func() {
				if n := f.Count("DELETE", "/volumes/*"); n != 0 {
					t.Fatalf("a protected volume's delete was sent %d times", n)
				}
				// Renamed in the console meanwhile: drift, fixed in the same in-place update.
				for _, r := range f.Requests() {
					if r.Method == "POST" && r.Path == "/volumes" {
						f.EditVolume("vol_0001", func(v *client.Volume) { v.Name = "console" })
					}
				}
			}, Config: cfg("deletion_protection = false"), ConfigPlanChecks: expectAction("apidly_volume.data", plancheck.ResourceActionUpdate),
				Check: resource.TestCheckResourceAttr("apidly_volume.data", "name", "data")},
			// size_gb cannot change in place.
			{Config: strings.Replace(cfg("deletion_protection = false"), "size_gb = 50", "size_gb = 60", 1),
				ConfigPlanChecks: expectAction("apidly_volume.data", plancheck.ResourceActionReplace)},
		},
	})
}

// ---- apidly_endpoint ----

func TestAccEndpointDriftReplaceAndFeatureSwitch(t *testing.T) {
	f := tfFake(t)
	cfg := func(port int) string {
		return providerBlock(f) + fmt.Sprintf(`
resource "apidly_endpoint" "e" {
  name        = "chat"
  plan_id     = "plan_small"
  template_id = "tpl_pytorch"
  disk_gb     = 60
  max_workers = 2
  http_port   = %d
  env = {
    API_SECRET = "s3cr3t-env-value"
  }
}
`, port)
	}
	var id string
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		Steps: []resource.TestStep{
			{Config: cfg(8000), Check: saveID("apidly_endpoint.e", &id),
				ConfigStateChecks: []statecheck.StateCheck{statecheck.ExpectSensitiveValue("apidly_endpoint.e", tfjsonpath.New("env"))}},
			// Scaling changed in the console: updated in place.
			{PreConfig: func() { f.EditEndpoint(id, func(e *client.Endpoint) { e.MaxWorkers = 9 }) }, Config: cfg(8000),
				ConfigPlanChecks: expectAction("apidly_endpoint.e", plancheck.ResourceActionUpdate),
				Check:            resource.TestCheckResourceAttr("apidly_endpoint.e", "max_workers", "2")},
			// Paused by the platform (low balance): state is not in the configuration, so nothing to do.
			{PreConfig: func() {
				f.EditEndpoint(id, func(e *client.Endpoint) { e.Status = "paused"; r := "runway"; e.PausedReason = &r })
			}, Config: cfg(8000), PlanOnly: true},
			// The feature switched off: the read fails and the endpoint stays in state.
			{PreConfig: func() { f.FeatureOff["endpoints"] = true }, Config: cfg(8000), PlanOnly: true,
				ExpectError: errRE(`switched off for your account`)},
			{PreConfig: func() { f.FeatureOff["endpoints"] = false }, Config: cfg(8000), PlanOnly: true},
			// http_port is not in the PATCH body: replaced.
			{Config: cfg(9000), ConfigPlanChecks: expectAction("apidly_endpoint.e", plancheck.ResourceActionReplace)},
			{ResourceName: "apidly_endpoint.e", ImportState: true, ImportStateVerify: true,
				ImportStateVerifyIgnore: []string{"env", "model", "hf_token_secret", "timeouts", "max_hourly_usd"}},
		},
	})
}

// ---- data sources ----

func TestAccDataSources(t *testing.T) {
	f := tfFake(t)
	f.PageSize = 1 // every list goes over several pages
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		Steps: []resource.TestStep{{
			Config: providerBlock(f) + `
data "apidly_plans" "all" {}

data "apidly_plans" "cheap" {
  min_vram_gb = 24
  sort        = "price"
  limit       = 1
}

data "apidly_templates" "all" {}

data "apidly_template" "pytorch" {
  id = "pytorch"
}
`,
			Check: resource.ComposeTestCheckFunc(
				resource.TestCheckResourceAttr("data.apidly_plans.all", "plans.#", "3"),
				resource.TestCheckResourceAttr("data.apidly_plans.cheap", "plans.#", "1"),
				resource.TestCheckResourceAttr("data.apidly_plans.cheap", "plans.0.id", "plan_small"),
				resource.TestCheckResourceAttr("data.apidly_plans.cheap", "plans.0.hourly_price_micros", "300000"),
				resource.TestCheckResourceAttr("data.apidly_templates.all", "templates.#", "3"),
				resource.TestCheckResourceAttr("data.apidly_template.pytorch", "slug", "pytorch"),
				resource.TestCheckResourceAttr("data.apidly_template.pytorch", "id", "tpl_pytorch"),
			),
		}},
	})
}
