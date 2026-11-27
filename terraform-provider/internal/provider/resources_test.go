package provider

import (
	"context"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/hashicorp/terraform-plugin-framework/provider"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/tfsdk"
	"github.com/hashicorp/terraform-plugin-go/tftypes"

	"github.com/apidly/terraform-provider-apidly/internal/client"
	"github.com/apidly/terraform-provider-apidly/internal/fakeapi"
)

// ---- provider configuration ----

func configureProvider(t *testing.T, cfg map[string]any) (any, string) {
	t.Helper()
	p := New("test")()
	var sr provider.SchemaResponse
	p.Schema(context.Background(), provider.SchemaRequest{}, &sr)
	typ := sr.Schema.Type().TerraformType(context.Background()).(tftypes.Object)
	vals := map[string]tftypes.Value{}
	for name, at := range typ.AttributeTypes {
		vals[name] = toTF(at, cfg[name])
	}
	var resp provider.ConfigureResponse
	p.Configure(context.Background(), provider.ConfigureRequest{TerraformVersion: "1.9.0",
		Config: tfsdk.Config{Schema: sr.Schema, Raw: tftypes.NewValue(typ, vals)}}, &resp)
	return resp.ResourceData, diagText(resp.Diagnostics)
}

func TestProviderConfigure(t *testing.T) {
	t.Setenv(EnvAPIKey, "")
	t.Setenv(EnvAPIURL, "")
	if data, msg := configureProvider(t, nil); data != nil || !strings.Contains(msg, EnvAPIKey) {
		t.Fatalf("missing key must name %s: %s", EnvAPIKey, msg)
	}
	if _, msg := configureProvider(t, map[string]any{"api_key": "apc_srv_abc"}); !strings.Contains(msg, "server token") {
		t.Fatalf("server token must be refused: %s", msg)
	}
	if _, msg := configureProvider(t, map[string]any{"api_key": "sk_abc"}); !strings.Contains(msg, "apc_live_") {
		t.Fatalf("other keys refused: %s", msg)
	}
	if _, msg := configureProvider(t, map[string]any{"api_key": "apc_test_x", "api_url": "http://example.com"}); !strings.Contains(msg, "https") {
		t.Fatalf("plain http to a remote host must be refused: %s", msg)
	}
	if _, msg := configureProvider(t, map[string]any{"api_key": "apc_test_x", "api_url": "http://127.0.0.1:1", "request_timeout": "soon"}); !strings.Contains(msg, "request_timeout") {
		t.Fatalf("bad duration: %s", msg)
	}
	t.Setenv(EnvAPIKey, "apc_test_fromenv")
	t.Setenv(EnvAPIURL, "http://127.0.0.1:9")
	data, msg := configureProvider(t, nil)
	c, ok := data.(*client.Client)
	if !ok || c.BaseURL() != "http://127.0.0.1:9/api/v1" {
		t.Fatalf("env fallback failed: %v %s", data, msg)
	}
	// Unknown values (known only after apply): no client yet, no error.
	if data, msg := configureProvider(t, map[string]any{"api_key": unknown}); data != nil || msg != "" {
		t.Fatalf("unknown key: %v %s", data, msg)
	}
}

// ---- apidly_ssh_key ----

