// Package fakeapi is an in-process stub of the Apidly Cloud public API (/api/v1) used by every provider test.
//
// It implements only the paths the provider calls, keeps state in memory and follows the API's documented rules:
// bearer token, error envelope, cursor pagination, Idempotency-Key replay (POST /servers, /volumes, /endpoints only,
// as the API does), the request lifecycle (pending_approval -> approved -> provisioning -> active, or
// rejected/failed/cancelled), server power states, volume attachment and release, 402 when the balance is short,
// 409 conflicts and 429 with retry-after. Every answer is recorded, and CheckOpenAPI (openapi.go) checks the recorded
// exchanges against the OpenAPI snapshot, so the stub cannot drift from the published contract unnoticed. Any path
// it does not know answers 500, so a test can never fall through to a real host.
package fakeapi

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/apidly/terraform-provider-apidly/internal/client"
)

// Token is the API key every fake accepts.
const Token = "apc_test_fake0000000000000000"

// AppPassword is the app sign-in secret inside a running server's connection details.
const AppPassword = "fake-app-password-not-real-7f3a"

// Recorded is one request the fake received.
type Recorded struct {
	Method         string
	Path           string
	Query          url.Values
	IdempotencyKey string
	Body           map[string]any
	UserAgent      string
	// Status and Response are the answer the stub sent.
	Status   int
	Response []byte
	// Scripted is true when a Script entry forced the answer.
	Scripted bool
}

// Scripted forces answers for matching requests before normal handling.
type Scripted struct {
	Method  string // "" matches any method
	Path    string // exact path after /api/v1, or a prefix ending in "*"
	Times   int    // how many requests it answers (0 = 1)
	Status  int
	Code    string
	Message string
	Header  map[string]string
	Body    any // full body; when nil an error envelope is built from Code and Message
	used    int
}

type idemEntry struct {
	hash   string
	status int
	body   []byte
}

type serverState struct {
	server     client.Server
	target     string
	pollsLeft  int
	deleted    bool
	volumeID   string
	automation client.AutomationRules
	keyIDs     []string
}

type deploymentState struct {
	dep        client.Deployment
	request    client.CreateServerRequest
	polls      int
	automation map[string]any
	launchLeft int // GETs left in approved/provisioning before the server exists
}

type endpointState struct {
	ep          client.Endpoint
	deleted     bool
	deletePolls int
}

// Fake is the fake API.
type Fake struct {
	srv *httptest.Server
	mu  sync.Mutex

	// Knobs. Set them before the calls they affect.
	ReviewServers         bool              // POST /servers answers 202 pending_approval
	ApproveAfterPolls     int               // with ReviewServers: GET /deployments/{id} approves after this many polls (0 = never)
	RejectOnApproval      bool              // the approval step rejects instead
	StartPolls            int               // GETs a server stays provisioning/starting before running
	StopPolls             int               // GETs a server stays stopping before stopped
	PageSize              int               // caps list pages (0 = the request's limit)
	SSHKeysLive           bool              // GET /servers/{id}/ssh-keys answers live=true
	FeatureOff            map[string]bool   // "endpoints", "interruptible", "servers" (GET only), "auto_extend"
	DefaultAutomation     map[string]any    // organization default rules applied when POST /servers has no automation
	DefaultSSHKeyIDs      []string          // organization default keys
	VolumePriceChanges    int               // POST /volumes answers 409 price_changed this many times
	EndpointDryRunMicros  string            // maxHourlyMicros for ?dryRun=1
	PlanPrices            map[string]string // plan id -> hourly micros override
	LaunchPolls           int               // GETs of an approved request spent in approved/provisioning before its server exists
	LaunchOnFallback      bool              // a request with fallbackPlanIds starts on the first fallback plan
	VolumeReleasePolls    int               // volume calls before a destroyed server's volume is released (available again)
	IdempotencyInProgress int               // a keyed create answers 409 idempotency_in_progress this many times first
	Balance               *int64            // micros; nil = unlimited. Creates and starts that need more answer 402
	QuoteWithoutBilling   bool              // POST /servers?dryRun=1 answers as for a key without billing.view (no balance fields)

	requests    []Recorded
	scripts     []*Scripted
	idem        map[string]idemEntry
	keys        map[string]*client.SSHKey
	keyOrder    []string
	servers     map[string]*serverState
	deployments map[string]*deploymentState
	volumes     map[string]*client.Volume
	endpoints   map[string]*endpointState
	plans       []client.Plan
	templates   []client.Template
	// own templates referenced by a server or request (DELETE hides them instead), and the hidden ones
	referencedTemplates map[string]bool
	hiddenTemplates     map[string]bool
	seq                 int
	releasing           map[string]int // volume id -> calls left before release
}

