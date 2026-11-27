package provider

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"

	"github.com/hashicorp/terraform-plugin-framework/attr"
	"github.com/hashicorp/terraform-plugin-framework/diag"
	"github.com/hashicorp/terraform-plugin-framework/path"
	"github.com/hashicorp/terraform-plugin-framework/types"

	"github.com/apidly/terraform-provider-apidly/internal/client"
)

// Polling bounds (section 5). Tests shorten them.
var (
	pollInitial = 2 * time.Second
	pollMax     = 15 * time.Second
	pollSleep   = func(ctx context.Context, d time.Duration) error {
		t := time.NewTimer(d)
		defer t.Stop()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-t.C:
			return nil
		}
	}
)

// errTimeout wraps a polling deadline (the resource's timeouts block ran out).
var errTimeout = errors.New("timed out")

// errInterrupted wraps a cancelled context: Terraform was interrupted (Ctrl-C) and asked the provider to stop.
var errInterrupted = errors.New("interrupted")

// isDeadline reports a timeout, from poll or from an HTTP call cut off by the deadline.
func isDeadline(err error) bool {
	return errors.Is(err, errTimeout) || errors.Is(err, context.DeadlineExceeded)
}

// isInterrupted reports a cancellation (Ctrl-C), from poll or from an HTTP call.
func isInterrupted(err error) bool {
	return errors.Is(err, errInterrupted) || errors.Is(err, context.Canceled)
}

// poll calls fn until it reports done, fails, or ctx ends: errTimeout when the deadline passed, errInterrupted when
// Terraform cancelled the operation, both wrapping the last state seen.
func poll(ctx context.Context, fn func() (done bool, state string, err error)) error {
	wait := pollInitial
	for {
		done, state, err := fn()
		if err != nil {
			return err
		}
		if done {
			return nil
		}
		if err := pollSleep(ctx, wait); err != nil {
			cause := errTimeout
			if errors.Is(err, context.Canceled) {
				cause = errInterrupted
			}
			if state != "" {
				return fmt.Errorf("%w (last status: %s)", cause, state)
			}
			return cause
		}
		wait *= 2
		if wait > pollMax {
			wait = pollMax
		}
	}
}

// clientFrom reads provider data in Configure of a resource or data source.
func clientFrom(data any, diags *diag.Diagnostics) *client.Client {
	if data == nil {
		return nil
	}
	c, ok := data.(*client.Client)
	if !ok {
		diags.AddError("Unexpected provider data", fmt.Sprintf("Expected *client.Client, got %T. Please report this issue.", data))
		return nil
	}
	return c
}

func notConfigured(diags *diag.Diagnostics) {
	diags.AddError("Provider not configured",
		"The apidly provider has no API key yet (its configuration depends on values known only after apply). Set "+EnvAPIKey+" or a literal api_key.")
}

// ---- error mapping (section 10) ----

type errOpts struct {
	// Scope names the API key scope the operation needs (x-required-scope).
	Scope string
	// Resource is the Terraform type name, used in messages ("apidly_server").
	Resource string
}

// codeAttribute puts some error codes on the attribute concerned.
var codeAttribute = map[string]string{
	"too_many_tags":           "tags",
	"volume_plan_required":    "plan_id",
	"no_volume_space":         "size_gb",
	"auto_extend_unavailable": "auto_extend",
}

func apiDetail(e *client.APIError) string {
	var b strings.Builder
	if e.Code != "" {
		fmt.Fprintf(&b, "Code: %s (HTTP %d)", e.Code, e.Status)
	} else {
		fmt.Fprintf(&b, "HTTP %d", e.Status)
	}
	if e.Method != "" {
		fmt.Fprintf(&b, " on %s %s", e.Method, e.Path)
	}
	b.WriteString(".")
	if e.RequestID != "" {
		fmt.Fprintf(&b, "\nRequest id: %s", e.RequestID)
	}
	if e.DocsURL != "" {
		fmt.Fprintf(&b, "\nDocs: %s", e.DocsURL)
	}
	return b.String()
}

func alternativesText(alts []client.Alternative) string {
	if len(alts) == 0 {
		return ""
	}
	lines := []string{"In stock now, the same or better:"}
	for _, a := range alts {
		usd := a.HourlyPriceUsd
		if usd == "" {
			if m, err := client.ParseMicros(a.HourlyPriceMicros); err == nil {
				usd = client.MicrosToUSD(m)
			}
		}
		lines = append(lines, fmt.Sprintf("  - plan_id = %q (%s, $%s/hour)", a.PlanID, a.Name, usd))
	}
	lines = append(lines, "Change plan_id or add fallback_plan_ids.")
	return strings.Join(lines, "\n")
}

