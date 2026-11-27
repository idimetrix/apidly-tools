package provider

// What the API added in 0.1.29 and after: the endpoint's auto_rollback and rate_limit_per_minute, the template search
// filters, the dry-run price quote of a server request, and the server's launch_mode, interrupted_at and
// reserved_until. Offline, against the in-process stub (whose limits follow the API's Zod schemas).

import (
	"testing"

	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/tfsdk"
	"github.com/hashicorp/terraform-plugin-go/tftypes"

	"github.com/apidly/terraform-provider-apidly/internal/client"
	"github.com/apidly/terraform-provider-apidly/internal/fakeapi"
)

// lastStatus is the status of the stub's latest answer.
func lastStatus(f *fakeapi.Fake) int {
	reqs := f.Requests()
	return reqs[len(reqs)-1].Status
}

func TestEndpointAutoRollbackAndRateLimit(t *testing.T) {
	h := newHarness(t)
	r := NewEndpointResource()

	// Left out: the API's defaults are read back (false, and the platform limit as null).
	st, d := h.create(r, manualEndpoint(nil))
	noErr(t, d)
	body := lastBody(t, h.f, "POST", "/endpoints")
	if _, ok := body["autoRollback"]; ok {
		t.Fatalf("auto_rollback left out must not be sent: %v", body)
	}
	if _, ok := body["rateLimitPerMinute"]; ok {
		t.Fatalf("rate_limit_per_minute left out must not be sent: %v", body)
	}
	eq(t, attrOf(t, st, "auto_rollback"), false, "API default read back")
	eq(t, attrOf(t, st, "rate_limit_per_minute"), nil, "platform limit")

	// Set at create.
	st, d = h.create(r, manualEndpoint(map[string]any{"name": "chat2", "auto_rollback": true, "rate_limit_per_minute": 600}))
	noErr(t, d)
	id := attrOf(t, st, "id").(string)
	body = lastBody(t, h.f, "POST", "/endpoints")
	if body["autoRollback"] != true || body["rateLimitPerMinute"] != float64(600) {
		t.Fatalf("create body: %v", body)
	}
	eq(t, attrOf(t, st, "auto_rollback"), true, "auto_rollback")
	eq(t, attrOf(t, st, "rate_limit_per_minute"), int64(600), "rate limit")

	// Changed in place.
	st, d = h.update(r, st, manualEndpoint(map[string]any{"name": "chat2", "auto_rollback": false, "rate_limit_per_minute": 120}))
	noErr(t, d)
	patch := lastBody(t, h.f, "PATCH", "/endpoints/"+id)
	if patch["autoRollback"] != false || patch["rateLimitPerMinute"] != float64(120) {
		t.Fatalf("patch: %v", patch)
	}
	ep, _ := h.f.Endpoint(id)
	eq(t, ep.AutoRollback, false, "auto_rollback off")
	eq(t, *ep.RateLimitPerMinute, int64(120), "rate limit lowered")

	// Changed outside Terraform: read shows it (the next plan corrects it).
	h.f.EditEndpoint(id, func(e *client.Endpoint) { n := int64(5); e.RateLimitPerMinute = &n; e.AutoRollback = true })
	st, _, d = h.read(r, st)
	noErr(t, d)
	eq(t, attrOf(t, st, "rate_limit_per_minute"), int64(5), "drift read back")
	eq(t, attrOf(t, st, "auto_rollback"), true, "drift read back")

	// Removing the limit sends null (back to the platform limit). auto_rollback left out keeps the API's value.
	st, d = h.update(r, st, manualEndpoint(map[string]any{"name": "chat2"}))
	noErr(t, d)
	patch = lastBody(t, h.f, "PATCH", "/endpoints/"+id)
	if v, ok := patch["rateLimitPerMinute"]; !ok || v != nil {
		t.Fatalf("removing the limit must send null: %v", patch)
	}
	if _, ok := patch["autoRollback"]; ok {
		t.Fatalf("auto_rollback left out must not be sent: %v", patch)
	}
	ep, _ = h.f.Endpoint(id)
	if ep.RateLimitPerMinute != nil {
		t.Fatal("limit not cleared")
	}
	eq(t, attrOf(t, st, "rate_limit_per_minute"), nil, "cleared")

	// Import reads both.
	h.f.EditEndpoint(id, func(e *client.Endpoint) { n := int64(900); e.RateLimitPerMinute = &n })
	imp, d := h.importState(NewEndpointResource(), id)
	noErr(t, d)
	eq(t, attrOf(t, imp, "rate_limit_per_minute"), int64(900), "imported limit")
	eq(t, attrOf(t, imp, "auto_rollback"), true, "imported auto_rollback")
}

