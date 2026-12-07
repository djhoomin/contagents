# MCP clients other than Claude

This note records what Codex, GitHub Copilot and Grok Build (formerly Cursor) need to call Contagents over MCP, for issue #104. I read each client's own docs, changelogs and, for Codex, its source on 6 December 2026, and then tested the three terminal clients against a local server on 6 and 7 December, as described under [Live test](#live-test). Most of these pages show no date, so the date of the newest changelog entry is given where there is one. Anything that neither the docs nor the test settle is marked **(unverified)**.

## Summary

Every client here can add Contagents as a remote Streamable HTTP server with a fixed `Authorization` header, which is how an agent principal's token works today, so a team on any of them can start with an agent token and the setup snippets in the README. Three things need care.

1. **Timeouts.** A `run` takes up to `runTimeoutMs`, which is ten minutes by default. Codex doesn't let progress extend its tool timeout, and Copilot keeps a call that sends progress alive only up to ten times its `timeout`, so both need a setting raised. The `grok` terminal tool already waits 100 minutes.
2. **Signing in as a person.** Codex and VS Code use a client ID document (CIMD) when the provider advertises it and Dynamic Client Registration (DCR) otherwise, and Grok Build, the Copilot CLI and JetBrains use DCR or a client the admin registers by hand. `scripts/keycloak.sh` trusts client ID documents only from claude.ai, so none of these can sign a person in yet. #108 tracks that.
3. **Cloud agents.** Codex cloud, the Copilot cloud agent and Grok Build's cloud agents run on their vendor's machines, so they reach only a server with a public https address, as claude.ai does. The Copilot cloud agent doesn't support OAuth for remote servers at all, so it needs an agent token.

Every client except the Copilot CLI documents only the older `initialize` handshake, and Codex has 2026-07-28 behind a flag that is off by default, so Contagents has to keep answering both.

## Clients

| | Codex CLI and IDE | Copilot in VS Code and the CLI | Copilot cloud agent | Grok Build desktop | `grok` terminal tool |
|---|---|---|---|---|---|
| Remote HTTP | Yes | Yes | Yes | Yes | Yes |
| Protocol | Handshake, 2026-07-28 behind a flag | CLI falls back from discovery to the handshake (inferred) | 2025-11-25 cited | Not stated | Not stated |
| Fixed header | `bearer_token_env_var` | `headers` with `${VAR}` | `headers` with a `COPILOT_MCP_` secret | `headers` with `${env:VAR}` | `--header` or `bearer_token_env_var` |
| Person sign-in | CIMD, then DCR, or a registered client, with `oauth_resource` | VS Code CIMD, then DCR. CLI DCR or `oauthClientId` | Not supported | DCR or a registered client | DCR, seen in the test |
| Tool timeout | `tool_timeout_sec`, 300 s in the code, progress ignored | `timeout`, 30 s or 180 s by default, progress extends it to ten times | Not documented | Not documented | `tool_timeout_sec`, 6000 s |
| Large results | Per-tool token limit | Over 20 KiB not passed to the model | Not documented | Not documented | Over 20,000 bytes saved to a file |
| Reaches a private server | Yes, it runs locally | Yes, it runs locally | Only from a self-hosted runner or Azure private networking | Desktop yes, cloud agents no | Yes, it runs locally |

### Codex

