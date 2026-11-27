package provider

// Acceptance tests that run the built provider binary under the real terraform (or tofu) CLI as separate processes,
// the way a user does: a dev_overrides CLI config, no `terraform init`, the API key from APIDLY_API_KEY. They cover
// what the in-process framework cannot: an interrupt (SIGINT, as Ctrl-C sends) in the middle of an apply, and what the
// CLI prints and logs (TF_LOG=TRACE) never containing a secret. TF_ACC=1 like the other acceptance tests; the stub
// API runs in this test process on 127.0.0.1.

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/apidly/terraform-provider-apidly/internal/fakeapi"
)

// binFake starts the stub for a CLI test (skipped unless TF_ACC=1 and a binary is installed).
func binFake(t *testing.T) *fakeapi.Fake {
	t.Helper()
	terraformBinary(t)
	f := fakeapi.New()
	t.Cleanup(f.Close)
	t.Cleanup(func() { checkContract(t, f) })
	return f
}

type cli struct {
	t    *testing.T
	f    *fakeapi.Fake
	bin  string
	dir  string
	env  []string
	logs bytes.Buffer // every command's output, for the secrets check
	mu   sync.Mutex
}

func newCLI(t *testing.T, f *fakeapi.Fake, config string) *cli {
	t.Helper()
	bin := terraformBinary(t)
	work := t.TempDir()
	plugins := filepath.Join(work, "plugins")
	build := exec.Command("go", "build", "-o", filepath.Join(plugins, "terraform-provider-apidly"), ".")
	build.Dir = filepath.Join("..", "..")
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("building the provider: %v\n%s", err, out)
	}
	rc := filepath.Join(work, "dev.tfrc")
	if err := os.WriteFile(rc, []byte(fmt.Sprintf("provider_installation {\n  dev_overrides {\n    \"apidly/apidly\" = %q\n  }\n  direct {}\n}\n", plugins)), 0o600); err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(work, "config")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	main := "terraform {\n  required_providers {\n    apidly = { source = \"apidly/apidly\" }\n  }\n}\n\n" +
		fmt.Sprintf("provider \"apidly\" {\n  api_url = %q\n}\n", f.URL()) + config
	if err := os.WriteFile(filepath.Join(dir, "main.tf"), []byte(main), 0o600); err != nil {
		t.Fatal(err)
	}
	env := []string{}
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, "TF_") && !strings.HasPrefix(kv, "APIDLY_") {
			env = append(env, kv)
		}
	}
	env = append(env, "TF_CLI_CONFIG_FILE="+rc, "TF_IN_AUTOMATION=1", "CHECKPOINT_DISABLE=1", "TF_LOG=TRACE",
		"TF_LOG_PATH="+filepath.Join(work, "trace.log"), EnvAPIKey+"="+fakeapi.Token, EnvAPIURL+"="+f.URL())
	return &cli{t: t, f: f, bin: bin, dir: dir, env: env}
}

func (c *cli) cmd(ctx context.Context, args ...string) (*exec.Cmd, *bytes.Buffer) {
	cmd := exec.CommandContext(ctx, c.bin, args...)
	cmd.Dir = c.dir
	cmd.Env = c.env
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	return cmd, &out
}

// run runs one CLI command and returns its output and exit code.
func (c *cli) run(args ...string) (string, int) {
	c.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	cmd, out := c.cmd(ctx, append(args, "-no-color")...)
	err := cmd.Run()
	c.mu.Lock()
	c.logs.WriteString(out.String())
	c.mu.Unlock()
	code := 0
	if ee, ok := err.(*exec.ExitError); ok {
		code = ee.ExitCode()
	} else if err != nil {
		c.t.Fatalf("%s %v: %v\n%s", c.bin, args, err, out)
	}
	return out.String(), code
}

