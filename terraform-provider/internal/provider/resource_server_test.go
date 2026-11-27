package provider

import (
	"strings"
	"testing"

	"github.com/hashicorp/terraform-plugin-framework/path"

	"github.com/apidly/terraform-provider-apidly/internal/client"
	"github.com/apidly/terraform-provider-apidly/internal/fakeapi"
)

func baseServer(extra map[string]any) map[string]any {
	cfg := map[string]any{"label": "trainer", "plan_id": "plan_small", "template_id": "tpl_pytorch", "disk_gb": 40}
	for k, v := range extra {
		cfg[k] = v
	}
	return cfg
}

func TestServerCreateWaitsForRunning(t *testing.T) {
	h := newHarness(t)
	h.f.StartPolls = 3
	h.f.DefaultSSHKeyIDs = []string{"key_default"}
	h.f.DefaultAutomation = map[string]any{"idle": map[string]any{"thresholdPct": 5, "minutes": 30}}
	st, d := h.create(NewServerResource(), baseServer(map[string]any{"env": map[string]string{"HF_TOKEN": "secret:HF"}, "tags": []string{"team:ml"}}))
	noErr(t, d)
	eq(t, attrOf(t, st, "status"), "running", "status")
	eq(t, attrOf(t, st, "power_state"), "running", "power_state")
	eq(t, strs(t, st, "ssh_key_ids"), []string{"key_default"}, "default ssh keys read back")
	if !strings.Contains(attrOf(t, st, "connection_info").(string), "203.0.113.10") {
		t.Fatalf("connection: %v", attrOf(t, st, "connection_info"))
	}
	eq(t, attrOf(t, st, "hourly_price_micros"), "300000", "hourly price")
	eq(t, attrOf(t, st, "allow_self_stop"), false, "allow_self_stop")
	eq(t, mapKeys(t, st, "env"), map[string]string{"HF_TOKEN": "secret:HF"}, "env kept as configured")

	body := lastBody(t, h.f, "POST", "/servers")
	if _, ok := body["sshKeyIds"]; ok {
		t.Fatalf("ssh_key_ids left out must not be sent (organization defaults apply): %v", body)
	}
	if _, ok := body["automation"]; ok {
		t.Fatalf("automation left out must not be sent: %v", body)
	}
	for _, r := range h.f.Requests() {
		if r.Method == "POST" && r.Path == "/servers" && r.IdempotencyKey == "" {
			t.Fatal("POST /servers without Idempotency-Key")
		}
	}
}

func TestServerCreateNoWait(t *testing.T) {
	h := newHarness(t)
	h.f.StartPolls = 50
	st, d := h.create(NewServerResource(), baseServer(map[string]any{"wait_for_running": false}))
	noErr(t, d)
	eq(t, attrOf(t, st, "status"), "provisioning", "status")
	eq(t, attrOf(t, st, "power_state"), "running", "provisioning folds to running")
}

func TestServerCreateStopped(t *testing.T) {
	h := newHarness(t)
	h.f.StartPolls, h.f.StopPolls = 1, 2
	st, d := h.create(NewServerResource(), baseServer(map[string]any{"power_state": "stopped"}))
	noErr(t, d)
	eq(t, attrOf(t, st, "status"), "stopped", "status")
	eq(t, h.f.Count("POST", "/servers/*"), 1, "one stop call")
}

func TestServerOptOutsAreSent(t *testing.T) {
	h := newHarness(t)
	h.f.DefaultSSHKeyIDs = []string{"key_default"}
	h.f.DefaultAutomation = map[string]any{"maxRuntimeHours": 8}
	empty := map[string]any{}
	st, d := h.create(NewServerResource(), baseServer(map[string]any{"ssh_key_ids": []string{}, "automation": empty}))
	noErr(t, d)
	body := lastBody(t, h.f, "POST", "/servers")
	if ids, ok := body["sshKeyIds"].([]any); !ok || len(ids) != 0 {
		t.Fatalf("ssh_key_ids = [] must be sent as []: %v", body["sshKeyIds"])
	}
	if a, ok := body["automation"].(map[string]any); !ok || len(a) != 0 {
		t.Fatalf("automation = {} must be sent as {}: %v", body["automation"])
	}
	eq(t, strs(t, st, "ssh_key_ids"), []string{}, "no keys")
}

