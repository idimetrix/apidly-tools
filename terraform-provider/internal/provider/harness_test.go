package provider

import (
	"context"
	"fmt"
	"math/big"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema"
	"github.com/hashicorp/terraform-plugin-framework/resource/schema/defaults"
	"github.com/hashicorp/terraform-plugin-framework/tfsdk"
	"github.com/hashicorp/terraform-plugin-go/tftypes"

	"github.com/apidly/terraform-provider-apidly/internal/client"
	"github.com/apidly/terraform-provider-apidly/internal/fakeapi"
)

// TestMain refuses to run unless every API URL the tests could use is loopback, shortens polling, and makes the
// client's retry sleeps instant. No test talks to anything but an in-process fake.
func TestMain(m *testing.M) {
	if v := os.Getenv(EnvAPIURL); v != "" {
		u, err := url.Parse(v)
		if err != nil || !client.IsLoopbackHost(u.Hostname()) {
			fmt.Fprintf(os.Stderr, "refusing to run: %s=%q is not a loopback address; tests only run against the in-process fake API\n", EnvAPIURL, v)
			os.Exit(2)
		}
	}
	pollInitial = time.Millisecond
	pollMax = 5 * time.Millisecond
	testClientHook = func(c *client.Client) {
		if !client.IsLoopbackHost(hostOf(c.BaseURL())) {
			panic("test provider configured with a non-loopback api_url: " + c.BaseURL())
		}
		c.Sleep = func(_ context.Context, d time.Duration) error {
			sleepMu.Lock()
			sleepLog = append(sleepLog, d)
			sleepMu.Unlock()
			return nil
		}
	}
	os.Exit(m.Run())
}

// checkContract fails the test when an answer of the stub is not one the OpenAPI snapshot allows, so the stub
// cannot drift from the published API unnoticed.
func checkContract(t *testing.T, f *fakeapi.Fake) {
	t.Helper()
	file := fakeapi.SnapshotPath()
	if file == "" {
		t.Log("OpenAPI snapshot not found; contract check skipped")
		return
	}
	problems, err := fakeapi.CheckOpenAPI(file, f.Requests())
	if err != nil {
		t.Fatalf("reading the OpenAPI snapshot: %v", err)
	}
	for _, p := range problems {
		t.Errorf("stub answer outside the OpenAPI contract: %s", p)
	}
}

// sleepLog records every retry wait the clients asked for (tests never wait for real).
var (
	sleepMu  sync.Mutex
	sleepLog []time.Duration
)

// takeSleeps returns the waits recorded since the last call and clears them.
func takeSleeps() []time.Duration {
	sleepMu.Lock()
	defer sleepMu.Unlock()
	out := sleepLog
	sleepLog = nil
	return out
}

func hostOf(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	return u.Hostname()
}

// unknown marks a value as unknown in a test plan.
var unknown = struct{ unknown bool }{true}

type harness struct {
	t   *testing.T
	f   *fakeapi.Fake
	c   *client.Client
	ctx context.Context
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	f := fakeapi.New()
	t.Cleanup(f.Close)
	t.Cleanup(func() { checkContract(t, f) })
	c, err := client.New(client.Options{BaseURL: f.URL(), APIKey: fakeapi.Token})
	if err != nil {
		t.Fatal(err)
	}
	testClientHook(c)
	return &harness{t: t, f: f, c: c, ctx: context.Background()}
}

