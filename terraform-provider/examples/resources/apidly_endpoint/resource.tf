# From a model: the platform chooses template, plan, disk, variables and port. Settings the one-call create does not
# take (here max_hourly_spend_usd, auto_rollback and rate_limit_per_minute) are applied right after it, in the same apply.
resource "apidly_endpoint" "chat" {
  model                = "Qwen/Qwen2.5-7B-Instruct"
  min_workers          = 0
  max_workers          = 2
  max_hourly_spend_usd = "3"

  # Roll a failing rolling update back by itself instead of pausing it.
  auto_rollback = true
  # The endpoint's own proxy limit per minute, all keys together (1-1200; left out = the platform limit of 1200).
  rate_limit_per_minute = 300
}

output "openai_base_url" {
  value = apidly_endpoint.chat.openai_base_url
}