func TestEndpointNewSettingsLimits(t *testing.T) {
	h := newHarness(t)
	r := NewEndpointResource()
	st, d := h.create(r, manualEndpoint(nil))
	noErr(t, d)
	id := attrOf(t, st, "id").(string)
	// The stub refuses what the API refuses (lib/endpoints/config.ts: 1-1200 whole number or null; a boolean).
	for _, body := range []string{`{"rateLimitPerMinute":0}`, `{"rateLimitPerMinute":1201}`, `{"rateLimitPerMinute":2.5}`, `{"autoRollback":"yes"}`, `{"httpPort":9000}`} {
		if err := h.f.Do("PATCH", "/endpoints/"+id, body); err != nil {
			t.Fatal(err)
		}
		eq(t, lastStatus(h.f), 400, "stub refuses "+body)
	}
	for _, body := range []string{`{"rateLimitPerMinute":1}`, `{"rateLimitPerMinute":1200}`, `{"rateLimitPerMinute":null}`, `{"autoRollback":true}`} {
		if err := h.f.Do("PATCH", "/endpoints/"+id, body); err != nil {
			t.Fatal(err)
		}
		eq(t, lastStatus(h.f), 200, "stub accepts "+body)
	}
}

// With model the create call takes only name, minWorkers, maxWorkers, hfTokenSecret and modelCache (a strict body);
// every other setting the configuration has goes in one PATCH right after.
func TestEndpointFromModelSendsOtherSettingsAfter(t *testing.T) {
	h := newHarness(t)
	r := NewEndpointResource()
	st, d := h.create(r, map[string]any{"model": "Qwen/Qwen2.5-7B-Instruct", "max_workers": 2, "auto_rollback": true,
		"rate_limit_per_minute": 300, "idle_seconds": 900})
	noErr(t, d)
	id := attrOf(t, st, "id").(string)
	create := lastBody(t, h.f, "POST", "/endpoints")
	for _, k := range []string{"autoRollback", "rateLimitPerMinute", "idleSeconds"} {
		if _, ok := create[k]; ok {
			t.Fatalf("%s sent with model: %v", k, create)
		}
	}
	if create["maxWorkers"] != float64(2) {
		t.Fatalf("maxWorkers belongs to the create: %v", create)
	}
	patch := lastBody(t, h.f, "PATCH", "/endpoints/"+id)
	if patch["autoRollback"] != true || patch["rateLimitPerMinute"] != float64(300) || patch["idleSeconds"] != float64(900) {
		t.Fatalf("follow-up patch: %v", patch)
	}
	eq(t, attrOf(t, st, "rate_limit_per_minute"), int64(300), "rate limit")
	eq(t, attrOf(t, st, "idle_seconds"), int64(900), "idle seconds")

	// Without other settings nothing more is sent.
	before := h.f.Count("PATCH", "/endpoints/*")
	_, d = h.create(r, map[string]any{"model": "Qwen/Qwen2.5-7B-Instruct"})
	noErr(t, d)
	eq(t, h.f.Count("PATCH", "/endpoints/*"), before, "no follow-up patch")

	// The stub refuses a model body with manual-setup fields, as the API does.
	if err := h.f.Do("POST", "/endpoints", `{"model":"x","rateLimitPerMinute":5}`); err != nil {
		t.Fatal(err)
	}
	eq(t, lastStatus(h.f), 400, "strict model body")
}

func TestEndpointModelConflicts(t *testing.T) {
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
	check(map[string]any{"model": "x", "rate_limit_per_minute": 10, "auto_rollback": true})
	check(map[string]any{"model": "x", "http_port": 8080}, "http_port conflicts with model")
	check(map[string]any{"model": "x", "env": map[string]string{"A": "1"}}, "env conflicts with model")
	check(map[string]any{"model": "x", "template_id": "t", "disk_gb": 20}, "template_id conflicts with model", "disk_gb conflicts with model")
}

// ---- apidly_templates filters ----

func templateIDs(t *testing.T, st tfsdk.State) []string {
	t.Helper()
	var m map[string]tftypes.Value
	_ = st.Raw.As(&m)
	var list []tftypes.Value
	_ = m["templates"].As(&list)
	out := []string{}
	for _, v := range list {
		var o map[string]tftypes.Value
		_ = v.As(&o)
		var id string
		_ = o["id"].As(&id)
		out = append(out, id)
	}
	return out
}