// toTF builds a tftypes value of type typ from plain Go values (nil = null, unknown = unknown).
func toTF(typ tftypes.Type, v any) tftypes.Value {
	if v == nil {
		return tftypes.NewValue(typ, nil)
	}
	if v == unknown {
		return tftypes.NewValue(typ, tftypes.UnknownValue)
	}
	if tv, ok := v.(tftypes.Value); ok {
		return tv
	}
	switch tt := typ.(type) {
	case tftypes.Object:
		in := v.(map[string]any)
		out := map[string]tftypes.Value{}
		for name, at := range tt.AttributeTypes {
			out[name] = toTF(at, in[name])
		}
		for name := range in {
			if _, ok := tt.AttributeTypes[name]; !ok {
				panic("unknown attribute " + name)
			}
		}
		return tftypes.NewValue(typ, out)
	case tftypes.Map:
		out := map[string]tftypes.Value{}
		switch in := v.(type) {
		case map[string]string:
			for k, x := range in {
				out[k] = toTF(tt.ElementType, x)
			}
		case map[string]any:
			for k, x := range in {
				out[k] = toTF(tt.ElementType, x)
			}
		}
		return tftypes.NewValue(typ, out)
	case tftypes.List, tftypes.Set:
		var elem tftypes.Type
		if l, ok := tt.(tftypes.List); ok {
			elem = l.ElementType
		} else {
			elem = tt.(tftypes.Set).ElementType
		}
		out := []tftypes.Value{}
		switch in := v.(type) {
		case []string:
			for _, x := range in {
				out = append(out, toTF(elem, x))
			}
		case []any:
			for _, x := range in {
				out = append(out, toTF(elem, x))
			}
		}
		return tftypes.NewValue(typ, out)
	}
	switch x := v.(type) {
	case int:
		return tftypes.NewValue(typ, big.NewFloat(float64(x)))
	case int64:
		return tftypes.NewValue(typ, big.NewFloat(float64(x)))
	case float64:
		return tftypes.NewValue(typ, big.NewFloat(x))
	}
	return tftypes.NewValue(typ, v)
}

type mode int

const (
	modeConfig mode = iota
	modeCreatePlan
	modeUpdatePlan
)

func attrDefault(ctx context.Context, a schema.Attribute) (any, bool) {
	switch x := a.(type) {
	case schema.StringAttribute:
		if x.Default != nil {
			var resp defaults.StringResponse
			x.Default.DefaultString(ctx, defaults.StringRequest{}, &resp)
			return resp.PlanValue.ValueString(), true
		}
	case schema.Int64Attribute:
		if x.Default != nil {
			var resp defaults.Int64Response
			x.Default.DefaultInt64(ctx, defaults.Int64Request{}, &resp)
			return resp.PlanValue.ValueInt64(), true
		}
	case schema.BoolAttribute:
		if x.Default != nil {
			var resp defaults.BoolResponse
			x.Default.DefaultBool(ctx, defaults.BoolRequest{}, &resp)
			return resp.PlanValue.ValueBool(), true
		}
	}
	return nil, false
}

// build makes a whole-resource value. Plans fill attributes the config leaves out: defaults, then unknown for
// computed attributes on create, or the prior state value on update.
func build(ctx context.Context, sch schema.Schema, cfg map[string]any, m mode, prior map[string]tftypes.Value) tftypes.Value {
	typ := sch.Type().TerraformType(ctx).(tftypes.Object)
	out := map[string]tftypes.Value{}
	for name, a := range sch.Attributes {
		at := typ.AttributeTypes[name]
		v, set := cfg[name]
		switch {
		case set:
			out[name] = toTF(at, v)
		case m == modeConfig:
			out[name] = toTF(at, nil)
		case m == modeUpdatePlan && a.IsComputed() && prior != nil:
			out[name] = prior[name]
		default:
			if d, ok := attrDefault(ctx, a); ok {
				out[name] = toTF(at, d)
			} else if a.IsComputed() && m == modeCreatePlan {
				out[name] = toTF(at, unknown)
			} else {
				out[name] = toTF(at, nil)
			}
		}
	}
	for name := range cfg {
		if _, ok := sch.Attributes[name]; !ok {
			panic("unknown attribute " + name)
		}
	}
	return tftypes.NewValue(typ, out)
}

func (h *harness) schema(r resource.Resource) schema.Schema {
	var resp resource.SchemaResponse
	r.Schema(h.ctx, resource.SchemaRequest{}, &resp)
	if resp.Diagnostics.HasError() {
		h.t.Fatalf("schema: %v", resp.Diagnostics)
	}
	return resp.Schema
}

