data "apidly_plans" "big" {
  min_vram_gb = 80
  sort        = "perf_per_dollar"
  limit       = 5
}
