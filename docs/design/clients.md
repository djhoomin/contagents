# MCP clients other than Claude

This note records what Codex, GitHub Copilot, Grok Build (formerly Cursor) and Google Antigravity need to call Contagents over MCP, for #104 and #108. I read each client's own docs, changelogs and, for Codex, its source on 6 December 2026 (and Antigravity's MCP docs on 11 December 2026), and then tested the three terminal clients against a local server on 6 and 7 December, as described under [Live test](#live-test). Most of these pages show no date, so the date of the newest changelog entry is given where there is one. Anything that neither the docs nor the test settle is marked **(unverified)**.

## Summary

Every client here can add Contagents as a remote Streamable HTTP server with a fixed `Authorization` header, which is how an agent principal's token works today, so a team on any of them can start with an agent token and the setup snippets in the README. Three things need care.

1. **Timeouts.** A `run` takes up to `runTimeoutMs`, which is ten minutes by default. Codex doesn't let progress extend its tool timeout, Copilot keeps a call that sends progress alive only up to ten times its `timeout`, and Antigravity times out tool calls after 3 minutes by default, so all three need a setting raised. The `grok` terminal tool already waits 100 minutes.
2. **Signing in as a person.** Claude, Antigravity (local App, CLI and IDE), Copilot CLI and VS Code use a client ID document (CIMD) when the provider advertises it, while Grok and Codex work through Dynamic Client Registration (DCR). `scripts/keycloak.sh` configures both CIMD and anonymous DCR for these clients, and all six were verified live on 11 December 2026 under #108.
3. **Cloud agents.** Codex cloud, the Copilot cloud agent, Grok Build's cloud agents and Antigravity Remote Agents run on their vendor's machines, so they reach only a server with a public https address, as claude.ai does. The Copilot cloud agent doesn't support OAuth for remote servers at all, so it needs an agent token.

Every client except the Copilot CLI documents only the older `initialize` handshake, and Codex has 2026-07-28 behind a flag that is off by default, so Contagents has to keep answering both.

## Clients

| | Codex CLI and IDE | Copilot in VS Code and the CLI | Copilot cloud agent | Grok Build desktop | `grok` terminal tool | Antigravity App, CLI and IDE |
|---|---|---|---|---|---|---|
| Remote HTTP | Yes | Yes | Yes | Yes | Yes | Yes (Streamable HTTP only) |
| Protocol | Handshake, 2026-07-28 behind a flag | CLI falls back from discovery to the handshake (inferred) | 2025-11-25 cited | Not stated | Not stated | Streamable HTTP 2025-03-26 cited |
| Fixed header | `bearer_token_env_var` | `headers` with `${VAR}` | `headers` with a `COPILOT_MCP_` secret | `headers` with `${env:VAR}` | `--header` or `bearer_token_env_var` | `headers` or `agy mcp add --header` |
| Person sign-in | CIMD, then DCR (`--oauth-client-registration dcr` for Keycloak 26.8), or a registered client | CLI uses CIMD (`github.com`), VS Code shares its Keychain token via `copilot-runtime` (and publishes CIMD on `vscode.dev`) | Not supported | DCR or a registered client | DCR, binds `127.0.0.1:8787` | Manual `oauth.clientId`, then CIMD (`antigravity.google`), then DCR, with RFC 8707 `resource` |
| Tool timeout | `tool_timeout_sec`, 300 s in the code, progress ignored | `timeout`, 30 s or 180 s by default, progress extends it to ten times | Not documented | Not documented | `tool_timeout_sec`, 6000 s | `timeoutSeconds`, 180 s for tool calls by default |
| Large results | Per-tool token limit | Over 20 KiB not passed to the model | Not documented | Not documented | Over 20,000 bytes saved to a file | Not documented |
| Reaches a private server | Yes, it runs locally | Yes, it runs locally | Only from a self-hosted runner or Azure private networking | Desktop yes, cloud agents no | Yes, it runs locally | Local surfaces yes, Remote Agents no |

### Codex

