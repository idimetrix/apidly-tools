data "apidly_plans" "cheapest_24gb" {
  min_vram_gb  = 24
  availability = "available"
  sort         = "price"
}

data "apidly_template" "pytorch" {
  id = "pytorch"
}

resource "apidly_server" "trainer" {
  label       = "trainer"
  plan_id     = data.apidly_plans.cheapest_24gb.plans[0].id
  template_id = data.apidly_template.pytorch.id
  disk_gb     = 80
  ssh_key_ids = [apidly_ssh_key.laptop.id]
  tags        = ["team:ml"]

  env = {
    HF_TOKEN = "secret:HF_TOKEN"
  }

  # Stop after 8 hours of running, or after 30 minutes under 5% GPU use.
  automation = {
    max_runtime_hours = 8
    idle = {
      threshold_pct = 5
      minutes       = 30
    }
  }

  # Refuse to create anything that costs more than this per hour.
  max_hourly_usd = "0.50"

  # Leave power_state out so an automatic stop is never undone by the next apply.

  lifecycle {
    # Prices and stock move; keep the plan chosen at create time.
    ignore_changes = [plan_id]
  }
}

# connection_info is sensitive (it can carry the app's sign-in details), so an output of it must say so.
output "ssh" {
  value     = try(jsondecode(apidly_server.trainer.connection_info).ssh, null)
  sensitive = true
}