// interruptWhen starts args, sends SIGINT (what Ctrl-C sends) once ready() is true, and waits for the CLI to exit.
func (c *cli) interruptWhen(ready func() bool, args ...string) (string, int) {
	c.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	cmd, out := c.cmd(ctx, append(args, "-no-color")...)
	if err := cmd.Start(); err != nil {
		c.t.Fatal(err)
	}
	deadline := time.Now().Add(time.Minute)
	for !ready() {
		if time.Now().After(deadline) {
			_ = cmd.Process.Kill()
			c.t.Fatalf("the condition for the interrupt never came; output:\n%s", out)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if err := cmd.Process.Signal(os.Interrupt); err != nil {
		c.t.Fatal(err)
	}
	err := cmd.Wait()
	c.mu.Lock()
	c.logs.WriteString(out.String())
	c.mu.Unlock()
	code := 0
	if ee, ok := err.(*exec.ExitError); ok {
		code = ee.ExitCode()
	}
	return out.String(), code
}

type shownResource struct {
	Address string `json:"address"`
	Tainted bool   `json:"tainted"`
	Values  struct {
		ID string `json:"id"`
	} `json:"values"`
}

// state lists the resources in the state (terraform show -json).
func (c *cli) state() []shownResource {
	c.t.Helper()
	out, code := c.run("show", "-json")
	if code != 0 {
		c.t.Fatalf("show -json failed:\n%s", out)
	}
	var doc struct {
		Values *struct {
			RootModule struct {
				Resources []shownResource `json:"resources"`
			} `json:"root_module"`
		} `json:"values"`
	}
	if err := json.Unmarshal([]byte(strings.TrimSpace(out)), &doc); err != nil {
		c.t.Fatalf("show -json: %v\n%s", err, out)
	}
	if doc.Values == nil {
		return nil
	}
	return doc.Values.RootModule.Resources
}

func (c *cli) traceLog() string {
	for _, kv := range c.env {
		if p, ok := strings.CutPrefix(kv, "TF_LOG_PATH="); ok {
			b, _ := os.ReadFile(p)
			return string(b)
		}
	}
	return ""
}

func mustContain(t *testing.T, out string, parts ...string) {
	t.Helper()
	flat := strings.Join(strings.Fields(out), " ")
	for _, p := range parts {
		if !strings.Contains(flat, p) {
			t.Fatalf("output lacks %q:\n%s", p, out)
		}
	}
}

const binaryServer = `
resource "apidly_server" "x" {
  label       = "cli"
  plan_id     = "plan_small"
  template_id = "tpl_pytorch"
  disk_gb     = 40
  env = {
    APP_TOKEN = "s3cr3t-env-value"
  }
}
`

// What the CLI prints (plan, apply, show, outputs) and what it logs at TRACE never contain the API key, an env value
// or the app password inside connection_info.
func TestAccBinarySecretsStayOutOfOutputAndLogs(t *testing.T) {
	f := binFake(t)
	c := newCLI(t, f, binaryServer+`
# The docs page's form, plus the sensitive = true that connection_info now needs.
output "connection" {
  value     = try(jsondecode(apidly_server.x.connection_info), null)
  sensitive = true
}

resource "apidly_endpoint" "e" {
  name        = "chat"
  plan_id     = "plan_small"
  template_id = "tpl_pytorch"
  disk_gb     = 60
  env = {
    API_SECRET = "s3cr3t-env-value"
  }
}
`)
	out, code := c.run("plan")
	if code != 0 {
		t.Fatalf("plan failed:\n%s", out)
	}
	mustContain(t, out, "(sensitive value)", "will cost about $0.304000 per hour")
	if out, code = c.run("apply", "-auto-approve"); code != 0 {
		t.Fatalf("apply failed:\n%s", out)
	}
	if out, code = c.run("plan", "-detailed-exitcode"); code != 0 {
		t.Fatalf("the plan after apply must be empty (exit 0), got %d:\n%s", code, out)
	}
	c.run("show")
	c.run("output")
	if out, code = c.run("destroy", "-auto-approve"); code != 0 || f.ServerCount() != 0 {
		t.Fatalf("destroy failed (%d servers left):\n%s", f.ServerCount(), out)
	}
	if _, ok := f.Endpoint("ep_0003"); ok {
		t.Fatal("the endpoint was not destroyed")
	}

	// An output of connection_info without sensitive = true is refused: Terraform knows the value is secret.
	leaky := newCLI(t, f, binaryServer+`
output "connection" {
  value = try(jsondecode(apidly_server.x.connection_info), null)
}
`)
	// Terraform cannot tell at plan time (the value is unknown inside try()), so it refuses at apply, once the
	// server exists; the docs must show sensitive = true.
	out, code = leaky.run("apply", "-auto-approve")
	if code == 0 {
		t.Fatalf("an unmarked output of connection_info must be refused:\n%s", out)
	}
	mustContain(t, out, "Output refers to sensitive values")
	// The output blocks destroy too, until it is marked.
	main := filepath.Join(leaky.dir, "main.tf")
	b, _ := os.ReadFile(main)
	_ = os.WriteFile(main, []byte(strings.Replace(string(b), "null)\n}", "null)\n  sensitive = true\n}", 1)), 0o600)
	if out, code = leaky.run("destroy", "-auto-approve"); code != 0 || f.ServerCount() != 0 {
		t.Fatalf("destroy failed:\n%s", out)
	}

	c.mu.Lock()
	printed := c.logs.String() + leaky.logs.String()
	c.mu.Unlock()
	trace := c.traceLog() + leaky.traceLog()
	if !strings.Contains(trace, "apidly_server") {
		t.Fatal("the trace log is empty; the check below would prove nothing")
	}
	for name, secret := range map[string]string{"env value": "s3cr3t-env-value", "app password": fakeapi.AppPassword, "API key": fakeapi.Token} {
		if strings.Contains(printed, secret) {
			t.Errorf("the %s appears in the CLI output", name)
		}
		if strings.Contains(trace, secret) {
			i := strings.Index(trace, secret)
			lo, hi := max(0, i-300), min(len(trace), i+100)
			t.Errorf("the %s appears in the TRACE log: ...%s...", name, trace[lo:hi])
		}
	}
}

// Ctrl-C while a request waits for staff approval: the request is cancelled, nothing is in the state, and the next
// apply is a plain create.
func TestAccBinaryInterruptWhileWaitingForApproval(t *testing.T) {
	f := binFake(t)
	f.ReviewServers = true
	c := newCLI(t, f, binaryServer)
	out, code := c.interruptWhen(func() bool { return f.Count("GET", "/deployments/dep_0001") >= 1 }, "apply", "-auto-approve")
	if code == 0 {
		t.Fatalf("an interrupted apply must fail:\n%s", out)
	}
	mustContain(t, out, "cancelled because Terraform was interrupted", "Nothing was charged and nothing was added to the Terraform state")
	if d, _ := f.Deployment("dep_0001"); d.Status != "cancelled" {
		t.Fatalf("request is %s, want cancelled", d.Status)
	}
	if st := c.state(); len(st) != 0 || f.ServerCount() != 0 {
		t.Fatalf("nothing may be in the state or running: state %+v, servers %d", st, f.ServerCount())
	}
	f.ApproveAfterPolls = 1
	out, code = c.run("apply", "-auto-approve")
	if code != 0 {
		t.Fatalf("apply after the interrupt failed:\n%s", out)
	}
	mustContain(t, out, "1 added, 0 changed, 0 destroyed")
	if out, code = c.run("destroy", "-auto-approve"); code != 0 || f.ServerCount() != 0 {
		t.Fatalf("destroy failed:\n%s", out)
	}
}

// Ctrl-C after the server exists, while waiting for it to run: the server is in the state (tracked, no orphan) and
// marked tainted; untaint keeps it with an empty plan, and destroy removes it.
func TestAccBinaryInterruptWhileStarting(t *testing.T) {
	f := binFake(t)
	f.StartPolls = 1_000_000
	c := newCLI(t, f, binaryServer)
	out, code := c.interruptWhen(func() bool { return f.Count("GET", "/servers/srv_0002") >= 1 }, "apply", "-auto-approve")
	if code == 0 {
		t.Fatalf("an interrupted apply must fail:\n%s", out)
	}
	mustContain(t, out, "Waiting for the server to run was interrupted", "exists and is kept in the Terraform state", "terraform untaint")
	st := c.state()
	if len(st) != 1 || st[0].Values.ID != "srv_0002" || !st[0].Tainted {
		t.Fatalf("want srv_0002 in the state, tainted; got %+v", st)
	}
	if f.ServerCount() != 1 {
		t.Fatalf("%d servers", f.ServerCount())
	}
	f.SetServerStatus("srv_0002", "running", nil)
	if out, code = c.run("untaint", "apidly_server.x"); code != 0 {
		t.Fatalf("untaint failed:\n%s", out)
	}
	if out, code = c.run("plan", "-detailed-exitcode"); code != 0 {
		t.Fatalf("after untaint the plan must be empty, got exit %d:\n%s", code, out)
	}
	if out, code = c.run("destroy", "-auto-approve"); code != 0 || f.ServerCount() != 0 {
		t.Fatalf("destroy failed:\n%s", out)
	}
}
