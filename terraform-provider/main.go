// Command terraform-provider-apidly is the Terraform provider for Apidly Cloud.
package main

import (
	"context"
	"flag"
	"log"

	"github.com/hashicorp/terraform-plugin-framework/providerserver"

	"github.com/apidly/terraform-provider-apidly/internal/provider"
)

// registryAddress is the provider's source address. Until a registry publishes it, it installs from the self-hosted
// zips (apps/web/public/downloads/terraform) through a filesystem mirror under this address; apidly.com is ours, so a
// machine without the mirror gets an error instead of somebody else's provider (DESIGN.md sections 12 and 13).
const registryAddress = "apidly.com/apidly/apidly"

// version is provider.Version; a development build may override it with -ldflags "-X main.version=...".
var version = provider.Version

func main() {
	var debug bool
	flag.BoolVar(&debug, "debug", false, "run the provider with support for debuggers")
	flag.Parse()

	err := providerserver.Serve(context.Background(), provider.New(version), providerserver.ServeOpts{
		Address: registryAddress,
		Debug:   debug,
	})
	if err != nil {
		log.Fatal(err.Error())
	}
}
