package client_test

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/apidly/terraform-provider-apidly/internal/client"
	"github.com/apidly/terraform-provider-apidly/internal/fakeapi"
)

func newClient(t *testing.T, f *fakeapi.Fake) (*client.Client, *[]time.Duration) {
	t.Helper()
	c, err := client.New(client.Options{BaseURL: f.URL(), APIKey: fakeapi.Token, UserAgent: "apidly-terraform/test (terraform/test)"})
	if err != nil {
		t.Fatal(err)
	}
	if !client.IsLoopbackHost(mustHost(t, c.BaseURL())) {
		t.Fatalf("test client must point at loopback, got %s", c.BaseURL())
	}
	var sleeps []time.Duration
	c.Sleep = func(_ context.Context, d time.Duration) error { sleeps = append(sleeps, d); return nil }
	return c, &sleeps
}

func mustHost(t *testing.T, raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatal(err)
	}
	return u.Hostname()
}

func TestHeadersAndAuth(t *testing.T) {
	f := fakeapi.New()
	t.Cleanup(f.Close)
	c, _ := newClient(t, f)
	if _, err := c.ListSSHKeys(context.Background()); err != nil {
		t.Fatal(err)
	}
	r := f.Requests()[0]
	if r.Path != "/ssh-keys" || r.UserAgent != "apidly-terraform/test (terraform/test)" {
		t.Fatalf("unexpected request %+v", r)
	}
	bad, _ := client.New(client.Options{BaseURL: f.URL(), APIKey: "apc_test_wrong"})
	_, err := bad.ListSSHKeys(context.Background())
	e, ok := client.AsAPIError(err)
	if !ok || e.Status != 401 || e.Code != "unauthenticated" || e.RequestID != "req_fake" {
		t.Fatalf("want 401 unauthenticated, got %v", err)
	}
}

func TestRetryAfterIsHonoured(t *testing.T) {
	f := fakeapi.New()
	t.Cleanup(f.Close)
	f.Script(
		&fakeapi.Scripted{Method: "GET", Path: "/plans", Status: 429, Code: "rate_limited", Header: map[string]string{"Retry-After": "7"}},
		// POST /servers is limited per key with retry-after: 60; the wait is honoured in full, never cut short.
		&fakeapi.Scripted{Method: "GET", Path: "/plans", Status: 429, Code: "rate_limited", Header: map[string]string{"retry-after": "60"}},
	)
	c, sleeps := newClient(t, f)
	plans, err := c.ListPlans(context.Background(), nil, 0)
	if err != nil || len(plans) == 0 {
		t.Fatalf("want plans after retries, got %v %v", plans, err)
	}
	if len(*sleeps) != 2 || (*sleeps)[0] != 7*time.Second || (*sleeps)[1] != 60*time.Second {
		t.Fatalf("want sleeps [7s 60s], got %v", *sleeps)
	}
}

func TestRetryAfterLongerThanTheOperationFailsAtOnce(t *testing.T) {
	f := fakeapi.New()
	t.Cleanup(f.Close)
	f.Script(&fakeapi.Scripted{Method: "GET", Path: "/plans", Status: 429, Code: "rate_limited", Message: "Too many requests.", Header: map[string]string{"Retry-After": "600"}, Times: 5})
	c, sleeps := newClient(t, f)
	_, err := c.ListPlans(context.Background(), nil, 0)
	if e, ok := client.AsAPIError(err); !ok || e.Status != 429 || !strings.Contains(e.Message, "asked to wait 10m0s") {
		t.Fatalf("want a 429 naming the wait, got %v", err)
	}
	if len(*sleeps) != 0 || f.Count("GET", "/plans") != 1 {
		t.Fatalf("a wait above the cap must not be slept or cut short: sleeps %v, calls %d", *sleeps, f.Count("GET", "/plans"))
	}

	// Within the cap but beyond the operation's deadline: same.
	f.Script(&fakeapi.Scripted{Method: "GET", Path: "/plans", Status: 429, Code: "rate_limited", Header: map[string]string{"Retry-After": "60"}})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if _, err := c.ListPlans(ctx, nil, 0); !client.HasCode(err, "rate_limited") || len(*sleeps) != 0 {
		t.Fatalf("want rate_limited without sleeping past the deadline, got %v, sleeps %v", err, *sleeps)
	}
}

