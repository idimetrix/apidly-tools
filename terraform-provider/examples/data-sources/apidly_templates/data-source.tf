data "apidly_templates" "all" {}

# The API's search: every filter set must match.
data "apidly_templates" "llm_on_24gb" {
  category = "llm"
  vram_gb  = 24
}

data "apidly_templates" "own" {
  source = "own"
  q      = "chat"
}