func (h *harness) configure(r resource.Resource) {
	var resp resource.ConfigureResponse
	r.(resource.ResourceWithConfigure).Configure(h.ctx, resource.ConfigureRequest{ProviderData: h.c}, &resp)
}

func (h *harness) create(r resource.Resource, cfg map[string]any) (tfsdk.State, diag.Diagnostics) {
	h.configure(r)
	sch := h.schema(r)
	typ := sch.Type().TerraformType(h.ctx)
	req := resource.CreateRequest{
		Config: tfsdk.Config{Schema: sch, Raw: build(h.ctx, sch, cfg, modeConfig, nil)},
		Plan:   tfsdk.Plan{Schema: sch, Raw: build(h.ctx, sch, cfg, modeCreatePlan, nil)},
	}
	resp := resource.CreateResponse{State: tfsdk.State{Schema: sch, Raw: tftypes.NewValue(typ, nil)}}
	r.Create(h.ctx, req, &resp)
	return resp.State, resp.Diagnostics
}

func (h *harness) read(r resource.Resource, st tfsdk.State) (tfsdk.State, bool, diag.Diagnostics) {
	h.configure(r)
	resp := resource.ReadResponse{State: st}
	r.Read(h.ctx, resource.ReadRequest{State: st}, &resp)
	return resp.State, resp.State.Raw.IsNull(), resp.Diagnostics
}

func (h *harness) update(r resource.Resource, st tfsdk.State, cfg map[string]any) (tfsdk.State, diag.Diagnostics) {
	h.configure(r)
	sch := h.schema(r)
	prior := map[string]tftypes.Value{}
	if err := st.Raw.As(&prior); err != nil {
		h.t.Fatal(err)
	}
	req := resource.UpdateRequest{
		Config: tfsdk.Config{Schema: sch, Raw: build(h.ctx, sch, cfg, modeConfig, nil)},
		Plan:   tfsdk.Plan{Schema: sch, Raw: build(h.ctx, sch, cfg, modeUpdatePlan, prior)},
		State:  st,
	}
	resp := resource.UpdateResponse{State: tfsdk.State{Schema: sch, Raw: st.Raw}}
	r.Update(h.ctx, req, &resp)
	return resp.State, resp.Diagnostics
}

func (h *harness) delete(r resource.Resource, st tfsdk.State) diag.Diagnostics {
	h.configure(r)
	resp := resource.DeleteResponse{State: st}
	r.Delete(h.ctx, resource.DeleteRequest{State: st}, &resp)
	return resp.Diagnostics
}

func (h *harness) importState(r resource.Resource, id string) (tfsdk.State, diag.Diagnostics) {
	h.configure(r)
	sch := h.schema(r)
	typ := sch.Type().TerraformType(h.ctx)
	resp := resource.ImportStateResponse{State: tfsdk.State{Schema: sch, Raw: tftypes.NewValue(typ, nil)}}
	r.(resource.ResourceWithImportState).ImportState(h.ctx, resource.ImportStateRequest{ID: id}, &resp)
	if resp.Diagnostics.HasError() {
		return resp.State, resp.Diagnostics
	}
	st, _, d := h.read(r, resp.State)
	return st, d
}

func (h *harness) readData(ds datasource.DataSource, cfg map[string]any) (tfsdk.State, diag.Diagnostics) {
	var cr datasource.ConfigureResponse
	ds.(datasource.DataSourceWithConfigure).Configure(h.ctx, datasource.ConfigureRequest{ProviderData: h.c}, &cr)
	var sr datasource.SchemaResponse
	ds.Schema(h.ctx, datasource.SchemaRequest{}, &sr)
	typ := sr.Schema.Type().TerraformType(h.ctx).(tftypes.Object)
	vals := map[string]tftypes.Value{}
	for name, at := range typ.AttributeTypes {
		if v, ok := cfg[name]; ok {
			vals[name] = toTF(at, v)
		} else {
			vals[name] = toTF(at, nil)
		}
	}
	raw := tftypes.NewValue(typ, vals)
	resp := datasource.ReadResponse{State: tfsdk.State{Schema: sr.Schema, Raw: tftypes.NewValue(typ, nil)}}
	ds.Read(h.ctx, datasource.ReadRequest{Config: tfsdk.Config{Schema: sr.Schema, Raw: raw}}, &resp)
	return resp.State, resp.Diagnostics
}