func TestServerPowerStateLeftOutNeverStartsOrStops(t *testing.T) {
	h := newHarness(t)
	r := NewServerResource()
	st, d := h.create(r, baseServer(nil))
	noErr(t, d)
	id := attrOf(t, st, "id").(string)

	// An automatic stop happens outside Terraform.
	h.f.SetServerStatus(id, "stopped", nil)
	st, gone, d := h.read(r, st)
	noErr(t, d)
	if gone {
		t.Fatal("stopped server must stay in state")
	}
	eq(t, attrOf(t, st, "power_state"), "stopped", "power_state reads the stop")

	// An unrelated change is applied: the server must not be started.
	st, d = h.update(r, st, baseServer(map[string]any{"label": "renamed"}))
	noErr(t, d)
	eq(t, h.f.Count("POST", "/servers/"+id+"/start"), 0, "start calls")
	srv, _ := h.f.Server(id)
	eq(t, srv.Status, "stopped", "server still stopped")
	eq(t, srv.Label, "renamed", "label patched")
	eq(t, attrOf(t, st, "power_state"), "stopped", "power_state")
}

func TestServerPowerStateSetStartsAndStops(t *testing.T) {
	h := newHarness(t)
	h.f.StartPolls, h.f.StopPolls = 2, 2
	r := NewServerResource()
	st, d := h.create(r, baseServer(nil))
	noErr(t, d)
	id := attrOf(t, st, "id").(string)

	st, d = h.update(r, st, baseServer(map[string]any{"power_state": "stopped"}))
	noErr(t, d)
	srv, _ := h.f.Server(id)
	eq(t, srv.Status, "stopped", "stopped by apply")

	st, d = h.update(r, st, baseServer(map[string]any{"power_state": "running"}))
	noErr(t, d)
	srv, _ = h.f.Server(id)
	eq(t, srv.Status, "running", "started by apply")
	eq(t, attrOf(t, st, "power_state"), "running", "power_state")
}

func TestServerStartErrors(t *testing.T) {
	h := newHarness(t)
	r := NewServerResource()
	st, d := h.create(r, baseServer(nil))
	noErr(t, d)
	id := attrOf(t, st, "id").(string)
	reason := "rental_ended"
	h.f.SetServerStatus(id, "stopped", &reason)
	_, d = h.update(r, st, baseServer(map[string]any{"power_state": "running"}))
	wantErr(t, d, "no longer available", "terraform apply -replace=apidly_server.")

	h.f.SetServerStatus(id, "stopped", nil)
	h.f.Script(&fakeapi.Scripted{Method: "POST", Path: "/servers/" + id + "/start", Status: 402, Code: "insufficient_balance", Message: "Not enough balance."})
	_, d = h.update(r, st, baseServer(map[string]any{"power_state": "running"}))
	wantErr(t, d, "Add credit in the console")
}

func TestServerErrorStatusKeepsPowerState(t *testing.T) {
	h := newHarness(t)
	r := NewServerResource()
	st, d := h.create(r, baseServer(nil))
	noErr(t, d)
	id := attrOf(t, st, "id").(string)
	h.f.SetServerStatus(id, "error", nil)
	st, gone, d := h.read(r, st)
	noErr(t, d)
	if gone || d.WarningsCount() == 0 {
		t.Fatalf("want a warning and the server kept; gone=%v %s", gone, diagText(d))
	}
	eq(t, attrOf(t, st, "power_state"), "running", "power_state kept")
	eq(t, attrOf(t, st, "status"), "error", "status shows the truth")
}

func TestServerGoneAndFeatureUnavailable(t *testing.T) {
	h := newHarness(t)
	r := NewServerResource()
	st, d := h.create(r, baseServer(nil))
	noErr(t, d)
	id := attrOf(t, st, "id").(string)

	// 404 feature_unavailable: error, state kept.
	h.f.Script(&fakeapi.Scripted{Method: "GET", Path: "/servers/" + id, Status: 404, Code: "feature_unavailable", Message: "Switched off."})
	kept, gone, d := h.read(r, st)
	wantErr(t, d, "switched off for your account", "Nothing was removed from the Terraform state")
	if gone || kept.Raw.IsNull() {
		t.Fatal("feature_unavailable must never remove the server from state")
	}

	// 404 not_found: removed.
	h.f.Script(&fakeapi.Scripted{Method: "GET", Path: "/servers/" + id, Status: 404, Code: "not_found"})
	_, gone, d = h.read(r, st)
	noErr(t, d)
	if !gone {
		t.Fatal("not_found must remove from state")
	}

	// destroyed: removed.
	h.f.SetServerStatus(id, "destroyed", nil)
	_, gone, d = h.read(r, st)
	noErr(t, d)
	if !gone {
		t.Fatal("destroyed must remove from state")
	}
}

