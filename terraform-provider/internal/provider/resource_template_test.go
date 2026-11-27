package provider

import (
	"strings"
	"testing"
	"time"

	"github.com/apidly/terraform-provider-apidly/internal/client"
	"github.com/apidly/terraform-provider-apidly/internal/fakeapi"
)

func ownTemplateConfig(extra map[string]any) map[string]any {
	cfg := map[string]any{
		"name":         "trainer",
		"image":        "ghcr.io/acme/trainer",
		"tag":          "1.4",
		"launch_mode":  "ssh",
		"env":          map[string]string{"EPOCHS": "3"},
		"secret_env":   map[string]string{"WANDB_API_KEY": "wandb-secret-value"},
		"ports":        []any{map[string]any{"port": 8080, "protocol": "tcp", "label": "metrics"}},
		"start_script": "pip install -r requirements.txt",
		// key order and an explicit false differ from what the API stores; the read must not see a change
		"constraints_json": `{"minRamGb": 32, "directPorts": false}`,
	}
	for k, v := range extra {
		cfg[k] = v
	}
	return cfg
}

// The deprecated on_start still works: sent as startScript, read back into on_start, start_script stays null.
func TestTemplateDeprecatedOnStart(t *testing.T) {
	h := newHarness(t)
	r := NewTemplateResource()
	cfg := ownTemplateConfig(nil)
	delete(cfg, "start_script")
	cfg["on_start"] = "echo legacy"
	st, d := h.create(r, cfg)
	noErr(t, d)
	body := lastBody(t, h.f, "POST", "/templates")
	eq(t, body["startScript"], "echo legacy", "deprecated on_start sent as startScript")
	if _, sent := body["onStart"]; sent {
		t.Fatal("the deprecated field name must not be sent")
	}
	st, _, d = h.read(r, st)
	noErr(t, d)
	eq(t, attrOf(t, st, "on_start"), "echo legacy", "on_start read back")
	eq(t, attrOf(t, st, "start_script"), nil, "start_script stays null")
}