func TestTemplatesDataSourceFilters(t *testing.T) {
	h := newHarness(t)
	h.f.PageSize = 1 // the filters must be repeated on every page
	ds := NewTemplatesDataSource
	cases := []struct {
		cfg  map[string]any
		want []string
	}{
		{map[string]any{"source": "own"}, []string{"tpl_own_chat"}},
		{map[string]any{"source": "builtin"}, []string{"tpl_pytorch", "tpl_ubuntu"}},
		{map[string]any{"category": "notebook"}, []string{"tpl_pytorch"}},
		{map[string]any{"q": "UBUNTU"}, []string{"tpl_ubuntu"}},
		{map[string]any{"vram_gb": 24}, []string{"tpl_pytorch", "tpl_ubuntu"}},
		{map[string]any{"vram_gb": 48, "category": "llm", "q": "chat"}, []string{"tpl_own_chat"}},
		{map[string]any{"q": "nothing-matches"}, []string{}},
	}
	for _, c := range cases {
		st, d := h.readData(ds(), c.cfg)
		noErr(t, d)
		eq(t, templateIDs(t, st), c.want, "filter")
	}
	// Every page carried the filters.
	for _, r := range h.f.Requests() {
		if r.Path == "/templates" && r.Query.Get("cursor") != "" && r.Query.Get("q") == "" && r.Query.Get("source") == "" &&
			r.Query.Get("category") == "" && r.Query.Get("vramGb") == "" {
			t.Fatalf("a later page lost its filters: %v", r.Query)
		}
	}
	// The stub refuses what the API refuses (lib/templates/search.ts). On a stub of its own: the OpenAPI document does
	// not list 400 for GET /templates yet (DESIGN.md "API gaps"), so the contract check would flag these answers.
	bare := fakeapi.New()
	t.Cleanup(bare.Close)
	for _, q := range []string{"q=%20%20", "category=ml", "source=public", "vramGb=0", "vramGb=4096", "vramGb=x"} {
		if err := bare.Do("GET", "/templates?"+q, ""); err != nil {
			t.Fatal(err)
		}
		eq(t, lastStatus(bare), 400, "stub refuses "+q)
	}
	if err := bare.Do("GET", "/templates?q=chat&vramGb=2048", ""); err != nil {
		t.Fatal(err)
	}
	eq(t, lastStatus(bare), 200, "stub accepts the limits")
}

// ---- apidly_server_quote ----