func TestSSHKeyLifecycle(t *testing.T) {
	h := newHarness(t)
	r := NewSSHKeyResource()
	st, d := h.create(r, map[string]any{"name": "laptop", "public_key": "ssh-ed25519 AAAA me@laptop\n"})
	noErr(t, d)
	id := attrOf(t, st, "id").(string)
	eq(t, attrOf(t, st, "public_key"), "ssh-ed25519 AAAA me@laptop\n", "configured text kept (file() newline)")
	if attrOf(t, st, "fingerprint") == "" {
		t.Fatal("fingerprint")
	}

	h.f.RenameSSHKey(id, "renamed-in-console")
	st, _, d = h.read(r, st)
	noErr(t, d)
	eq(t, attrOf(t, st, "name"), "renamed-in-console", "drift read")
	eq(t, attrOf(t, st, "public_key"), "ssh-ed25519 AAAA me@laptop\n", "whitespace-equal key keeps configured text")
	eq(t, h.f.Count("GET", "/ssh-keys/"+id), 1, "single-key read")
	eq(t, h.f.Count("GET", "/ssh-keys"), 0, "no list")

	st, d = h.update(r, st, map[string]any{"name": "laptop", "public_key": "ssh-ed25519 AAAA me@laptop\n"})
	noErr(t, d)
	eq(t, lastBody(t, h.f, "PATCH", "/ssh-keys/"+id)["name"], "laptop", "rename sent")

	imp, d := h.importState(NewSSHKeyResource(), id)
	noErr(t, d)
	eq(t, attrOf(t, imp, "public_key"), "ssh-ed25519 AAAA me@laptop", "import")

	noErr(t, h.delete(r, st))
	_, gone, d := h.read(r, st)
	noErr(t, d)
	if !gone {
		t.Fatal("deleted key must leave state")
	}
	noErr(t, h.delete(r, st)) // 404 counts as done
}

func TestSSHKeyReplaceOnlyOnRealChange(t *testing.T) {
	var resp resource.SchemaResponse
	NewSSHKeyResource().Schema(context.Background(), resource.SchemaRequest{}, &resp)
	if !samePublicKey("ssh-ed25519 AAAA x\n", "  ssh-ed25519 AAAA x") || samePublicKey("ssh-ed25519 AAAA x", "ssh-ed25519 BBBB x") {
		t.Fatal("samePublicKey")
	}
}

// ---- apidly_volume ----

func TestVolumeLifecycle(t *testing.T) {
	h := newHarness(t)
	r := NewVolumeResource()
	st, d := h.create(r, map[string]any{"name": "data", "size_gb": 100, "plan_id": "plan_small"})
	noErr(t, d)
	id := attrOf(t, st, "id").(string)
	body := lastBody(t, h.f, "POST", "/volumes")
	eq(t, body["shownHourlyMicros"], "20000", "quoted price sent")
	eq(t, attrOf(t, st, "deletion_protection"), true, "protected by default")
	eq(t, attrOf(t, st, "hourly_price_micros"), "20000", "price")

	// Protected: delete fails and nothing is sent.
	wantErr(t, h.delete(r, st), "deletion_protection")
	eq(t, h.f.Count("DELETE", "/volumes/"+id), 0, "no delete sent")

	h.f.EditVolume(id, func(v *client.Volume) { v.Name = "console-name" })
	st, _, d = h.read(r, st)
	noErr(t, d)
	eq(t, attrOf(t, st, "name"), "console-name", "drift read")
	st, d = h.update(r, st, map[string]any{"name": "data", "size_gb": 100, "plan_id": "plan_small", "deletion_protection": false})
	noErr(t, d)
	eq(t, attrOf(t, st, "name"), "data", "renamed back")

	// Mounted: Delete waits (the API releases a volume shortly after its server is destroyed) and, still mounted at the
	// end of the delete timeout, fails with what to do.
	h.f.EditVolume(id, func(v *client.Volume) { v.Status = "attached"; x := "srv_x"; v.InstanceID = &x })
	short, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	h.ctx = short
	wantErr(t, h.delete(r, st), "Destroy or detach the server")
	cancel()
	h.ctx = context.Background()
	if n := h.f.Count("DELETE", "/volumes/"+id); n < 2 {
		t.Fatalf("a mounted volume's delete should be retried within the timeout, sent %d", n)
	}
	h.f.EditVolume(id, func(v *client.Volume) { v.Status = "available"; v.InstanceID = nil })
	noErr(t, h.delete(r, st))
	// The successful DELETE (a request cut off by the short deadline above may be recorded after it).
	var q url.Values
	for _, rq := range h.f.Requests() {
		if rq.Method == "DELETE" && rq.Status == 200 {
			q = rq.Query
		}
	}
	eq(t, q.Get("confirm"), "data", "confirm carries the live name")
	if _, ok := h.f.Volume(id); ok {
		t.Fatal("volume still there")
	}
	_, gone, _ := h.read(r, st)
	if !gone {
		t.Fatal("deleted volume must leave state")
	}
}

