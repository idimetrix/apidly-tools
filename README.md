# Apidly Cloud tools

[![apidly-mcp MCP server](https://glama.ai/mcp/servers/idimetrix/apidly-tools/badges/score.svg)](https://glama.ai/mcp/servers/idimetrix/apidly-tools)
[![AllMCPs Verified](https://allmcps.com/api/badge/apidly-cloud-mcp-server)](https://allmcps.com/mcp/apidly-cloud-mcp-server?verify=9f8e9cea-d69d-4076-b0e6-d6c2d922f028)
[![Listed on mcpservers.org](https://mcpservers.org/badge.svg)](https://mcpservers.org/servers/github-com-idimetrix-apidly-tools-tree-main-mcp)
[![M8ven Score](https://m8ven.ai/badge/mcp/idimetrix-apidly-tools-9dt7d4?v=f6bf0fe19bd8ba60eac9fa36eab6eb2a)](https://m8ven.ai/mcp/idimetrix-apidly-tools-9dt7d4?s=readme)

Open-source clients for [Apidly Cloud](https://apidly.com), managed GPU servers and serverless GPU endpoints billed by the second.

| Folder | What it is | Install |
|---|---|---|
| [`cli`](./cli) | `apidly` command-line tool: launch, stop and watch GPU servers, endpoints, volumes and billing from a terminal | `npm install -g --allow-remote=root https://apidly.com/downloads/apidly-cli-0.1.36.tgz` |
| [`mcp`](./mcp) | Model Context Protocol server (stdio) so an AI assistant can price, launch and manage GPU servers, read-only by default | `npm install -g --allow-remote=root https://apidly.com/downloads/apidly-mcp-0.1.27.tgz` |
| [`sdk-js`](./sdk-js) | JavaScript / TypeScript SDK for the REST API, no dependencies | `npm install --allow-remote=root https://apidly.com/downloads/apidly-sdk-0.1.36.tgz` |
| [`sdk-python`](./sdk-python) | Python SDK for the REST API | `pip install https://apidly.com/downloads/apidly-0.1.36-py3-none-any.whl` |
| [`terraform-provider`](./terraform-provider) | Terraform provider for servers, volumes, SSH keys and endpoints | build from source, see its README |

All of them talk to the public REST API documented at [apidly.com/docs/api-reference](https://apidly.com/docs/api-reference)
(OpenAPI: `https://apidly.com/api/v1/openapi.json`). Create an API key in the console and set `APIDLY_API_KEY`.

## Quick start

```bash
npm install -g --allow-remote=root https://apidly.com/downloads/apidly-cli-0.1.36.tgz
export APIDLY_API_KEY=...
apidly plans --available --min-vram 24
```

### MCP server in Claude Desktop, Cursor or any MCP client

```json
{
  "mcpServers": {
    "apidly": {
      "command": "apidly-mcp",
      "env": { "APIDLY_API_KEY": "..." }
    }
  }
}
```

Add `"args": ["--allow-writes", "--max-hourly-usd", "1.50"]` to let the assistant launch servers under a price cap.
Details: [mcp/README.md](./mcp/README.md) and [apidly.com/docs/mcp](https://apidly.com/docs/mcp).

## Public price feed

Every orderable configuration with its hourly price, disk rate and availability, no key needed:
`https://apidly.com/api/public/prices` (JSON, refreshed every 10 minutes).

## Licence

MIT, see [LICENSE](./LICENSE). The hosted service is covered by the [terms of service](https://apidly.com/legal/terms).
