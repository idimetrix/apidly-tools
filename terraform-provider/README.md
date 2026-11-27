# terraform-provider-apidly

Terraform (and OpenTofu) provider for Apidly Cloud: servers, SSH keys, volumes, serverless endpoints and your own
templates, plus plan and template data sources, and a dry-run price quote for a server request (`apidly_server_quote`). Design and behaviour: [DESIGN.md](./DESIGN.md). Customer docs (draft):
`apps/web/content/en/docs/terraform.md`. Not published to any registry yet (DESIGN.md section 12).

This folder is not part of the pnpm/turbo workspace (no `package.json`), so `pnpm test` and `pnpm check` do not touch it.

## Build

Needs Go 1.25.8 or newer (see `go.mod`).

```sh
cd packages/terraform-provider
go build -o bin/terraform-provider-apidly .
```

## Test

Every test runs against `internal/fakeapi`, an in-process stub of the public API on `127.0.0.1`. Nothing reaches a
real host (`TestMain` refuses a non-loopback `APIDLY_API_URL`) and nothing costs money.

```sh
go vet ./...
go test ./...                                                     # offline, about 2 s: client, stub and resource tests
TF_ACC=1 go test ./...                                            # plus acceptance tests through terraform on PATH (about 25 s)
TF_ACC=1 TF_ACC_TERRAFORM_PATH=$(command -v tofu) go test ./...   # the same under OpenTofu
```

- **Acceptance tests** (`internal/provider/terraform_test.go`, `acceptance_test.go`, `binary_test.go`) run only with the
  standard `TF_ACC=1` switch and never download a binary: they use `TF_ACC_TERRAFORM_PATH`, else `terraform` or `tofu`
  from `PATH`, and are skipped when neither is installed. They cover create, read, update, replace, import and delete of
  every resource and data source, an empty plan after every apply, drift made in the stub, the staff-approval wait and
  its timeout, 402 / 409 / 429 answers, `timeouts`, a server with a volume destroyed together, `deletion_protection`, and
  sensitive values.
- **`binary_test.go`** builds the provider and drives the real CLI as separate processes with a `dev_overrides` file, as
  a user would: Ctrl-C (SIGINT) in the middle of an apply, and a check that the CLI output and a `TF_LOG=TRACE` log never
  contain the API key, an `env` value or the app password inside `connection_info`.
- **Contract check.** Every answer the stub sends is checked against the OpenAPI snapshot
  (`packages/sdk-js/tests/openapi.snapshot.json`): the operation exists, the status code is documented for it, and the
  JSON body matches the response schema. `TestReplaceRulesMatchTheAPI` checks that every attribute that changes in place
  is a field of the API's PATCH body and that every replacing attribute is not.

## Release (self-hosted)

The version is `Version` in `internal/provider/provider.go`. `node scripts/release/pack.mjs --terraform` builds the zips
into `apps/web/public/downloads/terraform/<version>/` (DESIGN.md section 12); customers install them through a filesystem
mirror with `source = "apidly.com/apidly/apidly"` (customer docs, "Install").

## Use a local build (dev override)

Point Terraform at the folder holding the binary with a CLI config file, kept outside the repository:

```hcl
# dev.tfrc
provider_installation {
  dev_overrides {
    "apidly.com/apidly/apidly" = "/absolute/path/to/packages/terraform-provider/bin"
  }
  direct {}
}
```

```sh
export TF_CLI_CONFIG_FILE=/absolute/path/to/dev.tfrc
terraform validate        # no terraform init needed with an override; makes no API call
```

In the configuration, use `source = "apidly.com/apidly/apidly"` (the address in `main.go`) and put that address in
`dev_overrides`. Terraform prints a "development overrides are in effect" warning; that is expected.

`terraform validate` only checks the configuration against the provider's schema. `plan` and `apply` call the API set by
`APIDLY_API_URL` (default `https://apidly.com`) with `APIDLY_API_KEY`, and `apply` creates real, billed resources.

To check the HCL examples of the docs page, copy each `hcl` block into its own `.tf` file in one scratch folder (replace
nothing) and run `terraform validate` there with the override above.
