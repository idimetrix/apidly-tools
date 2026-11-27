resource "apidly_template" "trainer" {
  name        = "trainer"
  summary     = "Our training image with the data tools installed"
  image       = "ghcr.io/acme/trainer"
  tag         = "1.4"
  launch_mode = "ssh"

  env = {
    EPOCHS = "3"
  }
  secret_env = {
    WANDB_API_KEY = var.wandb_api_key
  }

  ports = [
    { port = 8080, label = "metrics" },
  ]

  start_script     = "pip install -r /workspace/requirements.txt"
  default_disk_gb  = 100
  min_vram_gb      = 24
  constraints_json = jsonencode({ minRamGb = 32, hosting = "datacenter" })
}

variable "wandb_api_key" {
  type      = string
  sensitive = true
}