// New starts a fake on 127.0.0.1 with a small catalogue. Close it with t.Cleanup(f.Close).
func New() *Fake {
	f := &Fake{
		idem:        map[string]idemEntry{},
		keys:        map[string]*client.SSHKey{},
		servers:     map[string]*serverState{},
		deployments: map[string]*deploymentState{},
		volumes:     map[string]*client.Volume{},
		endpoints:   map[string]*endpointState{},
		FeatureOff:  map[string]bool{},
		PlanPrices:  map[string]string{},
		releasing:   map[string]int{},

		referencedTemplates: map[string]bool{},
		hiddenTemplates:     map[string]bool{},
	}
	interruptible := "150000"
	perf := 42.0
	f.plans = []client.Plan{
		{ID: "plan_small", Slug: "small-24", Name: "Small 24 GB", GPUModel: "Test GPU 24", GPUCount: 1, VRAMGb: 24, VCPUs: 8, RAMGb: 32, DiskGb: 20,
			HourlyPriceMicros: "300000", HourlyPriceUsd: "0.300000", StorageHourlyMicrosPerGb: "100", StorageHourlyUsdPerGb: "0.000100",
			InterruptibleHourlyPriceMicros: &interruptible, Tier: "standard", Availability: "available", Perf: &perf},
		{ID: "plan_big", Slug: "big-80", Name: "Big 80 GB", GPUModel: "Test GPU 80", GPUCount: 1, VRAMGb: 80, VCPUs: 16, RAMGb: 128, DiskGb: 50,
			HourlyPriceMicros: "2000000", HourlyPriceUsd: "2.000000", StorageHourlyMicrosPerGb: "100", StorageHourlyUsdPerGb: "0.000100",
			Tier: "performance", Availability: "limited"},
		{ID: "plan_none", Slug: "none-48", Name: "Gone 48 GB", GPUModel: "Test GPU 48", GPUCount: 1, VRAMGb: 48, VCPUs: 8, RAMGb: 64, DiskGb: 20,
			HourlyPriceMicros: "900000", HourlyPriceUsd: "0.900000", StorageHourlyMicrosPerGb: "100", StorageHourlyUsdPerGb: "0.000100",
			Tier: "standard", Availability: "unavailable"},
	}
	appPort := int64(8888)
	f.templates = []client.Template{
		{ID: "tpl_pytorch", Slug: "pytorch", Name: "PyTorch", Category: "notebook", Image: "example/pytorch:latest", LaunchMode: "jupyter",
			Env: map[string]string{"JUPYTER_TOKEN": ""}, Ports: []client.TemplatePort{{Port: 8888, Protocol: "tcp", Label: "Jupyter"}},
			AppPort: &appPort, DefaultDiskGb: 40, MinVRAMGb: 8, Constraints: json.RawMessage(`{"minRamGb":16}`)},
		{ID: "tpl_ubuntu", Slug: "ubuntu", Name: "Ubuntu", Category: "base", Image: "example/ubuntu:24.04", LaunchMode: "ssh",
			DefaultDiskGb: 20, Constraints: json.RawMessage(`{}`)},
		// The organization's own template (custom: true), for the `source` filter.
		{ID: "tpl_own_chat", Slug: "", Name: "Team chat server", Category: "llm", Image: "example/chat:1.2", LaunchMode: "app",
			DefaultDiskGb: 60, MinVRAMGb: 48, Constraints: json.RawMessage(`{}`), Custom: true},
	}
	f.srv = httptest.NewServer(http.HandlerFunc(f.handle))
	return f
}

// URL is the fake's base URL (without /api/v1), e.g. http://127.0.0.1:PORT.
func (f *Fake) URL() string { return f.srv.URL }

// Close stops the fake.
func (f *Fake) Close() { f.srv.Close() }

// Script adds forced answers.
func (f *Fake) Script(s ...*Scripted) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.scripts = append(f.scripts, s...)
}

// ClearScripts drops every forced answer not used yet.
func (f *Fake) ClearScripts() {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.scripts = nil
}

