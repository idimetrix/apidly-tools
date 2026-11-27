resource "apidly_volume" "datasets" {
  name           = "datasets"
  size_gb        = 200
  plan_id        = data.apidly_plans.cheapest_24gb.plans[0].id
  max_hourly_usd = "0.10"

  # On by default: destroy fails until this is set to false and applied.
  deletion_protection = true
}