The CLI, the IDE extension and the ChatGPT desktop app share `~/.codex/config.toml` ([MCP](https://learn.chatgpt.com/docs/extend/mcp?surface=cli), [config reference](https://learn.chatgpt.com/codex/config-file/config-reference), newest [changelog](https://learn.chatgpt.com/docs/changelog?type=codex-cli) entry CLI 0.174.0 on 4 December 2026). A server takes `url` and `bearer_token_env_var`. Codex speaks the handshake at 2025-06-18, and the stateless 2026-07-28 lifecycle sits behind the `mcp_2026_07_28` feature flag, which is marked as under development (`codex-rs/features/src/lib.rs`).

The docs give a 60 second default for `tool_timeout_sec`, but the code uses 300 seconds (`codex-rs/codex-mcp/src/rmcp_client.rs`), and progress notifications are only logged, so a run longer than the timeout fails in Codex while it carries on in Contagents. Setting `tool_timeout_sec` above `runTimeoutMs` avoids that. I found no support for the tasks extension.

For sign-in, `codex mcp login <name>` reads the scopes from the 401 and Protected Resource Metadata, and registers with CIMD when the provider advertises `client_id_metadata_document_supported`, DCR otherwise, or a client given with `--oauth-client-id`. It sends the RFC 8707 `resource` only when `oauth_resource` is set, and Contagents accepts a token only when its audience is the MCP address, so that setting is needed. The callback is `http://127.0.0.1/callback` by default.

Codex cloud has no documented way to add an MCP server, and the docs say local servers "may not be available in the cloud" ([MCP, ChatGPT surface](https://learn.chatgpt.com/docs/extend/mcp?surface=chatgpt)). Its tasks run in a VM with an allow list of domains, and reach private networks only through Tailscale ([cloud environments](https://learn.chatgpt.com/docs/environments/cloud-environments)). I wouldn't promise Codex cloud support until someone has made it work.

### GitHub Copilot

VS Code, the Copilot CLI and JetBrains now run Copilot on one shared runtime, which reads `~/.copilot/mcp-config.json` or a workspace `.mcp.json` with a top-level `mcpServers` key. The older `.vscode/mcp.json` is deprecated and goes away in February 2027 ([VS Code MCP configuration](https://code.visualstudio.com/docs/agents/reference/mcp-configuration), VS Code 1.149 on 2 December 2026, [CLI reference](https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference), CLI 1.0.121 on 4 December 2026). A Business or Enterprise organization has to turn on the "MCP servers in Copilot" policy first, which is off by default ([extend Copilot Chat with MCP](https://docs.github.com/en/copilot/how-tos/provide-context/use-mcp/extend-copilot-chat-with-mcp)).

A server takes `type: "http"`, `url` and `headers`, which expand `${VAR}`. The `timeout` field covers discovery and tool calls, and a call that keeps sending progress stays alive up to ten times `timeout`. The reference says the default is 30 seconds and the [changelog](https://raw.githubusercontent.com/github/copilot-cli/main/changelog.md) for 1.0.115 says 180 seconds, so a team should set it to 120,000 ms, which keeps a run that sends progress alive for twenty minutes, twice the default `runTimeoutMs`. The CLI changelog mentions discovery cache hints and a legacy fallback, which suggests it speaks 2026-07-28 and falls back to the handshake.

VS Code signs a person in with a configured `oauthClientId`, then CIMD from `https://vscode.dev/oauth/client-metadata.json` when the provider advertises it, then DCR ([MCP API guide](https://code.visualstudio.com/api/extension-guides/ai/mcp)). The CLI uses DCR unless `oauthClientId` is set. Whether either sends the RFC 8707 `resource` is **(unverified)**.

The Copilot cloud agent, which used to be called the coding agent, takes `mcpServers` JSON in the repository settings with a required `tools` list, and its secrets must be named `COPILOT_MCP_*` ([extend the cloud agent with MCP](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/coding-agent/extend-coding-agent-with-mcp)). It doesn't support OAuth for remote servers, so it needs an agent token. It calls allowed tools without asking anyone. It runs on GitHub-hosted runners, which reach only public addresses, or on self-hosted runners or larger runners with Azure private networking, which can reach a private server once the integrated firewall is off ([agent environment](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/coding-agent/customize-the-agent-environment)). Listing `run` and `get_run` instead of `*` keeps it from calling `list_runs`, which it doesn't need.

### Grok Build, formerly Cursor

SpaceX bought Cursor in August, and on 30 November 2026 the Cursor desktop app became the Grok Build desktop app, while xAI's older `grok` terminal tool now runs the same agent harness ([announcement](https://grok.com/news/cursor-is-now-grok-build)). The docs moved to docs.grok.com and show no dates, and they still use `.cursor` paths.

The desktop app reads `url` and `headers` from `.cursor/mcp.json` or `~/.cursor/mcp.json`, with `${env:NAME}` in both ([MCP](https://docs.grok.com/build/agents-window/mcp)). Sign-in uses PKCE with Protected Resource Metadata and the RFC 8707 resource indicator, and registers through DCR, or through a client the admin sets with `auth.CLIENT_ID`. Its redirect addresses are `https://www.cursor.com/agents/mcp/oauth/callback` and `http://localhost:8787/callback`. The second is the port Contagents listens on by default, so a person running both on one machine may not be able to sign in **(unverified)**. Team admins can allow servers by URL and distribute them to everyone.

Grok Build's cloud agents read only servers configured on the web or for the team, and they call HTTP servers from Grok Build's backend, even when the agent runs on a self-hosted worker ([self-hosted machines](https://docs.grok.com/build/agents-window/help/ai-features/self-hosted-machines)). They therefore need a public https address.

The `grok` terminal tool reads `~/.grok/config.toml`, takes `grok mcp add --transport http` with `--header`, and also reads `.cursor/mcp.json` and `.mcp.json` ([MCP servers](https://docs.grok.com/build/features/mcp-servers)). Its `tool_timeout_sec` defaults to 6000 seconds, and results over 20,000 bytes are cut and saved to a file. It stores OAuth tokens in plain text in `~/.grok/mcp_credentials.json`, so an agent token in an environment variable is the safer choice there too.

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

The test didn't cover person sign-in, which #108 tracks, the Grok Build desktop app and its port 8787 callback, VS Code, or the cloud agents, which need a public address. Which protocol version each client spoke is also still open, because the server doesn't log it.