func TestServerReview202Approved(t *testing.T) {
	h := newHarness(t)
	h.f.ReviewServers = true
	h.f.ApproveAfterPolls = 3
	st, d := h.create(NewServerResource(), baseServer(nil))
	noErr(t, d)
	dep, _ := h.f.Deployment(attrOf(t, st, "deployment_id").(string))
	eq(t, dep.Status, "active", "deployment active")
	eq(t, attrOf(t, st, "id"), *dep.ServerID, "server id from serverId")
	eq(t, h.f.Count("GET", "/servers"), 0, "no list workaround")
}

func TestServerReviewTimeoutCancels(t *testing.T) {
	h := newHarness(t)
	h.f.ReviewServers = true
	st, d := h.create(NewServerResource(), baseServer(map[string]any{"timeouts": map[string]any{"create": "30ms"}}))
	wantErr(t, d, "was not approved in time", "cancelled it")
	if !st.Raw.IsNull() {
		t.Fatal("nothing may be saved while the request is under review")
	}
	eq(t, h.f.Count("POST", "/deployments/dep_0001/cancel"), 1, "cancel sent")
	dep, _ := h.f.Deployment("dep_0001")
	eq(t, dep.Status, "cancelled", "request cancelled")
	eq(t, h.f.ServerCount(), 0, "no server")
}

func TestServerReviewRejected(t *testing.T) {
	h := newHarness(t)
	h.f.ReviewServers, h.f.ApproveAfterPolls, h.f.RejectOnApproval = true, 1, true
	st, d := h.create(NewServerResource(), baseServer(nil))
	wantErr(t, d, "ended rejected", "Nothing was added")
	if !st.Raw.IsNull() {
		t.Fatal("rejected request must leave no state")
	}
}

func TestServerFailedDeploymentReason(t *testing.T) {
	h := newHarness(t)
	h.f.ReviewServers = true
	r := NewServerResource()
	h.f.Script(&fakeapi.Scripted{Method: "GET", Path: "/deployments/dep_0001", Status: 200, Body: map[string]any{"deployment": map[string]any{
		"id": "dep_0001", "status": "failed", "reason": "provider_error", "createdAt": "2026-11-23T12:00:00Z",
		"alternatives": []map[string]any{{"planId": "plan_big", "name": "Big", "hourlyPriceMicros": "2000000", "hourlyPriceUsd": "2.000000", "withinAgreed": false}},
	}}})
	_, d := h.create(r, baseServer(nil))
	wantErr(t, d, "the host could not start it", "plan_big")
}

func TestServerPlanUnavailable(t *testing.T) {
	h := newHarness(t)
	_, d := h.create(NewServerResource(), baseServer(map[string]any{"plan_id": "plan_none"}))
	text := wantErr(t, d, "out of stock", `plan_id = "plan_small"`)
	if !strings.Contains(text, "(at plan_id)") {
		t.Fatalf("plan_unavailable should be on plan_id: %s", text)
	}
}

func TestServerInsufficientBalanceAndScope(t *testing.T) {
	h := newHarness(t)
	h.f.Script(&fakeapi.Scripted{Method: "POST", Path: "/servers", Status: 402, Code: "insufficient_balance", Message: "x"})
	_, d := h.create(NewServerResource(), baseServer(nil))
	wantErr(t, d, "Your balance does not cover this", "Nothing was created")
	h.f.Script(&fakeapi.Scripted{Method: "POST", Path: "/servers", Status: 403, Code: "insufficient_scope", Message: "x"})
	_, d = h.create(NewServerResource(), baseServer(nil))
	wantErr(t, d, `"servers" scope`)
	h.f.Script(&fakeapi.Scripted{Method: "POST", Path: "/servers", Status: 404, Code: "feature_unavailable", Message: "x"})
	_, d = h.create(NewServerResource(), baseServer(map[string]any{"pricing": "interruptible"}))
	wantErr(t, d, "switched off for your account")
}

