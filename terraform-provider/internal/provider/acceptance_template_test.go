package provider

// Acceptance test (TF_ACC=1, real Terraform core, in-process stub) for apidly_template. Every Config step ends with
// the framework's check that the plan after apply is empty (no perpetual diff).

import (
	"fmt"
	"testing"

	"github.com/hashicorp/terraform-plugin-testing/helper/resource"
	"github.com/hashicorp/terraform-plugin-testing/plancheck"

	"github.com/apidly/terraform-provider-apidly/internal/client"
)

func TestAccTemplateLifecycle(t *testing.T) {
	f := tfFake(t)
	cfg := func(name, extra string) string {
		return providerBlock(f) + fmt.Sprintf(`
resource "apidly_template" "t" {
  name        = %q
  image       = "ghcr.io/acme/trainer"
  tag         = "1.4"
  launch_mode = "ssh"
  env         = { EPOCHS = "3" }
  secret_env  = { WANDB_API_KEY = "wandb-secret-value" }
  ports       = [{ port = 8080, label = "metrics" }]
  constraints_json = jsonencode({ minRamGb = 32, directPorts = false })
  %s
}
`, name, extra)
	}
	var id string
	resource.Test(t, resource.TestCase{
		ProtoV6ProviderFactories: factories,
		Steps: []resource.TestStep{
			{Config: cfg("trainer", `on_start = "echo hi"`), Check: resource.ComposeTestCheckFunc(
				saveID("apidly_template.t", &id),
				resource.TestCheckResourceAttr("apidly_template.t", "ports.0.protocol", "tcp"),
				resource.TestCheckResourceAttr("apidly_template.t", "default_disk_gb", "50"),
				resource.TestCheckResourceAttr("apidly_template.t", "secret_env_keys.#", "1"),
			)},
			{Config: cfg("trainer", `on_start = "echo hi"`), PlanOnly: true},
			// Renamed and on_start removed: in place.
			{Config: cfg("trainer-v2", ""), ConfigPlanChecks: expectAction("apidly_template.t", plancheck.ResourceActionUpdate),
				Check: resource.ComposeTestCheckFunc(
					resource.TestCheckResourceAttr("apidly_template.t", "name", "trainer-v2"),
					resource.TestCheckNoResourceAttr("apidly_template.t", "on_start"),
				)},
			// Changed in the console: the next apply puts it back.
			{PreConfig: func() {
				f.EditTemplate(id, func(tp *client.Template) { tp.Env = map[string]string{"EPOCHS": "10"} })
			}, Config: cfg("trainer-v2", ""), ConfigPlanChecks: expectAction("apidly_template.t", plancheck.ResourceActionUpdate)},
			{ResourceName: "apidly_template.t", ImportState: true, ImportStateVerify: true,
				ImportStateVerifyIgnore: []string{"secret_env", "revision"}},
		},
	})
}