// Do sends one authenticated request to the stub (tests that drive it without the client).
func (f *Fake) Do(method, pathAndQuery, body string) error {
	req, err := http.NewRequest(method, f.srv.URL+"/api/v1"+pathAndQuery, strings.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", "Bearer "+Token)
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := f.srv.Client().Do(req)
	if err != nil {
		return err
	}
	_, _ = io.Copy(io.Discard, resp.Body)
	return resp.Body.Close()
}

// VolumeCount is the number of volumes that exist.
func (f *Fake) VolumeCount() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.volumes)
}

// Requests returns a copy of every request so far.
func (f *Fake) Requests() []Recorded {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]Recorded(nil), f.requests...)
}

// Count returns how many requests matched method and path (path may end in "*").
func (f *Fake) Count(method, path string) int {
	n := 0
	for _, r := range f.Requests() {
		if (method == "" || r.Method == method) && pathMatch(path, r.Path) {
			n++
		}
	}
	return n
}

func pathMatch(pattern, p string) bool {
	if strings.HasSuffix(pattern, "*") {
		return strings.HasPrefix(p, strings.TrimSuffix(pattern, "*"))
	}
	return pattern == p
}

func (f *Fake) nextID(prefix string) string {
	f.seq++
	return fmt.Sprintf("%s_%04d", prefix, f.seq)
}

func now() string { return time.Date(2026, 11, 23, 12, 0, 0, 0, time.UTC).Format(time.RFC3339) }

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

func errBody(code, message string) map[string]any {
	return map[string]any{"error": map[string]any{
		"code": code, "message": message, "requestId": "req_fake", "docsUrl": "https://apidly.com/docs/api/errors",
	}}
}

func writeErr(w http.ResponseWriter, status int, code, message string) {
	writeJSON(w, status, errBody(code, message))
}

func (f *Fake) handle(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	p := strings.TrimPrefix(r.URL.Path, "/api/v1")
	rec := Recorded{Method: r.Method, Path: p, Query: r.URL.Query(), IdempotencyKey: r.Header.Get("Idempotency-Key"), UserAgent: r.UserAgent()}
	rw := &recorder{ResponseWriter: w}
	w = rw
	f.mu.Lock()
	defer f.mu.Unlock()
	defer func() {
		rec.Status, rec.Response = rw.status, rw.buf
		f.requests = append(f.requests, rec)
	}()
	w.Header().Set("X-Request-Id", "req_fake")

	var body map[string]any
	if len(raw) > 0 {
		if err := json.Unmarshal(raw, &body); err != nil {
			writeErr(w, 400, "invalid_json", "The body is not JSON.")
			return
		}
	}
	rec.Body = body

	if !strings.HasPrefix(r.URL.Path, "/api/v1/") {
		writeErr(w, 500, "fake_unknown_path", "fakeapi: unknown path "+r.URL.Path)
		return
	}
	if r.Header.Get("Authorization") != "Bearer "+Token {
		writeErr(w, 401, "unauthenticated", "The API key is missing, unknown, revoked or expired.")
		return
	}
	for _, s := range f.scripts {
		times := s.Times
		if times == 0 {
			times = 1
		}
		if s.used >= times || (s.Method != "" && s.Method != r.Method) || !pathMatch(s.Path, p) {
			continue
		}
		s.used++
		rec.Scripted = true
		for k, v := range s.Header {
			w.Header().Set(k, v)
		}
		if s.Body != nil {
			writeJSON(w, s.Status, s.Body)
		} else {
			writeErr(w, s.Status, s.Code, s.Message)
		}
		return
	}

	// Idempotency-Key, as lib/api/v1/idempotency.ts: only these creates honour it; without the header the request just
	// runs; a malformed key is refused; the same key with another body is 422; only 2xx answers are stored.
	// A dry run (?dryRun=1 on /servers or /endpoints) answers before the idempotency step, so the header is ignored.
	keyed := r.Method == http.MethodPost && (p == "/volumes" || p == "/templates" || ((p == "/servers" || p == "/endpoints") && r.URL.Query().Get("dryRun") == ""))
	if keyed && r.Header.Get("Idempotency-Key") != "" {
		key := rec.IdempotencyKey
		if !idemKeyRE.MatchString(key) {
			writeErr(w, 400, "invalid_idempotency_key", "Idempotency-Key must be 1 to 128 printable characters without spaces. Send a UUID.")
			return
		}
		canon, _ := json.Marshal(body) // map keys sorted: the same canonical form as the API's hash
		sum := sha256.Sum256(append([]byte(r.Method+" "+p+"\n"), canon...))
		h := hex.EncodeToString(sum[:])
		if prev, ok := f.idem[p+" "+key]; ok {
			if prev.hash != h {
				writeErr(w, 422, "idempotency_key_reused", "This Idempotency-Key was already used with a different request. Send a new key for a new request.")
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.Header().Set("Idempotent-Replayed", "true")
			w.WriteHeader(prev.status)
			_, _ = w.Write(prev.body)
			return
		}
		if f.IdempotencyInProgress > 0 {
			f.IdempotencyInProgress--
			writeErr(w, 409, "idempotency_in_progress", "A request with this Idempotency-Key is still running. Retry shortly.")
			return
		}
		before := len(rw.buf)
		f.route(w, r, p, body)
		if rw.status >= 200 && rw.status < 300 {
			f.idem[p+" "+key] = idemEntry{hash: h, status: rw.status, body: append([]byte(nil), rw.buf[before:]...)}
		}
		return
	}
	f.route(w, r, p, body)
}

var idemKeyRE = regexp.MustCompile(`^[\x21-\x7e]{1,128}$`)

// CreatesWithoutKey counts POST /servers, /volumes, /endpoints and /templates creates sent without an Idempotency-Key.
func (f *Fake) CreatesWithoutKey() int {
	n := 0
	for _, r := range f.Requests() {
		if r.Method == http.MethodPost && r.IdempotencyKey == "" && (r.Path == "/volumes" || r.Path == "/templates" || ((r.Path == "/servers" || r.Path == "/endpoints") && r.Query.Get("dryRun") == "")) {
			n++
		}
	}
	return n
}

// SetBalance limits the organization's balance (micros). Creates and starts that need more answer 402.
func (f *Fake) SetBalance(micros int64) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Balance = &micros
}