// addAPIError appends the diagnostic(s) for err. action is a short sentence start ("Creating the server").
func addAPIError(diags *diag.Diagnostics, action string, err error, o errOpts) {
	e, ok := client.AsAPIError(err)
	if !ok {
		if isInterrupted(err) {
			diags.AddError(action+" was interrupted", err.Error()+". Terraform was interrupted before this finished; run apply again to finish it.")
			return
		}
		if isDeadline(err) {
			diags.AddError(action+" timed out", err.Error()+". Raise the resource's timeouts block if the operation needs longer.")
			return
		}
		diags.AddError(action+" failed", err.Error())
		return
	}
	detail := action + " failed.\n" + apiDetail(e)
	summary := e.Message
	if summary == "" {
		summary = action + " failed"
	}
	switch {
	case e.Status == 400 && len(e.Fields) > 0:
		for _, f := range e.Fields {
			diags.AddAttributeError(apiPathToTF(f.Path), f.Message, detail+"\nAPI field: "+f.Path)
		}
		return
	case e.Status == 401:
		summary = "The API key was refused (missing, unknown, revoked or expired). Set " + EnvAPIKey + " or the provider's api_key."
	case e.Code == "owner_debt_elsewhere":
		// Adding credit to this organization does not clear it: the unpaid balance is on another one the owner has.
		summary = "The owner of this organization has an unpaid balance on another organization they own."
		detail = "Nothing was created or changed. Add credit to that organization in the console (credit here does not clear it), then run apply again.\n" + detail
	case e.Code == "key_limit_reached":
		summary = "The API key reached its monthly spending limit."
		detail = "Nothing was created or changed. Servers, endpoints and volumes launched with the key all count toward the limit. Raise or remove it in the console (with another key), or use another key, then run apply again.\n" + detail
	case e.Code == "no_capacity":
		summary = "No machine has room for this right now."
		detail = "Try again later, or choose another plan or GPU.\n" + detail
	case e.Status == 402 || e.Code == "insufficient_balance":
		summary = "Your balance does not cover this. Add credit in the console and run apply again."
		detail = "Nothing was created or changed.\n" + detail
	case e.Status == 403 && e.Code == "insufficient_scope":
		scope := o.Scope
		if scope == "" {
			scope = "the required"
		}
		summary = fmt.Sprintf("The API key does not have the %q scope this needs.", scope)
		detail = "Create an API key with the " + scope + " scope (or full) and use it.\n" + detail
	case e.Status == 404 && e.Code == "feature_unavailable":
		summary = "This feature is switched off for your account right now."
		detail = "Nothing was removed from the Terraform state: the object may still exist and cost money. Try again later.\n" + detail
	case e.Status == 405:
		summary = "The provider used an API method the service does not accept. This is a provider bug."
		detail = "Please report it with the request id below.\n" + detail
	case e.Code == "plan_unavailable":
		if t := alternativesText(e.Alternatives); t != "" {
			detail = t + "\n" + detail
		}
		if a := attrForCode(e.Code); a != "" {
			diags.AddAttributeError(path.Root(a), summary, detail)
			return
		}
		diags.AddAttributeError(path.Root("plan_id"), summary, detail)
		return
	case e.Code == "rental_ended" || e.Code == "contract_expired":
		res := o.Resource
		if res == "" {
			res = "apidly_server"
		}
		summary = "This server's machine is no longer available; replace the server."
		detail = "The rental period of its machine ended and it cannot start again. Run: terraform apply -replace=" + res + ".<name>\n" + detail
	}
	if a := attrForCode(e.Code); a != "" {
		diags.AddAttributeError(path.Root(a), summary, detail)
		return
	}
	diags.AddError(summary, detail)
}

func attrForCode(code string) string { return codeAttribute[code] }

var arrayIndex = regexp.MustCompile(`\[[^\]]*\]`)

