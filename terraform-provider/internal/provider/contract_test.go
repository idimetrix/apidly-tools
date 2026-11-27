package provider

import (
	"context"
	"encoding/json"
	"os"
	"sort"
	"strings"
	"testing"

	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"

	"github.com/apidly/terraform-provider-apidly/internal/fakeapi"
)

// patchFields lists the request body fields of an operation in the OpenAPI snapshot.
func patchFields(t *testing.T, doc map[string]any, path, method string) map[string]bool {
	t.Helper()
	resolve := func(n map[string]any) map[string]any {
		for {
			ref, ok := n["$ref"].(string)
			if !ok {
				return n
			}
			cur := any(doc)
			for _, p := range strings.Split(strings.TrimPrefix(ref, "#/"), "/") {
				cur = cur.(map[string]any)[p]
			}
			n = cur.(map[string]any)
		}
	}
	op := doc["paths"].(map[string]any)[path].(map[string]any)[method].(map[string]any)
	body := op["requestBody"].(map[string]any)["content"].(map[string]any)["application/json"].(map[string]any)["schema"].(map[string]any)
	body = resolve(body)
	out := map[string]bool{}
	for k := range body["properties"].(map[string]any) {
		out[k] = true
	}
	return out
}

func camel(s string) string {
	parts := strings.Split(s, "_")
	for i := 1; i < len(parts); i++ {
		parts[i] = strings.ToUpper(parts[i][:1]) + parts[i][1:]
	}
	return strings.Join(parts, "")
}

// forcesReplace reports whether an attribute carries a RequiresReplace plan modifier, and whether it is configurable.
func forcesReplace(ctx context.Context, a schema.Attribute) (replace, configurable bool) {
	var descs []string
	add := func(n int, d func(int) string) {
		for i := 0; i < n; i++ {
			descs = append(descs, d(i))
		}
	}
	switch x := a.(type) {
	case schema.StringAttribute:
		add(len(x.PlanModifiers), func(i int) string { return x.PlanModifiers[i].Description(ctx) })
	case schema.Int64Attribute:
		add(len(x.PlanModifiers), func(i int) string { return x.PlanModifiers[i].Description(ctx) })
	case schema.BoolAttribute:
		add(len(x.PlanModifiers), func(i int) string { return x.PlanModifiers[i].Description(ctx) })
	case schema.SetAttribute:
		add(len(x.PlanModifiers), func(i int) string { return x.PlanModifiers[i].Description(ctx) })
	case schema.ListAttribute:
		add(len(x.PlanModifiers), func(i int) string { return x.PlanModifiers[i].Description(ctx) })
	case schema.MapAttribute:
		add(len(x.PlanModifiers), func(i int) string { return x.PlanModifiers[i].Description(ctx) })
	case schema.SingleNestedAttribute:
		add(len(x.PlanModifiers), func(i int) string { return x.PlanModifiers[i].Description(ctx) })
	}
	for _, d := range descs {
		// RequiresReplace ("... destroy and recreate ...") and the provider's own RequiresReplaceIf ("Replaced when ...").
		if l := strings.ToLower(d); strings.Contains(l, "destroy and recreate") || strings.HasPrefix(l, "replaced when") {
			replace = true
		}
	}
	return replace, a.IsRequired() || a.IsOptional()
}

// Replacement vs in-place rules follow the API: an attribute the update call (PATCH) accepts changes in place; one it
// does not accept forces replacement, unless the provider handles it with another call (named here).
func TestReplaceRulesMatchTheAPI(t *testing.T) {
	file := fakeapi.SnapshotPath()
	if file == "" {
		t.Skip("OpenAPI snapshot not found")
	}
	raw, err := os.ReadFile(file)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	cases := []struct {
		res   resource.Resource
		path  string
		other map[string]string // attribute -> how it changes without PATCH
	}{
		{NewSSHKeyResource(), "/ssh-keys/{id}", nil},
		{NewVolumeResource(), "/volumes/{id}", map[string]string{"max_hourly_usd": "provider-only", "deletion_protection": "provider-only", "timeouts": "provider-only"}},
		{NewServerResource(), "/servers/{id}", map[string]string{"max_hourly_usd": "provider-only", "wait_for_running": "provider-only", "timeouts": "provider-only",
			"automation": "PUT /servers/{id}/automation", "power_state": "POST /servers/{id}/start|stop"}},
		{NewEndpointResource(), "/endpoints/{id}", map[string]string{"max_hourly_usd": "provider-only", "timeouts": "provider-only",
			"state": "POST /endpoints/{id}/pause|resume|stop"}},
		// constraints_json is sent as the PATCH field constraints (a JSON object).
		{NewTemplateResource(), "/templates/{id}", map[string]string{"constraints_json": "PATCH constraints"}},
	}
	for _, c := range cases {
		var resp resource.SchemaResponse
		c.res.Schema(ctx, resource.SchemaRequest{}, &resp)
		fields := patchFields(t, doc, c.path, "patch")
		names := make([]string, 0, len(resp.Schema.Attributes))
		for n := range resp.Schema.Attributes {
			names = append(names, n)
		}
		sort.Strings(names)
		for _, name := range names {
			replace, configurable := forcesReplace(ctx, resp.Schema.Attributes[name])
			if !configurable {
				continue
			}
			inPatch := fields[camel(name)]
			switch {
			case replace && inPatch:
				t.Errorf("%s: %s forces replacement, but PATCH %s accepts %s", c.path, name, c.path, camel(name))
			case !replace && !inPatch && c.other[name] == "":
				t.Errorf("%s: %s changes in place, but PATCH %s has no %s", c.path, name, c.path, camel(name))
			case replace && c.other[name] != "":
				t.Errorf("%s: %s is listed as changed by %s but forces replacement", c.path, name, c.other[name])
			}
		}
	}
	// The automation rules the provider sends are the ones PUT accepts.
	put := patchFields(t, doc, "/servers/{id}/automation", "put")
	for _, k := range []string{"maxRuntimeHours", "idle", "stopAt", "destroyAt", "spendCapCents", "schedule"} {
		if !put[k] {
			t.Errorf("PUT /servers/{id}/automation has no %s", k)
		}
	}
}