func TestVolumePriceChangedAndGuard(t *testing.T) {
	h := newHarness(t)
	r := NewVolumeResource()
	h.f.VolumePriceChanges = 1
	_, d := h.create(r, map[string]any{"name": "data", "size_gb": 50, "plan_id": "plan_small"})
	noErr(t, d)
	eq(t, h.f.Count("GET", "/volumes/options"), 2, "re-quoted once")
	keys := map[string]bool{}
	for _, rq := range h.f.Requests() {
		if rq.Method == "POST" && rq.Path == "/volumes" {
			keys[rq.IdempotencyKey] = true
		}
	}
	eq(t, len(keys), 2, "the retry with a new price uses a new idempotency key")

	h.f.VolumePriceChanges = 2
	_, d = h.create(r, map[string]any{"name": "data2", "size_gb": 50, "plan_id": "plan_small"})
	wantErr(t, d, "price changed")

	before := h.f.Count("POST", "/volumes")
	_, d = h.create(r, map[string]any{"name": "data3", "size_gb": 50, "plan_id": "plan_small", "max_hourly_usd": "0.001"})
	wantErr(t, d, "costs more than max_hourly_usd", "Nothing was created")
	eq(t, h.f.Count("POST", "/volumes"), before, "nothing sent")

	_, d = h.create(r, map[string]any{"name": "huge", "size_gb": 2000, "plan_id": "plan_small"})
	text := wantErr(t, d, "room")
	if !strings.Contains(text, "(at size_gb)") {
		t.Fatalf("no_volume_space on size_gb: %s", text)
	}
}

func TestVolumeImport(t *testing.T) {
	h := newHarness(t)
	st, d := h.create(NewVolumeResource(), map[string]any{"name": "data", "size_gb": 100, "plan_id": "plan_small"})
	noErr(t, d)
	imp, d := h.importState(NewVolumeResource(), attrOf(t, st, "id").(string))
	noErr(t, d)
	for _, name := range []string{"name", "size_gb", "plan_id", "deletion_protection", "region"} {
		eq(t, attrOf(t, imp, name), attrOf(t, st, name), name)
	}
}

// ---- apidly_endpoint ----

func manualEndpoint(extra map[string]any) map[string]any {
	cfg := map[string]any{"name": "chat", "plan_id": "plan_small", "template_id": "tpl_pytorch", "disk_gb": 60}
	for k, v := range extra {
		cfg[k] = v
	}
	return cfg
}