func TestServerOwnerDebtKeyLimitAndNoCapacity(t *testing.T) {
	h := newHarness(t)
	h.f.Script(&fakeapi.Scripted{Method: "POST", Path: "/servers", Status: 402, Code: "owner_debt_elsewhere", Message: "x"})
	_, d := h.create(NewServerResource(), baseServer(nil))
	text := wantErr(t, d, "unpaid balance on another organization", "Nothing was created")
	if strings.Contains(text, "Your balance does not cover this") {
		t.Fatalf("owner debt must not read as a low balance: %s", text)
	}
	h.f.Script(&fakeapi.Scripted{Method: "POST", Path: "/servers", Status: 403, Code: "key_limit_reached", Message: "x"})
	_, d = h.create(NewServerResource(), baseServer(nil))
	wantErr(t, d, "monthly spending limit", "volumes")
	h.f.Script(&fakeapi.Scripted{Method: "POST", Path: "/servers", Status: 503, Code: "no_capacity", Message: "x"})
	_, d = h.create(NewServerResource(), baseServer(nil))
	wantErr(t, d, "No machine has room", "another plan")
}

func TestServerFieldErrorsMapToAttributes(t *testing.T) {
	h := newHarness(t)
	h.f.Script(&fakeapi.Scripted{Method: "POST", Path: "/servers", Status: 400, Body: map[string]any{"error": map[string]any{
		"code": "invalid_body", "message": "Some fields are not valid.", "requestId": "req_1",
		"fields": []map[string]string{{"path": "env.HF_TOKEN", "message": "Too long."}, {"path": "sshKeyIds[0]", "message": "Unknown key."}},
	}}})
	_, d := h.create(NewServerResource(), baseServer(nil))
	text := wantErr(t, d, "Too long.", "Unknown key.", "Request id: req_1")
	if !strings.Contains(text, `(at env["HF_TOKEN"])`) || !strings.Contains(text, "(at ssh_key_ids)") {
		t.Fatalf("field paths not converted: %s", text)
	}
}

func TestAPIPathConversion(t *testing.T) {
	cases := map[string]path.Path{
		"diskGb":                  path.Root("disk_gb"),
		"env.HF_TOKEN":            path.Root("env").AtMapKey("HF_TOKEN"),
		"sshKeyIds[0]":            path.Root("ssh_key_ids"),
		"constraints.minRamGb":    path.Root("constraints").AtName("min_ram_gb"),
		"automation.idle.minutes": path.Root("automation").AtName("idle").AtName("minutes"),
	}
	for in, want := range cases {
		if got := apiPathToTF(in); !got.Equal(want) {
			t.Errorf("%s -> %s, want %s", in, got, want)
		}
	}
}

func TestServerMaxHourlyGuard(t *testing.T) {
	h := newHarness(t)
	// plan_small: 0.30/h compute + 40 GB x 100 micros = 0.304/h.
	_, d := h.create(NewServerResource(), baseServer(map[string]any{"max_hourly_usd": "0.30"}))
	wantErr(t, d, "costs more than max_hourly_usd", "0.304000", "Nothing was sent")
	eq(t, h.f.Count("POST", "/servers"), 0, "nothing sent")
	_, d = h.create(NewServerResource(), baseServer(map[string]any{"max_hourly_usd": "0.304"}))
	noErr(t, d)
}

func TestServerDriftEnvAndKeys(t *testing.T) {
	h := newHarness(t)
	h.f.SSHKeysLive = true
	k1 := h.f.AddSSHKey("a", "ssh-ed25519 AAAA a")
	k2 := h.f.AddSSHKey("b", "ssh-ed25519 AAAA b")
	r := NewServerResource()
	st, d := h.create(r, baseServer(map[string]any{"env": map[string]string{"A": "1"}, "ssh_key_ids": []string{k1}}))
	noErr(t, d)
	eq(t, strs(t, st, "ssh_key_ids"), []string{k1}, "keys")
	id := attrOf(t, st, "id").(string)
	h.f.SetServerKeys(id, []string{k1, k2})
	h.f.SetDeploymentEnvKeys(attrOf(t, st, "deployment_id").(string), []string{"A", "B"})
	st, _, d = h.read(r, st)
	noErr(t, d)
	if got := strs(t, st, "ssh_key_ids"); len(got) != 2 {
		t.Fatalf("key drift not seen: %v", got)
	}
	env := mapKeys(t, st, "env")
	if env["A"] != "1" || env["B"] == "" || len(env) != 2 {
		t.Fatalf("env drift not seen on key names: %v", env)
	}
}