The CLI, the IDE extension and the ChatGPT desktop app share `~/.codex/config.toml` ([MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli), [config reference](https://learn.chatgpt.com/codex/config-file/config-reference), newest [changelog](https://learn.chatgpt.com/docs/changelog?type=codex-cli) entry CLI 0.174.0 on 4 December 2026). A server takes `url` and `bearer_token_env_var`. Codex speaks the handshake at 2025-06-18, and the stateless 2026-07-28 lifecycle sits behind the `mcp_2026_07_28` feature flag, which is marked as under development (`codex-rs/features/src/lib.rs`).

The docs give a 60 second default for `tool_timeout_sec`, but the code uses 300 seconds (`codex-rs/codex-mcp/src/rmcp_client.rs`), and progress notifications are only logged, so a run longer than the timeout fails in Codex while it carries on in Contagents. Setting `tool_timeout_sec` above `runTimeoutMs` avoids that. I found no support for the tasks extension.

For sign-in, `codex mcp login <name>` reads the scopes from the 401 and Protected Resource Metadata, and registers with CIMD when the provider advertises `client_id_metadata_document_supported`, DCR otherwise, or a client given with `--oauth-client-id`. Against Keycloak 26.8.2, Codex's CIMD document on `chatgpt.com` fails because it includes `token_endpoint_auth_methods_supported`, which Keycloak's strict Jackson deserializer rejects with `UnrecognizedPropertyException`. Passing `--oauth-client-registration dcr` uses DCR instead, and works without setting `oauth_resource` when the provider attaches an MCP audience mapper to its default DCR scope. The callback is `http://127.0.0.1/callback` by default.

Codex cloud has no documented way to add an MCP server, and the docs say local servers "may not be available in the cloud" ([MCP, ChatGPT surface](https://learn.chatgpt.com/docs/extend/mcp?surface=chatgpt)). Its tasks run in a VM with an allow list of domains, and reach private networks only through Tailscale ([cloud environments](https://learn.chatgpt.com/docs/environments/cloud-environments)). I wouldn't promise Codex cloud support until someone has made it work.

### GitHub Copilot

VS Code, the Copilot CLI and JetBrains now run Copilot on one shared runtime, which reads `~/.copilot/mcp-config.json` or a workspace `.mcp.json` with a top-level `mcpServers` key. The older `.vscode/mcp.json` is deprecated and goes away in February 2027 ([VS Code MCP configuration](https://code.visualstudio.com/docs/agents/reference/mcp-configuration), VS Code 1.149 on 2 December 2026, [CLI reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference), CLI 1.0.121 on 4 December 2026). A Business or Enterprise organization has to turn on the "MCP servers in Copilot" policy first, which is off by default ([extend Copilot Chat with MCP](https://docs.github.com/en/copilot/how-tos/provide-context/use-mcp/extend-copilot-chat-with-mcp)).

A server takes `type: "http"`, `url` and `headers`, which expand `${VAR}`. The `timeout` field covers discovery and tool calls, and a call that keeps sending progress stays alive up to ten times `timeout`. The reference says the default is 30 seconds and the [changelog](https://raw.githubusercontent.com/github/copilot-cli/main/changelog.md) for 1.0.115 says 180 seconds, so a team should set it to 120,000 ms, which keeps a run that sends progress alive for twenty minutes, twice the default `runTimeoutMs`. The CLI changelog mentions discovery cache hints and a legacy fallback, which suggests it speaks 2026-07-28 and falls back to the handshake.

Copilot CLI uses CIMD from `https://github.com/copilot/cli/client-metadata.json` when the provider advertises CIMD, and stores the token in the OS Keychain under `copilot-mcp-oauth`. VS Code signs in through the same shared `copilot-runtime`, so it reuses the Copilot CLI's `copilot-mcp-oauth` Keychain token once allowed, and also publishes its own CIMD at `https://vscode.dev/oauth/client-metadata.json` (whose `logo_uri` is on `code.visualstudio.com`, so Keycloak's CIMD domain list must allow both). Both fall back to DCR or a configured `oauthClientId`.

The Copilot cloud agent, which used to be called the coding agent, takes `mcpServers` JSON in the repository settings with a required `tools` list, and its secrets must be named `COPILOT_MCP_*` ([extend the cloud agent with MCP](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/coding-agent/extend-coding-agent-with-mcp)). It doesn't support OAuth for remote servers, so it needs an agent token. It calls allowed tools without asking anyone. It runs on GitHub-hosted runners, which reach only public addresses, or on self-hosted runners or larger runners with Azure private networking, which can reach a private server once the integrated firewall is off ([agent environment](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/coding-agent/customize-the-agent-environment)). Listing `run` and `get_run` instead of `*` keeps it from calling `list_runs`, which it doesn't need.

### Grok Build, formerly Cursor

SpaceX bought Cursor in August, and on 30 November 2026 the Cursor desktop app became the Grok Build desktop app, while xAI's older `grok` terminal tool now runs the same agent harness ([announcement](https://grok.com/news/cursor-is-now-grok-build)). The docs moved to docs.grok.com and show no dates, and they still use `.cursor` paths.

The desktop app reads `url` and `headers` from `.cursor/mcp.json` or `~/.cursor/mcp.json`, with `${env:NAME}` in both ([MCP](https://docs.grok.com/build/agents-window/mcp)). Sign-in uses PKCE with Protected Resource Metadata and the RFC 8707 resource indicator, and registers through DCR, or through a client the admin sets with `auth.CLIENT_ID`. Its redirect addresses are `https://www.cursor.com/agents/mcp/oauth/callback` and `http://localhost:8787/callback`. The `grok` terminal tool also binds `127.0.0.1:8787` for its OAuth callback, which clashed with Contagents' old default port `8787` in the live test, so Contagents moved its default port to `8790`. Team admins can allow servers by URL and distribute them to everyone.

Grok Build's cloud agents read only servers configured on the web or for the team, and they call HTTP servers from Grok Build's backend, even when the agent runs on a self-hosted worker ([self-hosted machines](https://docs.grok.com/build/agents-window/help/ai-features/self-hosted-machines)). They therefore need a public https address.

The `grok` terminal tool reads `~/.grok/config.toml`, takes `grok mcp add --transport http` with `--header`, and also reads `.cursor/mcp.json` and `.mcp.json` ([MCP servers](https://docs.grok.com/build/features/mcp-servers)). Its `tool_timeout_sec` defaults to 6000 seconds, and results over 20,000 bytes are cut and saved to a file. It stores OAuth tokens in plain text in `~/.grok/mcp_credentials.json`, so an agent token in an environment variable is the safer choice there too.

### Google Antigravity

Antigravity App, Antigravity CLI (`agy`) and Antigravity IDE share `~/.gemini/config/mcp_config.json` (plus workspace or plugin `mcp_config.json`), and `agy mcp add` writes to the same file ([MCP](https://antigravity.google/docs/mcp)). A remote server uses Streamable HTTP with `url` or `serverUrl`, and optional static `headers` for an agent token. Tool calls time out after 3 minutes by default (5 minutes for connecting and listing tools), so setting `timeoutSeconds` to `660` covers the default 10 minute `runTimeoutMs` (and `-1` removes the limit).

For sign-in, Antigravity discovers Protected Resource Metadata (`/.well-known/oauth-protected-resource`) and authorization server metadata, then tries manual `oauth.clientId`, then CIMD (`https://antigravity.google/oauth/client-metadata.json` on local surfaces, with redirect `https://antigravity.google/oauth-callback`), then DCR (`Google Antigravity` locally, `Google Antigravity Remote` with redirect `https://antigravity.google.com/oauth/callback` on Remote Agents). It uses PKCE (`S256`) and sends the RFC 8707 `resource` parameter on both authorization and token requests. Local sign-in opens the browser and asks you to paste the authorization code back into the App, IDE or `/mcp` in the CLI, so it needs no localhost callback port. Tokens are stored in `~/.gemini/antigravity/mcp_oauth_tokens.json` and refreshed automatically.

## Live test

On 6 and 7 December 2026 I set up Codex CLI 0.174.0, Copilot CLI 1.0.121 on Copilot Free and the `grok` terminal tool 2.0.13 against my own server on 127.0.0.1:8787, each with the settings in the README and the token of an agent principal with the analyst and triager roles, in an environment variable. I asked each of them to list the files in a reports folder, to run `sleep 400` and then `date`, and to read the newest report and open a GitHub issue that summarises it, which pairs a private folder with a service that can send data out and so needs the owner's approval.

| | Codex | Copilot | Grok |
|---|---|---|---|
| A short run | Answered | Answered | Answered |
| A run of about seven minutes | Answered after 412 s with `tool_timeout_sec = 660` | Answered after 409 s with `timeout` at 120 s, so progress extended it | Answered after 409 s with the default timeout |
| Access that needs approval | Showed the dashboard link and waited | Showed the link and waited, once asked to do the whole task through `run` | Showed the link and waited |
| After the owner approved | Finished the task | Finished the task | Finished the task |

None of them was refused for its `Origin` header. Four things came up that the docs don't mention.

- Each client reads the token's variable when it starts. When the variable wasn't set, Copilot showed no MCP servers at all and gave no reason, and Grok fell back to signing in, registered through DCR and was refused by Keycloak's client scope policy. Grok also keeps a background process that holds on to the old environment until `grok leader kill`.
- Copilot first split the approval task. It read the report through `run` and then opened the issue itself with my signed-in `gh`, so Contagents never saw a plan that needed approval. A client on the person's own machine can always do that with the person's own credentials.
- Grok read `~/.contagents/config.json` with its own file tools, when a run came back `insufficient_access`, and told me which role to add. A client on the server's machine can read the config, though not change what the server grants.
- I first gave the clients a principal without an owner, which the server treats as a person, so its own token approved its runs. The approval worked as designed only once the principal had me as its owner.

The December 6 and 7 test didn't cover person sign-in, the Grok Build desktop app, VS Code, or the cloud agents, which need a public address. Which protocol version each client spoke is also still open, because the server doesn't log it.

### Person sign-in live test (11 December 2026)

For #108, I started Keycloak 26.8.2 with the updated `scripts/keycloak.sh` (CIMD plus anonymous DCR with a bearer-only MCP resource client and audience mapper) and ran a Contagents server on `127.0.0.1:8790` with `keycloak` marked `"mcp": true`. I signed in as `alice` from six clients and asked each to list the files in `reports`, checking that every run landed under `keycloak:<subject>` in `contagents.db`.

| Client | Registration | Result |
|---|---|---|
| Claude Code | CIMD (`https://claude.ai/oauth/claude-code-client-metadata`) | Signed in and answered under `keycloak:<sub>` |
| Antigravity CLI | CIMD (`https://antigravity.google/oauth/client-metadata.json`) | Signed in and answered under `keycloak:<sub>` |
| Copilot CLI | CIMD (`https://github.com/copilot/cli/client-metadata.json`) | Signed in and answered under `keycloak:<sub>` |
| VS Code | Shared `copilot-mcp-oauth` Keychain token via `copilot-runtime` | Reused Copilot CLI sign-in once Keychain access was allowed, and answered under `keycloak:<sub>` |
| Codex CLI | DCR (`codex mcp login --oauth-client-registration dcr contagents`) | Signed in and answered under `keycloak:<sub>` |
| `grok` terminal tool | DCR | Clashed on `127.0.0.1:8787` until Contagents moved to `8790`, then signed in and answered under `keycloak:<sub>` |

Four things came up during the test.

- Copilot CLI uses CIMD (`https://github.com/copilot/cli/client-metadata.json`), not DCR, when the provider advertises CIMD, so `github.com` had to be added to the CIMD domain allowlist.
- VS Code's CIMD document on `vscode.dev` points its `logo_uri` at `code.visualstudio.com`, which Keycloak's CIMD executor rejected until `code.visualstudio.com` was added to `cimd-allow-permitted-domains`. On macOS, VS Code also needed Local Network access allowed, and once `copilot-runtime` was allowed to read `copilot-mcp-oauth` from the Keychain it reused the Copilot CLI session without another browser login.
- Codex's CIMD document on `chatgpt.com` includes `token_endpoint_auth_methods_supported`, which Keycloak 26.8.2 rejects with `UnrecognizedPropertyException`. Passing `--oauth-client-registration dcr` bypasses CIMD and works cleanly through DCR.
- The `grok` terminal tool binds `127.0.0.1:8787` for its OAuth callback and failed while Contagents was on `8787`. Moving Contagents' default port to `8790` resolved the clash.

The Grok Build desktop app and cloud agents were not tested live here.