func TestTemplateLifecycle(t *testing.T) {
	h := newHarness(t)
	r := NewTemplateResource()

	st, d := h.create(r, ownTemplateConfig(nil))
	noErr(t, d)
	id := attrOf(t, st, "id").(string)
	body := lastBody(t, h.f, "POST", "/templates")
	eq(t, body["image"], "ghcr.io/acme/trainer", "image sent")
	eq(t, body["secretEnv"], map[string]any{"WANDB_API_KEY": "wandb-secret-value"}, "secret values sent on create")
	if _, sent := body["summary"]; sent {
		t.Fatal("a field left out of the configuration must not be sent on create")
	}
	if h.f.CreatesWithoutKey() != 0 {
		t.Fatal("POST /templates must carry an Idempotency-Key")
	}
	eq(t, attrOf(t, st, "constraints_json"), `{"minRamGb": 32, "directPorts": false}`, "configured constraints text kept")
	eq(t, attrOf(t, st, "summary"), nil, "empty summary stays null")
	eq(t, attrOf(t, st, "default_disk_gb"), int64(50), "API default read back")
	eq(t, strs(t, st, "secret_env_keys"), []string{"WANDB_API_KEY"}, "secret names")
	eq(t, mapKeys(t, st, "secret_env")["WANDB_API_KEY"], "wandb-secret-value", "secret value kept from the configuration")

	// A plain read changes nothing.
	st, gone, d := h.read(r, st)
	noErr(t, d)
	if gone {
		t.Fatal("template must stay in state")
	}
	eq(t, attrOf(t, st, "constraints_json"), `{"minRamGb": 32, "directPorts": false}`, "no drift on equal constraints")

	// Drift made in the console shows up.
	h.f.EditTemplate(id, func(tp *client.Template) {
		tp.Env = map[string]string{"EPOCHS": "10"}
		tp.SecretEnvKeys = []string{"HF_TOKEN", "WANDB_API_KEY"}
		tp.Constraints = []byte(`{"minRamGb":64}`)
	})
	st, _, d = h.read(r, st)
	noErr(t, d)
	eq(t, mapKeys(t, st, "env")["EPOCHS"], "10", "env value drift")
	eq(t, mapKeys(t, st, "secret_env")["HF_TOKEN"], "(set outside Terraform)", "secret added outside Terraform")
	eq(t, attrOf(t, st, "constraints_json"), `{"minRamGb":64}`, "constraints drift")

	// Update: in place, only what differs, removed fields sent empty.
	cfg := ownTemplateConfig(map[string]any{"name": "trainer-v2"})
	delete(cfg, "start_script")
	delete(cfg, "ports")
	st, d = h.update(r, st, cfg)
	noErr(t, d)
	patch := lastBody(t, h.f, "PATCH", "/templates/"+id)
	eq(t, patch["name"], "trainer-v2", "rename")
	eq(t, patch["startScript"], "", "removed start_script cleared")
	eq(t, patch["ports"], []any{}, "removed ports cleared")
	eq(t, patch["env"], map[string]any{"EPOCHS": "3"}, "env back to the file")
	eq(t, patch["secretEnv"], map[string]any{"WANDB_API_KEY": "wandb-secret-value"}, "secret set back to the file (whole set)")
	if _, sent := patch["image"]; sent {
		t.Fatal("unchanged image must not be sent")
	}
	eq(t, attrOf(t, st, "id"), id, "same template, no replacement")
	eq(t, attrOf(t, st, "start_script"), nil, "start_script null again")
	eq(t, attrOf(t, st, "ports"), nil, "ports null again")
	eq(t, strs(t, st, "secret_env_keys"), []string{"WANDB_API_KEY"}, "secret names after update")

	// Import brings back everything but secret values.
	imp, d := h.importState(NewTemplateResource(), id)
	noErr(t, d)
	eq(t, attrOf(t, imp, "name"), "trainer-v2", "import name")
	eq(t, attrOf(t, imp, "tag"), "1.4", "import tag")
	eq(t, mapKeys(t, imp, "secret_env")["WANDB_API_KEY"], "(set outside Terraform)", "secret values are not returned")

	noErr(t, h.delete(r, st))
	_, gone, d = h.read(r, st)
	noErr(t, d)
	if !gone {
		t.Fatal("deleted template must leave state")
	}
	noErr(t, h.delete(r, st)) // 404 counts as done
}

func TestTemplateDeleteHidesWhenInUse(t *testing.T) {
	h := newHarness(t)
	r := NewTemplateResource()
	st, d := h.create(r, map[string]any{"name": "app", "image": "example/app", "launch_mode": "app", "app_port": 7860})
	noErr(t, d)
	h.f.ReferenceTemplate(attrOf(t, st, "id").(string))
	d = h.delete(r, st)
	noErr(t, d)
	if d.WarningsCount() != 1 || !strings.Contains(diagText(d), "hidden, not deleted") {
		t.Fatalf("want one warning about hiding, got %s", diagText(d))
	}
}

func TestTemplateDeletedOutsideTerraform(t *testing.T) {
	h := newHarness(t)
	r := NewTemplateResource()
	st, d := h.create(r, map[string]any{"name": "x", "image": "example/x", "launch_mode": "ssh"})
	noErr(t, d)
	h.f.DeleteTemplate(attrOf(t, st, "id").(string))
	_, gone, d := h.read(r, st)
	noErr(t, d)
	if !gone {
		t.Fatal("a template deleted outside Terraform must leave state, so the next plan creates it")
	}
}

func TestTemplateImportOfPublicTemplateIsRefused(t *testing.T) {
	h := newHarness(t)
	_, d := h.importState(NewTemplateResource(), "tpl_pytorch")
	wantErr(t, d, "Not one of your organization's templates", "apidly_template data source")
}