func TestServerUpdateInPlace(t *testing.T) {
	h := newHarness(t)
	r := NewServerResource()
	st, d := h.create(r, baseServer(map[string]any{"note": "first", "tags": []string{"a"},
		"automation": map[string]any{"max_runtime_hours": 4.0}}))
	noErr(t, d)
	id := attrOf(t, st, "id").(string)
	st, d = h.update(r, st, baseServer(map[string]any{"tags": []string{"a", "b"}, "keep_on_start_error": true,
		"automation": map[string]any{"max_runtime_hours": 4.0, "spend_cap_cents": 500, "idle": nil, "stop_at": nil, "destroy_at": nil, "schedule": nil}}))
	noErr(t, d)
	patch := lastBody(t, h.f, "PATCH", "/servers/"+id)
	if v, ok := patch["note"]; !ok || v != nil {
		t.Fatalf("removing note must send null: %v", patch)
	}
	if _, ok := patch["label"]; ok {
		t.Fatalf("unchanged label sent: %v", patch)
	}
	put := lastBody(t, h.f, "PUT", "/servers/"+id+"/automation")
	if put["spendCapCents"] != float64(500) || len(put) != 1 {
		t.Fatalf("PUT should carry only the changed rule: %v", put)
	}
	srv, _ := h.f.Server(id)
	eq(t, srv.KeepOnStartError, true, "keep_on_start_error")
	eq(t, len(srv.Tags), 2, "tags")
	rules := h.f.ServerAutomation(id)
	if rules.SpendCapCents == nil || *rules.SpendCapCents != 500 || rules.MaxRuntimeHours == nil {
		t.Fatalf("rules: %+v", rules)
	}
}

func TestServerDelete(t *testing.T) {
	h := newHarness(t)
	h.f.StartPolls = 100
	r := NewServerResource()
	st, d := h.create(r, baseServer(map[string]any{"wait_for_running": false}))
	noErr(t, d)
	id := attrOf(t, st, "id").(string)
	// While provisioning the API answers 409 invalid_state; the provider retries until it can delete.
	h.f.Script(&fakeapi.Scripted{Method: "DELETE", Path: "/servers/" + id, Status: 409, Code: "invalid_state", Times: 2})
	noErr(t, h.delete(r, st))
	srv, _ := h.f.Server(id)
	eq(t, srv.Status, "destroyed", "destroyed")
	// A second delete (already destroyed: 409 invalid_state) counts as done.
	noErr(t, h.delete(r, st))
	// Gone entirely: done.
	h.f.Script(&fakeapi.Scripted{Method: "DELETE", Path: "/servers/" + id, Status: 404, Code: "not_found"})
	noErr(t, h.delete(r, st))
}

func TestServerImportRecoversRequested(t *testing.T) {
	h := newHarness(t)
	r := NewServerResource()
	st, d := h.create(r, baseServer(map[string]any{
		"constraints":       map[string]any{"region": "eu", "min_ram_gb": 64},
		"fallback_plan_ids": []string{"plan_big"},
		"allow_self_stop":   true,
		"web_terminal":      true,
		"env":               map[string]string{"A": "1"},
	}))
	noErr(t, d)
	id := attrOf(t, st, "id").(string)
	imp, d := h.importState(NewServerResource(), id)
	noErr(t, d)
	for _, name := range []string{"label", "plan_id", "template_id", "disk_gb", "pricing", "allow_self_stop", "web_terminal", "power_state", "deployment_id", "wait_for_running"} {
		eq(t, attrOf(t, imp, name), attrOf(t, st, name), name)
	}
	eq(t, strs(t, imp, "fallback_plan_ids"), []string{"plan_big"}, "fallback_plan_ids")
	if attrOf(t, imp, "constraints") == nil {
		t.Fatal("constraints should be imported from requested")
	}
	eq(t, attrOf(t, imp, "env"), nil, "env values cannot be imported")
}

func TestFoldPowerState(t *testing.T) {
	for status, want := range map[string]string{
		"provisioning": "running", "starting": "running", "running": "running", "restarting": "running",
		"stopping": "stopped", "stopped": "stopped", "interrupted": "stopped",
		"error": "", "suspended": "", "destroyed": "",
	} {
		got, _ := foldPowerState(status)
		eq(t, got, want, status)
	}
}

func TestEnvAfterDrift(t *testing.T) {
	same, drift := envAfterDrift(map[string]string{"A": "1"}, []string{"A"})
	if drift || same["A"] != "1" {
		t.Fatal("no drift expected")
	}
	next, drift := envAfterDrift(map[string]string{"A": "1", "B": "2"}, []string{"A", "C"})
	if !drift || next["A"] != "1" || next["C"] == "" || len(next) != 2 {
		t.Fatalf("drift: %v", next)
	}
	_ = client.MicrosToUSD
}