func TestRetriesStopAfterThreeAttempts(t *testing.T) {
	f := fakeapi.New()
	t.Cleanup(f.Close)
	f.Script(&fakeapi.Scripted{Method: "GET", Path: "/plans", Status: 502, Code: "bad_gateway", Times: 5})
	c, sleeps := newClient(t, f)
	_, err := c.ListPlans(context.Background(), nil, 0)
	if e, ok := client.AsAPIError(err); !ok || e.Status != 502 {
		t.Fatalf("want 502, got %v", err)
	}
	if n := f.Count("GET", "/plans"); n != client.MaxAttempts {
		t.Fatalf("want %d attempts, got %d", client.MaxAttempts, n)
	}
	if len(*sleeps) != 2 || (*sleeps)[0] != time.Second || (*sleeps)[1] != 2*time.Second {
		t.Fatalf("want backoff [1s 2s], got %v", *sleeps)
	}
}

func TestNoCapacityIsNotRetried(t *testing.T) {
	f := fakeapi.New()
	t.Cleanup(f.Close)
	f.Script(&fakeapi.Scripted{Method: "POST", Path: "/servers", Status: 503, Code: "no_capacity", Message: "No machine has room.", Times: 3})
	c, _ := newClient(t, f)
	_, _, err := c.CreateServer(context.Background(), client.CreateServerRequest{PlanID: "plan_small", TemplateID: "tpl_ubuntu", Label: "x", DiskGb: 20}, client.NewIdempotencyKey())
	if !client.HasCode(err, "no_capacity") || f.Count("POST", "/servers") != 1 {
		t.Fatalf("want one no_capacity answer, got %v after %d calls", err, f.Count("POST", "/servers"))
	}
}

func TestPostWithoutKeyIsNotRetried(t *testing.T) {
	f := fakeapi.New()
	t.Cleanup(f.Close)
	f.Script(&fakeapi.Scripted{Method: "POST", Path: "/servers/srv_x/start", Status: 502, Times: 3})
	c, _ := newClient(t, f)
	// A state action is retry-safe (the caller re-checks), so it is resent.
	_, err := c.ServerAction(context.Background(), "srv_x", "start")
	if f.Count("POST", "/servers/srv_x/start") != 3 {
		t.Fatalf("state action should be retried, got %d calls (%v)", f.Count("POST", "/servers/srv_x/start"), err)
	}
	// A plain POST without an idempotency key is not.
	f.Script(&fakeapi.Scripted{Method: "POST", Path: "/deployments/dep_x/cancel", Status: 502, Times: 3})
	_, err = c.Do(context.Background(), client.Request{Method: http.MethodPost, Path: "/deployments/dep_x/cancel"}, nil)
	if err == nil || f.Count("POST", "/deployments/dep_x/cancel") != 1 {
		t.Fatalf("plain POST must not be retried, got %d calls", f.Count("POST", "/deployments/dep_x/cancel"))
	}
}

func TestIdempotencyKeyReusedAcrossRetries(t *testing.T) {
	f := fakeapi.New()
	t.Cleanup(f.Close)
	f.Script(&fakeapi.Scripted{Method: "POST", Path: "/servers", Status: 504})
	f.IdempotencyInProgress = 1
	c, sleeps := newClient(t, f)
	key := client.NewIdempotencyKey()
	out, _, err := c.CreateServer(context.Background(), client.CreateServerRequest{PlanID: "plan_small", TemplateID: "tpl_ubuntu", Label: "x", DiskGb: 20}, key)
	if err != nil || out.Server == nil {
		t.Fatalf("create failed: %v", err)
	}
	var keys []string
	for _, r := range f.Requests() {
		if r.Method == "POST" && r.Path == "/servers" {
			keys = append(keys, r.IdempotencyKey)
		}
	}
	if len(keys) != 3 || keys[0] != key || keys[0] != keys[1] || keys[1] != keys[2] {
		t.Fatalf("want the same key on 3 attempts, got %q", keys)
	}
	if len(*sleeps) != 2 || (*sleeps)[1] != 2*time.Second {
		t.Fatalf("idempotency_in_progress waits 2s, got %v", *sleeps)
	}
	// The same key again replays the first answer: no second server.
	again, _, err := c.CreateServer(context.Background(), client.CreateServerRequest{PlanID: "plan_small", TemplateID: "tpl_ubuntu", Label: "x", DiskGb: 20}, key)
	if err != nil || again.Server.ID != out.Server.ID || f.ServerCount() != 1 {
		t.Fatalf("replay should return the same server, got %v %v (servers %d)", again, err, f.ServerCount())
	}
	// The same key with another body is refused.
	_, _, err = c.CreateServer(context.Background(), client.CreateServerRequest{PlanID: "plan_small", TemplateID: "tpl_ubuntu", Label: "y", DiskGb: 20}, key)
	if !client.HasCode(err, "idempotency_key_reused") {
		t.Fatalf("want 422 idempotency_key_reused, got %v", err)
	}
}