func TestEndpointLifecycle(t *testing.T) {
	h := newHarness(t)
	r := NewEndpointResource()
	st, d := h.create(r, manualEndpoint(map[string]any{"env": map[string]string{"A": "1", "B": "2"}, "max_workers": 3, "max_hourly_spend_usd": "12.5"}))
	noErr(t, d)
	id := attrOf(t, st, "id").(string)
	body := lastBody(t, h.f, "POST", "/endpoints")
	if body["maxHourlySpendUsd"] != 12.5 || body["maxWorkers"] != float64(3) {
		t.Fatalf("create body: %v", body)
	}
	eq(t, attrOf(t, st, "state"), "active", "state")
	eq(t, attrOf(t, st, "max_hourly_spend_usd"), "12.5", "configured spelling kept")
	eq(t, attrOf(t, st, "idle_seconds"), int64(300), "API default read back")
	eq(t, attrOf(t, st, "worker_hourly_micros"), "350000", "worker price")

	st, d = h.update(r, st, manualEndpoint(map[string]any{"env": map[string]string{"A": "9"}, "max_workers": 5}))
	noErr(t, d)
	patch := lastBody(t, h.f, "PATCH", "/endpoints/"+id)
	if keep, ok := patch["envKeep"].([]any); !ok || len(keep) != 0 {
		t.Fatalf("env update must send envKeep []: %v", patch)
	}
	if v, ok := patch["maxHourlySpendUsd"]; !ok || v != nil {
		t.Fatalf("removing the cap must send null: %v", patch)
	}
	ep, _ := h.f.Endpoint(id)
	eq(t, ep.EnvKeys, []string{"A"}, "removed key removed")
	eq(t, ep.MaxWorkers, int64(5), "max_workers")

	// Paused by the platform: nothing happens unless state is set.
	h.f.EditEndpoint(id, func(e *client.Endpoint) { e.Status = "paused"; r := "runway"; e.PausedReason = &r })
	st, _, d = h.read(r, st)
	noErr(t, d)
	eq(t, attrOf(t, st, "state"), "paused", "paused read")
	st, d = h.update(r, st, manualEndpoint(map[string]any{"env": map[string]string{"A": "9"}, "max_workers": 5, "cold_start_note": "warming"}))
	noErr(t, d)
	eq(t, h.f.Count("POST", "/endpoints/"+id+"/resume"), 0, "no resume without state")

	st, d = h.update(r, st, manualEndpoint(map[string]any{"env": map[string]string{"A": "9"}, "max_workers": 5, "state": "stopped"}))
	noErr(t, d)
	st, d = h.update(r, st, manualEndpoint(map[string]any{"env": map[string]string{"A": "9"}, "max_workers": 5, "state": "active"}))
	noErr(t, d)
	eq(t, h.f.Count("POST", "/endpoints/"+id+"/resume"), 1, "resume from stopped")
	ep, _ = h.f.Endpoint(id)
	eq(t, ep.Status, "active", "active again")

	noErr(t, h.delete(r, st))
	if _, ok := h.f.Endpoint(id); ok {
		t.Fatal("endpoint still there")
	}
	imp := NewEndpointResource()
	_, gone, _ := h.read(imp, st)
	if !gone {
		t.Fatal("deleted endpoint leaves state")
	}
}

func TestEndpointFeatureUnavailable(t *testing.T) {
	h := newHarness(t)
	r := NewEndpointResource()
	st, d := h.create(r, manualEndpoint(nil))
	noErr(t, d)
	h.f.FeatureOff["endpoints"] = true
	kept, gone, d := h.read(r, st)
	wantErr(t, d, "switched off for your account")
	if gone || kept.Raw.IsNull() {
		t.Fatal("feature_unavailable must keep the endpoint in state")
	}
	wantErr(t, h.delete(r, st), "switched off")
	_, d = h.create(r, manualEndpoint(map[string]any{"name": "other"}))
	wantErr(t, d, "switched off")
}

func TestEndpointGuardAndModel(t *testing.T) {
	h := newHarness(t)
	r := NewEndpointResource()
	// Manual setup: the API refuses a dry run without a model, so the price comes from GET /plans:
	// (0.300000 compute + 0.000100 x 60 GB) x 4 workers = $1.224/hour.
	_, d := h.create(r, manualEndpoint(map[string]any{"max_hourly_usd": "1", "max_workers": 4}))
	wantErr(t, d, "may cost more than max_hourly_usd", "1.224", "Nothing was created")
	eq(t, h.f.Count("POST", "/endpoints"), 0, "nothing sent, not even a dry run")
	// The spending cap lowers the most it may cost.
	_, d = h.create(r, manualEndpoint(map[string]any{"max_hourly_usd": "1", "max_workers": 4, "max_hourly_spend_usd": "0.5"}))
	noErr(t, d)

	// With model, the API's dry run prices its own choice.
	h.f.EndpointDryRunMicros = "2000000"
	before := h.f.Count("POST", "/endpoints")
	_, d = h.create(r, map[string]any{"model": "Qwen/Qwen2.5-7B-Instruct", "max_hourly_usd": "1"})
	wantErr(t, d, "may cost more than max_hourly_usd", "Nothing was created")
	eq(t, h.f.Count("POST", "/endpoints"), before+1, "only the dry run")
	if last := h.f.Requests()[len(h.f.Requests())-1]; last.Query.Get("dryRun") != "1" {
		t.Fatal("dry run not used")
	}

	st, d := h.create(r, map[string]any{"model": "Qwen/Qwen2.5-7B-Instruct", "hf_token_secret": "HF_TOKEN"})
	noErr(t, d)
	eq(t, attrOf(t, st, "plan_id"), "plan_small", "API chose the plan")
	eq(t, attrOf(t, st, "model"), "Qwen/Qwen2.5-7B-Instruct", "model kept")
}