func TestTemplateCreateRetriesWithOneKey(t *testing.T) {
	h := newHarness(t)
	takeSleeps()
	h.f.Script(
		&fakeapi.Scripted{Method: "POST", Path: "/templates", Status: 429, Code: "rate_limited", Message: "Too many requests.", Header: map[string]string{"Retry-After": "9"}},
		&fakeapi.Scripted{Method: "POST", Path: "/templates", Status: 503, Code: "unavailable", Message: "Try again shortly."},
	)
	st, d := h.create(NewTemplateResource(), map[string]any{"name": "x", "image": "example/x", "launch_mode": "ssh"})
	noErr(t, d)
	keys := map[string]bool{}
	for _, rq := range h.f.Requests() {
		if rq.Method == "POST" && rq.Path == "/templates" {
			keys[rq.IdempotencyKey] = true
		}
	}
	if h.f.Count("POST", "/templates") != 3 || len(keys) != 1 || keys[""] {
		t.Fatalf("want 3 attempts with one Idempotency-Key, got %d attempts, keys %v", h.f.Count("POST", "/templates"), keys)
	}
	if s := takeSleeps(); len(s) < 1 || s[0] != 9*time.Second {
		t.Fatalf("Retry-After 9 must be waited for in full first, waits %v", s)
	}
	if attrOf(t, st, "id") == "" {
		t.Fatal("id")
	}
}

func TestTemplateErrorsMapToAttributes(t *testing.T) {
	h := newHarness(t)
	r := NewTemplateResource()
	// A field error from the API lands on the Terraform attribute, with the code and request id in the detail.
	_, d := h.create(r, map[string]any{"name": "x", "image": "example/x", "launch_mode": "ssh", "default_disk_gb": 5})
	text := wantErr(t, d, "Code: invalid_body (HTTP 400)", "Request id: req_fake", "API field: defaultDiskGb")
	if !strings.Contains(text, "(at default_disk_gb)") {
		t.Fatalf("error should be on default_disk_gb: %s", text)
	}
	h.f.Script(&fakeapi.Scripted{Method: "POST", Path: "/templates", Status: 400, Body: map[string]any{"error": map[string]any{
		"code": "invalid_body", "message": "Some fields are not valid.", "requestId": "req_fake",
		"fields": []map[string]string{{"path": "secretEnv.HF_TOKEN", "message": "Too long."}}}}})
	_, d = h.create(r, map[string]any{"name": "x", "image": "example/x", "launch_mode": "ssh"})
	if text := wantErr(t, d, "Too long."); !strings.Contains(text, `secret_env["HF_TOKEN"]`) {
		t.Fatalf("secret_env field path: %s", text)
	}
	h.f.Script(&fakeapi.Scripted{Method: "POST", Path: "/templates", Status: 403, Code: "insufficient_scope", Message: "This key lacks a scope."})
	_, d = h.create(r, map[string]any{"name": "x", "image": "example/x", "launch_mode": "ssh"})
	wantErr(t, d, `does not have the "full" scope`)
	h.f.Script(&fakeapi.Scripted{Method: "POST", Path: "/templates", Status: 401, Code: "unauthenticated", Message: "No."})
	_, d = h.create(r, map[string]any{"name": "x", "image": "example/x", "launch_mode": "ssh"})
	wantErr(t, d, "The API key was refused", EnvAPIKey)
}

func TestTemplateSchemaNeverReplaces(t *testing.T) {
	h := newHarness(t)
	sch := h.schema(NewTemplateResource())
	for name, a := range sch.Attributes {
		if replace, _ := forcesReplace(h.ctx, a); replace {
			t.Errorf("%s forces replacement; every template setting changes in place (PATCH /templates/{id})", name)
		}
	}
	if !sch.Attributes["secret_env"].IsSensitive() {
		t.Error("secret_env must be sensitive")
	}
}

func TestUserAgentNamesOnlyThisProvider(t *testing.T) {
	ua := UserAgent(Version, "1.17.0")
	eq(t, ua, "apidly-terraform/"+Version+" (terraform/1.17.0)", "user agent")
	eq(t, UserAgent("dev", ""), "apidly-terraform/dev (terraform/unknown)", "user agent without a core version")
}
