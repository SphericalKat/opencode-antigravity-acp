# opencode-antigravity-acp

An OpenCode v2 plugin that wraps Google Antigravity's official, unmodified `agy acp` runtime as an OpenCode frontend provider.

Antigravity owns the agent loop, authentication, and core coding tools.
OpenCode acts as the frontend UI and optionally exposes custom OpenCode tools to `agy acp` over a local loopback Streamable HTTP MCP server.

## Requirements

- `opencode` v2.6+
- `agy` CLI (`1.5.1+`, authenticated via `agy` or `agy acp --login`)

## Setup

Clone the repo and install dependencies:

```bash
git clone https://github.com/SphericalKat/opencode-antigravity-acp.git
cd opencode-antigravity-acp
bun install
```

Add the plugin path to `plugins` in `~/.config/opencode/opencode.jsonc` (or your project's `opencode.jsonc`):

```jsonc
{
  "plugins": [
    "/path/to/opencode-antigravity-acp",
  ],
}
```

Or pass options:

```jsonc
{
  "plugins": [
    {
      "package": "/path/to/opencode-antigravity-acp",
      "options": {
        "command": "agy",
        "args": [],
        "autoApprove": true,
        "bridgeTools": "custom",
      },
    },
  ],
}
```

## Options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `command` | `string` | `"agy"` | Path or binary name for Antigravity CLI. |
| `args` | `string[]` | `[]` | Extra flags appended after `agy acp` (for example `["--sandbox"]` or `["--process-per-session"]`). |
| `mode` | `string` | unset | Default ACP mode (`"default"`, `"accept-edits"`, `"auto"`, `"plan"`). OpenCode's `plan` agent automatically selects `"plan"`. |
| `autoApprove` | `boolean` | `true` | Passes `--dangerously-skip-permissions` to `agy acp` and auto-approves permission requests. Set `false` to use Antigravity's CLI permission rules with interactive OpenCode approval forms. |
| `bridgeTools` | `"custom" \| "all" \| "none"` | `"custom"` | Exposes registered OpenCode tools to `agy acp` over a local Streamable HTTP MCP server (`127.0.0.1`). `"custom"` skips built-in file/shell tools that Antigravity already provides. |
| `includeTools` | `string[]` | unset | Allowlist of OpenCode tool names to expose via the MCP bridge. |
| `excludeTools` | `string[]` | unset | Denylist of OpenCode tool names to hide from the MCP bridge. |
| `providerId` | `string` | `"antigravity"` | Provider ID registered in OpenCode. |
| `providerName` | `string` | `"Antigravity (ACP)"` | Display name shown in OpenCode's model picker. |
