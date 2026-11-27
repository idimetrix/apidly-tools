terraform {
  required_providers {
    apidly = {
      # Installed from the self-hosted release through a filesystem mirror (docs: /docs/terraform, "Install").
      source  = "apidly.com/apidly/apidly"
      version = "~> 0.1"
    }
  }
}

# The API key is read from APIDLY_API_KEY when api_key is left out.
provider "apidly" {}