// ---- assertions ----

func noErr(t *testing.T, d diag.Diagnostics) {
	t.Helper()
	if d.HasError() {
		t.Fatalf("unexpected errors: %s", diagText(d))
	}
}

func wantErr(t *testing.T, d diag.Diagnostics, contains ...string) string {
	t.Helper()
	if !d.HasError() {
		t.Fatalf("want an error, got none (%s)", diagText(d))
	}
	text := diagText(d)
	for _, c := range contains {
		if !strings.Contains(text, c) {
			t.Fatalf("error should contain %q, got:\n%s", c, text)
		}
	}
	return text
}

func diagText(d diag.Diagnostics) string {
	var b strings.Builder
	for _, x := range d {
		fmt.Fprintf(&b, "[%s] %s: %s", x.Severity(), x.Summary(), x.Detail())
		if p, ok := x.(diag.DiagnosticWithPath); ok {
			fmt.Fprintf(&b, " (at %s)", p.Path())
		}
		b.WriteString("\n")
	}
	return b.String()
}

// attr reads one top-level attribute of a state as a Go value (string, bool, int64, float64, nil, or raw tftypes).
func attrOf(t *testing.T, st tfsdk.State, name string) any {
	t.Helper()
	var m map[string]tftypes.Value
	if err := st.Raw.As(&m); err != nil {
		t.Fatal(err)
	}
	v, ok := m[name]
	if !ok {
		t.Fatalf("no attribute %s", name)
	}
	if !v.IsKnown() {
		return unknown
	}
	if v.IsNull() {
		return nil
	}
	switch {
	case v.Type().Is(tftypes.String):
		var s string
		_ = v.As(&s)
		return s
	case v.Type().Is(tftypes.Bool):
		var b bool
		_ = v.As(&b)
		return b
	case v.Type().Is(tftypes.Number):
		var f big.Float
		_ = v.As(&f)
		if i, acc := f.Int64(); acc == big.Exact {
			return i
		}
		x, _ := f.Float64()
		return x
	}
	return v
}

func strs(t *testing.T, st tfsdk.State, name string) []string {
	t.Helper()
	v, ok := attrOf(t, st, name).(tftypes.Value)
	if !ok {
		return nil
	}
	var elems []tftypes.Value
	if err := v.As(&elems); err != nil {
		t.Fatal(err)
	}
	out := []string{}
	for _, e := range elems {
		var s string
		_ = e.As(&s)
		out = append(out, s)
	}
	return out
}

func mapKeys(t *testing.T, st tfsdk.State, name string) map[string]string {
	t.Helper()
	v, ok := attrOf(t, st, name).(tftypes.Value)
	if !ok {
		return nil
	}
	m := map[string]tftypes.Value{}
	if err := v.As(&m); err != nil {
		t.Fatal(err)
	}
	out := map[string]string{}
	for k, e := range m {
		var s string
		_ = e.As(&s)
		out[k] = s
	}
	return out
}

func eq(t *testing.T, got, want any, what string) {
	t.Helper()
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("%s: got %v, want %v", what, got, want)
	}
}

func lastBody(t *testing.T, f *fakeapi.Fake, method, path string) map[string]any {
	t.Helper()
	reqs := f.Requests()
	for i := len(reqs) - 1; i >= 0; i-- {
		if reqs[i].Method == method && reqs[i].Path == path {
			return reqs[i].Body
		}
	}
	t.Fatalf("no %s %s request", method, path)
	return nil
}