func TestSSHKeyCreateIsResentOnlyAfter429(t *testing.T) {
	f := fakeapi.New()
	t.Cleanup(f.Close)
	f.Script(&fakeapi.Scripted{Method: "POST", Path: "/ssh-keys", Status: 429, Code: "rate_limited", Header: map[string]string{"Retry-After": "1"}})
	c, _ := newClient(t, f)
	if _, err := c.CreateSSHKey(context.Background(), "laptop", "ssh-ed25519 AAAA test"); err != nil {
		t.Fatalf("a 429 is safe to resend: %v", err)
	}
	for _, r := range f.Requests() {
		if r.IdempotencyKey != "" {
			t.Fatal("POST /ssh-keys does not honour Idempotency-Key; none should be sent")
		}
	}
	// A 504 may have added the key: not resent.
	f.Script(&fakeapi.Scripted{Method: "POST", Path: "/ssh-keys", Status: 504, Times: 3})
	before := f.Count("POST", "/ssh-keys")
	if _, err := c.CreateSSHKey(context.Background(), "desk", "ssh-ed25519 BBBB test"); err == nil || f.Count("POST", "/ssh-keys") != before+1 {
		t.Fatalf("a 504 on POST /ssh-keys must not be resent, sent %d", f.Count("POST", "/ssh-keys")-before)
	}
}

func TestPaginationKeepsFilters(t *testing.T) {
	f := fakeapi.New()
	t.Cleanup(f.Close)
	f.PageSize = 1
	c, _ := newClient(t, f)
	plans, err := c.ListPlans(context.Background(), url.Values{"minVramGb": {"1"}}, 0)
	if err != nil || len(plans) != 3 {
		t.Fatalf("want 3 plans over 3 pages, got %d %v", len(plans), err)
	}
	reqs := f.Requests()
	if len(reqs) != 3 {
		t.Fatalf("want 3 page requests, got %d", len(reqs))
	}
	for i, r := range reqs {
		if r.Query.Get("limit") != "200" || r.Query.Get("minVramGb") != "1" {
			t.Fatalf("page %d lost its filters: %v", i, r.Query)
		}
	}
	if reqs[0].Query.Get("cursor") != "" || reqs[1].Query.Get("cursor") != "1" || reqs[2].Query.Get("cursor") != "2" {
		t.Fatalf("cursor not followed: %v %v %v", reqs[0].Query, reqs[1].Query, reqs[2].Query)
	}
	two, _ := c.ListPlans(context.Background(), nil, 2)
	if len(two) != 2 {
		t.Fatalf("max=2 should stop after 2, got %d", len(two))
	}
}