// affords reports whether the balance covers micros.
func (f *Fake) affords(micros int64) bool { return f.Balance == nil || *f.Balance >= micros }

func writeInsufficient(w http.ResponseWriter, what string) {
	writeErr(w, 402, "insufficient_balance", "Your balance does not cover "+what+". Add credit, then try again.")
}

type recorder struct {
	http.ResponseWriter
	status int
	buf    []byte
}

func (r *recorder) WriteHeader(s int) {
	if r.status == 0 {
		r.status = s
	}
	r.ResponseWriter.WriteHeader(s)
}
func (r *recorder) Write(b []byte) (int, error) {
	if r.status == 0 {
		r.status = 200
	}
	r.buf = append(r.buf, b...)
	return r.ResponseWriter.Write(b)
}

func (f *Fake) route(w http.ResponseWriter, r *http.Request, p string, body map[string]any) {
	seg := strings.Split(strings.Trim(p, "/"), "/")
	m := r.Method
	switch {
	case seg[0] == "ssh-keys":
		f.sshKeys(w, r, m, seg, body)
	case seg[0] == "servers":
		f.serversRoute(w, r, m, seg, body)
	case seg[0] == "deployments":
		f.deploymentsRoute(w, m, seg)
	case seg[0] == "volumes":
		f.volumesRoute(w, r, m, seg, body)
	case seg[0] == "endpoints":
		f.endpointsRoute(w, r, m, seg, body)
	case seg[0] == "plans" && len(seg) == 1 && m == http.MethodGet:
		plans := make([]any, 0, len(f.plans))
		for _, pl := range f.filterPlans(r.URL.Query()) {
			plans = append(plans, pl)
		}
		f.page(w, r, "plans", plans)
	case seg[0] == "templates" && len(seg) == 1 && m == http.MethodGet:
		filter, ok := templateFilter(w, r.URL.Query())
		if !ok {
			return
		}
		items := make([]any, 0, len(f.templates))
		for _, t := range f.templates {
			if filter(t) && !f.hiddenTemplates[t.ID] {
				items = append(items, templateOut(t))
			}
		}
		f.page(w, r, "templates", items)
	case seg[0] == "templates" && ((len(seg) == 1 && m == http.MethodPost) || (len(seg) == 2 && (m == http.MethodPatch || m == http.MethodDelete))):
		f.ownTemplatesRoute(w, m, seg, body)
	case seg[0] == "templates" && len(seg) == 2 && m == http.MethodGet:
		for _, t := range f.templates {
			if t.ID == seg[1] || t.Slug == seg[1] {
				writeJSON(w, 200, map[string]any{"template": templateOut(t)})
				return
			}
		}
		writeErr(w, 404, "not_found", "Template not found.")
	default:
		writeErr(w, 500, "fake_unknown_path", "fakeapi: unknown path "+m+" "+p)
	}
}