// apiPathToTF converts an API field path (`env.HF_TOKEN`, `sshKeyIds[0]`, `constraints.minRamGb`) to a Terraform path
// (`env["HF_TOKEN"]`, `ssh_key_ids`, `constraints.min_ram_gb`). Set and list indices are dropped.
func apiPathToTF(p string) path.Path {
	p = arrayIndex.ReplaceAllString(p, "")
	parts := strings.Split(p, ".")
	if len(parts) == 0 || parts[0] == "" {
		return path.Empty()
	}
	root := snake(parts[0])
	tp := path.Root(root)
	if root == "env" || root == "secret_env" {
		if len(parts) > 1 {
			return tp.AtMapKey(strings.Join(parts[1:], "."))
		}
		return tp
	}
	for _, s := range parts[1:] {
		if s != "" {
			tp = tp.AtName(snake(s))
		}
	}
	return tp
}

// snake converts camelCase to snake_case (diskGb -> disk_gb, sshKeyIds -> ssh_key_ids).
func snake(s string) string {
	var b strings.Builder
	for i, r := range s {
		if unicode.IsUpper(r) {
			if i > 0 {
				b.WriteByte('_')
			}
			b.WriteRune(unicode.ToLower(r))
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

// ---- value helpers ----

func strOrNull(p *string) types.String {
	if p == nil {
		return types.StringNull()
	}
	return types.StringValue(*p)
}

func strOrNullEmpty(s string) types.String {
	if s == "" {
		return types.StringNull()
	}
	return types.StringValue(s)
}

func stringSet(items []string) types.Set {
	vals := make([]attr.Value, 0, len(items))
	for _, s := range items {
		vals = append(vals, types.StringValue(s))
	}
	return types.SetValueMust(types.StringType, vals)
}

func stringList(items []string) types.List {
	vals := make([]attr.Value, 0, len(items))
	for _, s := range items {
		vals = append(vals, types.StringValue(s))
	}
	return types.ListValueMust(types.StringType, vals)
}

func setStrings(ctx context.Context, s types.Set, diags *diag.Diagnostics) []string {
	if s.IsNull() || s.IsUnknown() {
		return nil
	}
	out := []string{}
	diags.Append(s.ElementsAs(ctx, &out, false)...)
	sort.Strings(out)
	return out
}

func listStrings(ctx context.Context, l types.List, diags *diag.Diagnostics) []string {
	if l.IsNull() || l.IsUnknown() {
		return nil
	}
	out := []string{}
	diags.Append(l.ElementsAs(ctx, &out, false)...)
	return out
}

func mapStrings(ctx context.Context, m types.Map, diags *diag.Diagnostics) map[string]string {
	if m.IsNull() || m.IsUnknown() {
		return nil
	}
	out := map[string]string{}
	diags.Append(m.ElementsAs(ctx, &out, false)...)
	return out
}

func sameStringSet(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	x := append([]string(nil), a...)
	y := append([]string(nil), b...)
	sort.Strings(x)
	sort.Strings(y)
	for i := range x {
		if x[i] != y[i] {
			return false
		}
	}
	return true
}

// envAfterDrift keeps configured env values while the API's key set matches; when it differs, it returns a map
// whose keys are the API's (values unknown to the API are marked), so the plan shows the difference.
func envAfterDrift(prior map[string]string, apiKeys []string) (map[string]string, bool) {
	keys := make([]string, 0, len(prior))
	for k := range prior {
		keys = append(keys, k)
	}
	if sameStringSet(keys, apiKeys) {
		return prior, false
	}
	out := map[string]string{}
	for _, k := range apiKeys {
		if v, ok := prior[k]; ok {
			out[k] = v
		} else {
			out[k] = "(set outside Terraform)"
		}
	}
	return out, true
}

func mapValue(m map[string]string) types.Map {
	vals := map[string]attr.Value{}
	for k, v := range m {
		vals[k] = types.StringValue(v)
	}
	return types.MapValueMust(types.StringType, vals)
}

// usdToMicrosDiag parses a dollar input, adding an attribute error on failure.
func usdToMicrosDiag(v types.String, at path.Path, diags *diag.Diagnostics) (int64, bool) {
	if v.IsNull() || v.IsUnknown() {
		return 0, false
	}
	m, err := client.USDToMicros(v.ValueString())
	if err != nil {
		diags.AddAttributeError(at, "Invalid dollar amount", err.Error())
		return 0, false
	}
	return m, true
}

func microsString(m int64) string { return strconv.FormatInt(m, 10) }

func sortStrings(s []string) { sort.Strings(s) }