func TestRateLimitSlowsDown(t *testing.T) {
	f := fakeapi.New()
	t.Cleanup(f.Close)
	f.Script(&fakeapi.Scripted{Method: "GET", Path: "/templates", Status: 200, Body: map[string]any{"templates": []any{}, "nextCursor": nil},
		Header: map[string]string{"X-RateLimit-Remaining": "2"}})
	c, sleeps := newClient(t, f)
	if _, err := c.ListTemplates(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	if _, err := c.ListTemplates(context.Background(), nil); err != nil {
		t.Fatal(err)
	}
	if len(*sleeps) != 1 || (*sleeps)[0] != time.Second {
		t.Fatalf("want one 1s slow-down, got %v", *sleeps)
	}
}

func TestErrorDecoding(t *testing.T) {
	f := fakeapi.New()
	t.Cleanup(f.Close)
	c, _ := newClient(t, f)
	_, _, err := c.CreateServer(context.Background(), client.CreateServerRequest{PlanID: "plan_none", TemplateID: "tpl_ubuntu", Label: "x", DiskGb: 20}, client.NewIdempotencyKey())
	e, ok := client.AsAPIError(err)
	if !ok || e.Code != "plan_unavailable" || len(e.Alternatives) != 1 || e.Alternatives[0].PlanID != "plan_small" || e.Method != "POST" || e.Path != "/servers" {
		t.Fatalf("bad decode: %+v", e)
	}
	_, err = c.GetServer(context.Background(), "srv_missing")
	if !client.IsGone(err) || client.IsFeatureUnavailable(err) {
		t.Fatalf("want gone, got %v", err)
	}
	f.Script(&fakeapi.Scripted{Path: "/servers/*", Status: 404, Code: "feature_unavailable"})
	_, err = c.GetServer(context.Background(), "srv_missing")
	if client.IsGone(err) || !client.IsFeatureUnavailable(err) {
		t.Fatalf("feature_unavailable must never count as gone, got %v", err)
	}
}

func TestUnknownPathAnswers500(t *testing.T) {
	f := fakeapi.New()
	t.Cleanup(f.Close)
	c, _ := newClient(t, f)
	err := c.Get(context.Background(), "/billing", nil, nil)
	if !client.HasCode(err, "fake_unknown_path") {
		t.Fatalf("want fake_unknown_path, got %v", err)
	}
}

func TestContextCancelStopsRetries(t *testing.T) {
	f := fakeapi.New()
	t.Cleanup(f.Close)
	f.Script(&fakeapi.Scripted{Method: "GET", Path: "/plans", Status: 503, Times: 5})
	c, _ := newClient(t, f)
	ctx, cancel := context.WithCancel(context.Background())
	c.Sleep = func(context.Context, time.Duration) error { cancel(); return context.Canceled }
	_, err := c.ListPlans(ctx, nil, 0)
	if err == nil || f.Count("GET", "/plans") != 1 {
		t.Fatalf("want stop after cancel, got %v with %d calls", err, f.Count("GET", "/plans"))
	}
	_ = errors.Is(err, context.Canceled)
}

func TestMoney(t *testing.T) {
	cases := map[string]int64{"0": 0, "1": 1_000_000, "1.5": 1_500_000, "0.000001": 1, "1234567.123456": 1_234_567_123_456, "12.30": 12_300_000}
	for in, want := range cases {
		got, err := client.USDToMicros(in)
		if err != nil || got != want {
			t.Errorf("USDToMicros(%q) = %d, %v; want %d", in, got, err, want)
		}
	}
	for _, bad := range []string{"", "-1", "1.1234567", "12345678", "1e3", "abc", ".5"} {
		if _, err := client.USDToMicros(bad); err == nil {
			t.Errorf("USDToMicros(%q) should fail", bad)
		}
	}
	if s := client.MicrosToUSD(12_500_000); s != "12.500000" {
		t.Errorf("MicrosToUSD = %s", s)
	}
	if s := client.MicrosToUSD(-5); s != "-0.000005" {
		t.Errorf("MicrosToUSD(-5) = %s", s)
	}
	if s := client.MicrosToJSONNumber(12_500_000); s != "12.5" {
		t.Errorf("MicrosToJSONNumber = %s", s)
	}
	if s := client.MicrosToJSONNumber(3_000_000); s != "3" {
		t.Errorf("MicrosToJSONNumber = %s", s)
	}
}

func TestBaseURLRules(t *testing.T) {
	ok := []string{"https://apidly.com", "http://127.0.0.1:8080", "http://localhost:3000", "http://[::1]:1"}
	bad := []string{"http://apidly.com", "ftp://x", "not a url", "http://10.0.0.1"}
	for _, u := range ok {
		if err := client.CheckBaseURL(u); err != nil {
			t.Errorf("%s should be accepted: %v", u, err)
		}
	}
	for _, u := range bad {
		if err := client.CheckBaseURL(u); err == nil {
			t.Errorf("%s should be refused", u)
		}
	}
	c, _ := client.New(client.Options{APIKey: "k"})
	if c.BaseURL() != "https://apidly.com/api/v1" {
		t.Errorf("default base = %s", c.BaseURL())
	}
	k := client.NewIdempotencyKey()
	if len(k) != 36 || k[14] != '4' {
		t.Errorf("not a UUIDv4: %s", k)
	}
}
