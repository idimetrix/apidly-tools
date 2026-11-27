package main

import (
	"encoding/json"
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/apidly/terraform-provider-apidly/internal/provider"
)

// The release archives are named from provider.Version (scripts/release/pack.mjs reads it), so it must be plain
// semver, and the binary must report the same version unless a development build overrides it.
func TestVersion(t *testing.T) {
	if !regexp.MustCompile(`^\d+\.\d+\.\d+$`).MatchString(provider.Version) {
		t.Fatalf("provider.Version %q is not x.y.z", provider.Version)
	}
	if version != provider.Version {
		t.Fatalf("main.version %q differs from provider.Version %q", version, provider.Version)
	}
	src, err := os.ReadFile("internal/provider/provider.go")
	if err != nil {
		t.Fatal(err)
	}
	// The exact line pack.mjs greps for.
	if !strings.Contains(string(src), `const Version = "`+provider.Version+`"`) {
		t.Fatal(`internal/provider/provider.go must hold the line const Version = "x.y.z" (read by scripts/release/pack.mjs)`)
	}
}

func TestRegistryAddressAndManifest(t *testing.T) {
	if !regexp.MustCompile(`^[a-z0-9.-]+/[a-z0-9-]+/apidly$`).MatchString(registryAddress) {
		t.Fatalf("registry address %q is not host/namespace/apidly", registryAddress)
	}
	raw, err := os.ReadFile("terraform-registry-manifest.json")
	if err != nil {
		t.Fatal(err)
	}
	var m struct {
		Version  int `json:"version"`
		Metadata struct {
			ProtocolVersions []string `json:"protocol_versions"`
		} `json:"metadata"`
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		t.Fatal(err)
	}
	if m.Version != 1 || len(m.Metadata.ProtocolVersions) != 1 || m.Metadata.ProtocolVersions[0] != "6.0" {
		t.Fatalf("terraform-registry-manifest.json must declare protocol 6.0 (the framework's), got %+v", m)
	}
}

// The User-Agent names this provider and the Terraform core, nothing else.
func TestUserAgent(t *testing.T) {
	ua := provider.UserAgent(version, "1.17.0")
	if ua != "apidly-terraform/"+provider.Version+" (terraform/1.17.0)" {
		t.Fatalf("user agent %q", ua)
	}
}