func (f *Fake) page(w http.ResponseWriter, r *http.Request, field string, items []any) {
	limit, _ := strconv.Atoi(r.URL.Query().Get("limit"))
	if limit <= 0 {
		limit = 50
	}
	if f.PageSize > 0 && f.PageSize < limit {
		limit = f.PageSize
	}
	start := 0
	if c := r.URL.Query().Get("cursor"); c != "" {
		n, err := strconv.Atoi(c)
		if err != nil || n < 0 || n > len(items) {
			writeErr(w, 400, "invalid_cursor", "The cursor is not valid. Start again without it.")
			return
		}
		start = n
	}
	end := start + limit
	var next any
	if end < len(items) {
		next = strconv.Itoa(end)
	} else {
		end = len(items)
	}
	writeJSON(w, 200, map[string]any{field: items[start:end], "nextCursor": next})
}

func (f *Fake) filterPlans(q url.Values) []client.Plan {
	out := []client.Plan{}
	for _, pl := range f.plans {
		if v := f.PlanPrices[pl.ID]; v != "" {
			pl.HourlyPriceMicros = v
		}
		if g := q.Get("gpu"); g != "" && !strings.Contains(strings.ToLower(pl.GPUModel), strings.ToLower(g)) {
			continue
		}
		if v := q.Get("minVramGb"); v != "" {
			n, _ := strconv.ParseFloat(v, 64)
			if float64(pl.VRAMGb) < n {
				continue
			}
		}
		if v := q.Get("availability"); v != "" && pl.Availability != v {
			continue
		}
		out = append(out, pl)
	}
	if q.Get("sort") == "price" {
		sort.SliceStable(out, func(i, j int) bool {
			a, _ := strconv.ParseInt(out[i].HourlyPriceMicros, 10, 64)
			b, _ := strconv.ParseInt(out[j].HourlyPriceMicros, 10, 64)
			return a < b
		})
	}
	return out
}

func (f *Fake) planByID(id string) *client.Plan {
	for i := range f.plans {
		if f.plans[i].ID == id {
			pl := f.plans[i]
			if v := f.PlanPrices[pl.ID]; v != "" {
				pl.HourlyPriceMicros = v
			}
			return &pl
		}
	}
	return nil
}

// ---- SSH keys ----

func (f *Fake) sshKeys(w http.ResponseWriter, r *http.Request, m string, seg []string, body map[string]any) {
	switch {
	case len(seg) == 1 && m == http.MethodGet:
		items := []any{}
		for _, id := range f.keyOrder {
			if k, ok := f.keys[id]; ok {
				items = append(items, k)
			}
		}
		f.page(w, r, "keys", items)
	case len(seg) == 1 && m == http.MethodPost:
		name, _ := body["name"].(string)
		pub, _ := body["publicKey"].(string)
		if name == "" || pub == "" {
			writeJSON(w, 400, map[string]any{"error": map[string]any{"code": "invalid_body", "message": "Some fields are not valid.", "requestId": "req_fake",
				"fields": []map[string]string{{"path": "publicKey", "message": "Required."}}}})
			return
		}
		for _, id := range f.keyOrder {
			if k, ok := f.keys[id]; ok && k.PublicKey == strings.TrimSpace(pub) {
				writeErr(w, 409, "key_duplicate", "This key is already added.")
				return
			}
		}
		k := &client.SSHKey{ID: f.nextID("key"), Name: name, PublicKey: strings.TrimSpace(pub), Fingerprint: "SHA256:fake" + strconv.Itoa(f.seq), CreatedAt: now()}
		f.keys[k.ID] = k
		f.keyOrder = append(f.keyOrder, k.ID)
		writeJSON(w, 201, map[string]any{"key": k})
	case len(seg) == 2 && m == http.MethodGet:
		k, ok := f.keys[seg[1]]
		if !ok {
			writeErr(w, 404, "not_found", "SSH key not found.")
			return
		}
		writeJSON(w, 200, map[string]any{"key": k})
	case len(seg) == 2 && m == http.MethodPatch:
		k, ok := f.keys[seg[1]]
		if !ok {
			writeErr(w, 404, "not_found", "SSH key not found.")
			return
		}
		if name, _ := body["name"].(string); name != "" {
			k.Name = name
		}
		writeJSON(w, 200, map[string]any{"key": k})
	case len(seg) == 2 && m == http.MethodDelete:
		if _, ok := f.keys[seg[1]]; !ok {
			writeErr(w, 404, "not_found", "SSH key not found.")
			return
		}
		delete(f.keys, seg[1])
		writeJSON(w, 200, map[string]any{"deleted": true, "id": seg[1]})
	default:
		writeErr(w, 500, "fake_unknown_path", "fakeapi: unknown ssh-keys call")
	}
}

