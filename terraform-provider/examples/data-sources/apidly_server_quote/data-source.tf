# The hourly price a server request would lock today (dry run: nothing is created, charged or recorded).
data "apidly_server_quote" "notebook" {
  plan_id           = "PLAN_ID"
  template_id       = "TEMPLATE_ID"
  disk_gb           = 80
  fallback_plan_ids = ["OTHER_PLAN_ID"]
}

resource "apidly_server" "notebook" {
  label             = "notebook"
  plan_id           = data.apidly_server_quote.notebook.quoted_plan_id
  template_id       = data.apidly_server_quote.notebook.quoted_template_id
  disk_gb           = 80
  fallback_plan_ids = ["OTHER_PLAN_ID"]

  lifecycle {
    # Stop the plan, with nothing sent, when the request would be refused or the most it may cost is over budget.
    precondition {
      condition     = data.apidly_server_quote.notebook.launchable && tonumber(data.apidly_server_quote.notebook.consent_hourly_usd) <= 2
      error_message = "Over budget or blocked: ${jsonencode(data.apidly_server_quote.notebook.blockers)}"
    }
  }
}

output "price_per_hour" {
  value = data.apidly_server_quote.notebook.total_hourly_usd
}