func TestServerQuoteDataSource(t *testing.T) {
	h := newHarness(t)
	ds := NewServerQuoteDataSource
	st, d := h.readData(ds(), map[string]any{"plan_id": "plan_small", "template_id": "tpl_pytorch", "disk_gb": 60})
	noErr(t, d)
	// 0.300000 compute + 0.000100 x 60 GB = 0.306000 per hour.
	eq(t, attrOf(t, st, "hourly_price_micros"), "300000", "compute")
	eq(t, attrOf(t, st, "storage_hourly_micros"), "6000", "disk")
	eq(t, attrOf(t, st, "total_hourly_micros"), "306000", "total")
	eq(t, attrOf(t, st, "total_hourly_usd"), "0.306000", "total usd")
	eq(t, attrOf(t, st, "consent_hourly_micros"), nil, "no fallback plans")
	eq(t, attrOf(t, st, "quoted_plan_id"), "plan_small", "plan")
	eq(t, attrOf(t, st, "quoted_pricing"), "on_demand", "pricing default")
	eq(t, attrOf(t, st, "launchable"), true, "nothing blocks")
	if attrOf(t, st, "balance_micros") == nil {
		t.Fatal("balance missing for a key with billing.view")
	}
	req := h.f.Requests()[len(h.f.Requests())-1]
	if req.Method != "POST" || req.Path != "/servers" || req.Query.Get("dryRun") != "1" || req.IdempotencyKey != "" {
		t.Fatalf("not a dry run: %+v", req)
	}
	eq(t, req.Body["label"], quoteLabel, "label filled in")
	eq(t, h.f.ServerCount(), 0, "nothing created")

	// Fallback plans: the highest total is what the request would agree to.
	st, d = h.readData(ds(), map[string]any{"plan_id": "plan_small", "template_id": "tpl_pytorch", "disk_gb": 60,
		"fallback_plan_ids": []string{"plan_big"}, "label": "web-1", "ssh_key_ids": []string{}})
	noErr(t, d)
	eq(t, attrOf(t, st, "consent_hourly_micros"), "2006000", "consent")
	body := lastBody(t, h.f, "POST", "/servers")
	if keys, ok := body["sshKeyIds"].([]any); !ok || len(keys) != 0 {
		t.Fatalf("ssh_key_ids = [] must be sent as []: %v", body)
	}
	eq(t, body["label"], "web-1", "label")

	// Interruptible price.
	st, d = h.readData(ds(), map[string]any{"plan_id": "plan_small", "template_id": "tpl_pytorch", "disk_gb": 60, "pricing": "interruptible"})
	noErr(t, d)
	eq(t, attrOf(t, st, "hourly_price_micros"), "150000", "interruptible compute")

	// A short balance is a blocker, not an error.
	h.f.SetBalance(100)
	st, d = h.readData(ds(), map[string]any{"plan_id": "plan_small", "template_id": "tpl_pytorch", "disk_gb": 60})
	noErr(t, d)
	eq(t, attrOf(t, st, "launchable"), false, "blocked")
	eq(t, attrOf(t, st, "required_balance_micros"), "1000000", "at least $1")
	if v, ok := attrOf(t, st, "blockers").(tftypes.Value); !ok {
		t.Fatal("blockers")
	} else {
		var l []tftypes.Value
		_ = v.As(&l)
		var o map[string]tftypes.Value
		_ = l[0].As(&o)
		var code string
		_ = o["code"].As(&code)
		eq(t, code, "insufficient_balance", "blocker code")
	}

	// A key without billing.view gets the price only.
	h.f.QuoteWithoutBilling = true
	st, d = h.readData(ds(), map[string]any{"plan_id": "plan_small", "template_id": "tpl_pytorch", "disk_gb": 60})
	noErr(t, d)
	eq(t, attrOf(t, st, "balance_micros"), nil, "no balance")
	eq(t, attrOf(t, st, "required_balance_usd"), nil, "no required balance")
	eq(t, attrOf(t, st, "total_hourly_micros"), "306000", "price still there")

	// Refusals of a real request still refuse.
	_, d = h.readData(ds(), map[string]any{"plan_id": "plan_none", "template_id": "tpl_pytorch", "disk_gb": 60})
	wantErr(t, d, "out of stock")
	_, d = h.readData(ds(), map[string]any{"plan_id": "plan_small", "template_id": "tpl_pytorch", "disk_gb": 5})
	wantErr(t, d, "Disk size is out of range")
	eq(t, h.f.ServerCount(), 0, "still nothing created")
	if n := h.f.CreatesWithoutKey(); n != 0 {
		t.Fatalf("a dry run counted as a create without a key (%d)", n)
	}
	// The stub's body limits follow the API's schema.
	for _, b := range []string{`{"planId":"plan_small","templateId":"tpl_pytorch","diskGb":60,"label":""}`,
		`{"planId":"plan_small","templateId":"tpl_pytorch","diskGb":60.5,"label":"x"}`,
		`{"planId":"plan_small","templateId":"tpl_pytorch","diskGb":60,"label":"x","pricing":"spot"}`,
		`{"planId":"plan_small","templateId":"tpl_pytorch","diskGb":60,"label":"x","fallbackPlanIds":["a","b","c"]}`} {
		if err := h.f.Do("POST", "/servers?dryRun=1", b); err != nil {
			t.Fatal(err)
		}
		eq(t, lastStatus(h.f), 400, "stub refuses "+b)
	}
}

func TestServerNewComputedAttributes(t *testing.T) {
	h := newHarness(t)
	r := NewServerResource()
	st, d := h.create(r, map[string]any{"label": "web", "plan_id": "plan_small", "template_id": "tpl_pytorch", "disk_gb": 40})
	noErr(t, d)
	eq(t, attrOf(t, st, "launch_mode"), "jupyter", "launch mode from the template")
	eq(t, attrOf(t, st, "interrupted_at"), nil, "never interrupted")
	eq(t, attrOf(t, st, "reserved_until"), nil, "no reserved term")
	id := attrOf(t, st, "id").(string)
	h.f.EditServer(id, func(s *client.Server) { at := "2026-11-23T13:00:00Z"; s.InterruptedAt = &at; s.ReservedUntil = &at })
	st, _, d = h.read(r, st)
	noErr(t, d)
	eq(t, attrOf(t, st, "interrupted_at"), "2026-11-23T13:00:00Z", "interrupted")
	eq(t, attrOf(t, st, "reserved_until"), "2026-11-23T13:00:00Z", "reserved")
	imp, d := h.importState(NewServerResource(), id)
	noErr(t, d)
	eq(t, attrOf(t, imp, "launch_mode"), "jupyter", "imported")
}