// AddSSHKey stores a key directly (as if created in the console).
func (f *Fake) AddSSHKey(name, pub string) string {
	f.mu.Lock()
	defer f.mu.Unlock()
	k := &client.SSHKey{ID: f.nextID("key"), Name: name, PublicKey: pub, Fingerprint: "SHA256:console", CreatedAt: now()}
	f.keys[k.ID] = k
	f.keyOrder = append(f.keyOrder, k.ID)
	return k.ID
}

// RenameSSHKey renames a key behind the provider's back.
func (f *Fake) RenameSSHKey(id, name string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if k, ok := f.keys[id]; ok {
		k.Name = name
	}
}

// DeleteSSHKey removes a key behind the provider's back.
func (f *Fake) DeleteSSHKey(id string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	delete(f.keys, id)
}

func templateOut(t client.Template) map[string]any {
	m := toMap(t)
	emptyIfNull(m, "ports")
	if m["env"] == nil {
		m["env"] = map[string]any{}
	}
	return m
}

// templateCategories are the API's template categories (TEMPLATE_CATEGORIES in packages/db).
var templateCategories = []string{"base", "llm", "image", "notebook", "training", "custom"}

// templateFilter reads GET /templates' search filters with the API's limits (lib/templates/search.ts
// templateFilterShape): q 1-60 characters after trimming, category one of the categories, source builtin or own,
// vramGb a whole number 1-2048. A bad value answers 400 invalid_query, as the API does.
func templateFilter(w http.ResponseWriter, q url.Values) (func(client.Template) bool, bool) {
	needle, hasQ := "", q.Has("q")
	if hasQ {
		needle = strings.TrimSpace(q.Get("q"))
		if n := len([]rune(needle)); n < 1 || n > 60 {
			writeQueryErr(w, "q", "Use 1 to 60 characters.")
			return nil, false
		}
	}
	category := q.Get("category")
	if q.Has("category") && !contains(templateCategories, category) {
		writeQueryErr(w, "category", "Unknown category.")
		return nil, false
	}
	source := q.Get("source")
	if q.Has("source") && source != "builtin" && source != "own" {
		writeQueryErr(w, "source", "Use builtin or own.")
		return nil, false
	}
	vram := int64(-1)
	if q.Has("vramGb") {
		n, err := strconv.ParseInt(strings.TrimSpace(q.Get("vramGb")), 10, 64)
		if err != nil || n < 1 || n > 2048 {
			writeQueryErr(w, "vramGb", "Use a whole number from 1 to 2048.")
			return nil, false
		}
		vram = n
	}
	needle = strings.ToLower(needle)
	return func(t client.Template) bool {
		if category != "" && t.Category != category {
			return false
		}
		if (source == "builtin" && t.Custom) || (source == "own" && !t.Custom) {
			return false
		}
		if vram >= 0 && t.MinVRAMGb > vram {
			return false
		}
		if needle == "" {
			return true
		}
		for _, v := range []string{t.Name, t.Slug, t.Image, t.Category} {
			if strings.Contains(strings.ToLower(v), needle) {
				return true
			}
		}
		return false
	}, true
}

func contains(list []string, v string) bool {
	for _, x := range list {
		if x == v {
			return true
		}
	}
	return false
}

func writeFieldsErr(w http.ResponseWriter, code, field, message string) {
	writeJSON(w, 400, map[string]any{"error": map[string]any{"code": code, "message": "Some fields are not valid.", "requestId": "req_fake",
		"docsUrl": "https://apidly.com/docs/api/errors", "fields": []map[string]string{{"path": field, "message": message}}}})
}

func writeQueryErr(w http.ResponseWriter, field, message string) {
	writeFieldsErr(w, "invalid_query", field, message)
}

func writeBodyErr(w http.ResponseWriter, field, message string) {
	writeFieldsErr(w, "invalid_body", field, message)
}