func TestEndpointValidateConfig(t *testing.T) {
	h := newHarness(t)
	r := NewEndpointResource()
	sch := h.schema(r)
	check := func(cfg map[string]any, want ...string) {
		t.Helper()
		var resp resource.ValidateConfigResponse
		r.(resource.ResourceWithValidateConfig).ValidateConfig(h.ctx, resource.ValidateConfigRequest{
			Config: tfsdk.Config{Schema: sch, Raw: build(h.ctx, sch, cfg, modeConfig, nil)}}, &resp)
		if len(want) == 0 {
			noErr(t, resp.Diagnostics)
			return
		}
		wantErr(t, resp.Diagnostics, want...)
	}
	check(manualEndpoint(nil))
	check(map[string]any{"model": "x"})
	check(map[string]any{"name": "x"}, "Missing plan_id", "Missing template_id", "Missing disk_gb")
	check(map[string]any{"model": "x", "plan_id": "p"}, "plan_id conflicts with model")
	check(manualEndpoint(map[string]any{"hf_token_secret": "HF"}), "hf_token_secret needs model")
}

// ---- data sources ----

func TestPlansDataSource(t *testing.T) {
	h := newHarness(t)
	st, d := h.readData(NewPlansDataSource(), map[string]any{"min_vram_gb": 24.0, "sort": "price", "availability": "available"})
	noErr(t, d)
	q := h.f.Requests()[0].Query
	if q.Get("minVramGb") != "24" || q.Get("sort") != "price" || q.Get("availability") != "available" {
		t.Fatalf("filters not sent: %v", q)
	}
	var m map[string]tftypes.Value
	_ = st.Raw.As(&m)
	var plans []tftypes.Value
	_ = m["plans"].As(&plans)
	eq(t, len(plans), 1, "filtered plans")
	var p map[string]tftypes.Value
	_ = plans[0].As(&p)
	var id, micros string
	_ = p["id"].As(&id)
	_ = p["hourly_price_micros"].As(&micros)
	eq(t, id, "plan_small", "id")
	eq(t, micros, "300000", "micros as string")

	_, d = h.readData(NewPlansDataSource(), map[string]any{"limit": 1})
	noErr(t, d)
}

func TestTemplateDataSources(t *testing.T) {
	h := newHarness(t)
	st, d := h.readData(NewTemplateDataSource(), map[string]any{"id": "pytorch"})
	noErr(t, d)
	eq(t, attrOf(t, st, "id"), "tpl_pytorch", "slug resolves to id")
	eq(t, strs(t, st, "env_keys"), []string{"JUPYTER_TOKEN"}, "env keys")
	eq(t, attrOf(t, st, "app_port"), int64(8888), "app port")
	if !strings.Contains(attrOf(t, st, "constraints").(string), "minRamGb") {
		t.Fatal("constraints json")
	}
	_, d = h.readData(NewTemplateDataSource(), map[string]any{"id": "nope"})
	wantErr(t, d, "Template not found")

	st, d = h.readData(NewTemplatesDataSource(), nil)
	noErr(t, d)
	var m map[string]tftypes.Value
	_ = st.Raw.As(&m)
	var list []tftypes.Value
	_ = m["templates"].As(&list)
	eq(t, len(list), 3, "templates")
	_ = fakeapi.Token
}
