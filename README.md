<h1><picture><source media="(prefers-color-scheme: dark)" srcset="docs/logo-dark.svg"><img src="docs/logo-light.svg" alt="Contagents" width="272"></picture></h1>

<p>
<a href="https://github.com/djhoomin/contagents/actions/workflows/ci.yml"><img src="https://github.com/djhoomin/contagents/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
<a href="https://github.com/djhoomin/contagents/releases/latest"><img src="https://img.shields.io/github/v/release/djhoomin/contagents?display_name=tag&sort=semver" alt="Latest release"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/licence-Apache%202.0-2c3539" alt="Licence"></a>
<img src="https://img.shields.io/badge/node-%E2%89%A524-2c3539" alt="Node 24 or newer">
<a href="https://contagents.djhuman.net"><img src="https://img.shields.io/badge/tour-contagents.djhuman.net-f2c12e" alt="Tour"></a>
</p>

Contagents lets a team hand questions to AI agents on a machine they control, and gives each agent only the access that one question needs.

I built it because the usual way to give an agent access is to give it everything the person running it has, and that stops being safe once agents read documents, web pages and API responses that someone else wrote. One instruction hidden in a PDF can turn an agent holding your GitHub token and your whole file share into someone else's agent. Working out the right access by hand for every question is tedious enough that nobody does it, so Contagents does it for every question instead.

These are the choices that shape it.

- **Access is decided per question.** What a person may use is only the ceiling. Each question gets the smallest part of it that the job needs, so someone with ten folders still gives the agent one folder when the question is about one file.
- **A model proposes and code decides.** A planner model suggests the tools, packages, folders and services, and plain code checks that against the config. Anything beyond what the person asking holds needs another person's approval in the dashboard.
- **Agents are treated as hostile, along with everything they read.** Each run gets a fresh read-only container with no network except a broker, and the API keys stay in the broker, so a hijacked agent can misuse what its run was given and nothing more.
- **It runs on one host you control.** It needs Node and the Docker you already have, the server has no runtime dependencies, and with a local model your files never leave the machine.
- **It's built for a team.** People sign in with your identity provider, roles say what each group may use, every run is recorded, and teammates reach it through the dashboard, the CLI or MCP from Claude Code.

## How a question runs

```mermaid
flowchart LR
  T["Teammates<br/>dashboard, CLI or MCP"] -->|question and token| S
  subgraph host [Your host]
    S["Contagents server<br/>roles, approvals, run log"]
    P["Planner container<br/>no tools"]
    K{"Policy check<br/>plain code"}
    I[("Image store")]
    A["Agent container<br/>read-only, isolated network"]
    F[("Your folders")]
    B["Broker<br/>holds the keys"]
  end
  S -->|plan| P
  P -->|proposed access| K
  K -->|"beyond the asker's grants"| S
  K -->|allowed| I
  I -->|image| A
  F -.->|granted folders only| A
  A -->|model and service calls| B
  P --> B
  B --> X[Model provider or local model]
  B -->|allowed service rules| G[Services such as GitHub]
  A -->|answer| S
```

1. A bearer token identifies a principal, and `config.json` says what that principal may use.
2. A planner model with no tools proposes the tools, packages, folders and service rules for the query. It sees only what the caller holds.
3. Plain code checks the proposal against the policy. Anything outside it is denied.
4. The image comes from the hot store (local Docker), the cold store (a local registry), or a new build.
5. Pi runs on its own isolated network. The only thing it can reach is the broker, which holds the real keys and enforces the run's signed token.

## Set up

You need Node 24 or newer and Docker 28 or newer with the buildx plugin, on macOS or Linux. On Ubuntu, `sudo apt install docker.io docker-buildx` gives you Docker, and `sudo usermod -aG docker $USER` followed by logging out and in lets you use it without sudo, which is the same as giving you root. The `nodejs` package may be older than 24, so take Node from [nodejs.org](https://nodejs.org) instead. On macOS, keep this project and every granted folder inside your home folder, because Colima and Docker Desktop share only that by default. Rootless Docker and Docker with SELinux enforcement also work, as described under [Rootless Docker and SELinux](#rootless-docker-and-selinux).

```sh
git clone https://github.com/djhoomin/contagents
cd contagents
./install.sh
contagents service install
contagents run "What is in my data folder?"
```

`install.sh` links `contagents` into `~/.local/bin` and runs `contagents setup`. Setup checks the machine, asks for a model, a key, a folder and the address teammates will use, and makes a token for you as an admin, so the setup pages in the dashboard can do the rest. It writes to `~/.contagents`, or to `CONTAGENTS_HOME` if that is set. You can run it again at any time, and it never replaces a config or a key. `contagents doctor` repeats the checks.

To use GitHub, edit the `triager` role in `~/.contagents/config.json`, add it to a principal, and save `GITHUB_TOKEN` as described under [Keys](#keys), or use a [GitHub App](#github-app-tokens) so each run gets a token that expires within an hour.

Role, principal, folder and package changes apply to the next request. Services and secrets saved on the Services page apply to the next run, because saving restarts the broker. When runs are active, the secret is saved and the page asks you to save it again once they finish. Providers, keys and models saved on the Models page apply to the next run in the same way. Limit changes, and providers, services or secrets edited in the files, need a restart.

### Model providers

Setup asks which provider the planner and the agent should use, and offers Claude, OpenAI, Mistral and a local OpenAI-compatible server such as vLLM or Ollama. For a hosted provider it fills in the address and the key name, asks which models to use and saves the key in the configured store, and the Models page in the dashboard does the same later, so a team can move to another provider or try a different model for the agent without touching the file. The planner only picks the access for each run, so a smaller and faster model is usually enough there.

| Provider | API | Base URL | Key | Checked |
|---|---|---|---|---|
| Claude | `anthropic-messages` | `https://api.anthropic.com` | `ANTHROPIC_API_KEY` | 2026-12-06 |
| OpenAI | `openai-responses` | `https://api.openai.com/v1` | `OPENAI_API_KEY` | 2026-12-06 |
| Mistral | `mistral-conversations` | `https://api.mistral.ai` | `MISTRAL_API_KEY` | 2026-12-06 |

OpenAI uses its Responses API, because its newer models refuse tools while they reason on Chat Completions. The broker lets through only the input pi sends there, so OpenAI never stores the run, fetches a file or runs its hosted tools such as web search or remote MCP. Mistral has its own API because its models that think send their thinking in a form the OpenAI one can't read, and the broker allows only its chat completions endpoint, so Mistral's built-in connectors such as web search stay out of reach. Any other provider with an OpenAI-compatible Chat Completions API should work the same way when you add it on the Models page, but I've only checked the ones in the table. The broker refuses request fields it doesn't know, so a provider that needs other fields fails with a clear error in the run's timeline. A provider with a key must use https, or plain http to this machine, so a key never crosses a network unencrypted. `contagents doctor` asks each provider for the chosen model with its key, so a wrong key or a misspelled model name shows up there and not on the first run.

### Keys

Keys live in the store that `"secretStore"` in the config names. On macOS, setup offers the login Keychain, and on Linux with systemd 256 or newer it offers encrypted systemd credentials, which only your user on that machine can decrypt. With `"file"`, which is the default, keys are lines of `NAME=value` with no quotes in `~/.contagents/secrets.env`. Whatever the store, the server also reads `secrets.env`, but a key in the OS store wins, and keys saved on the Services page or in setup go to the configured store and are removed from the file. `contagents doctor` says where each key comes from without showing it. The broker gets only the keys that its providers and services name, in a Docker volume that is removed when the server stops, so `docker inspect` doesn't show them.

To move a key out of `secrets.env`, save it in the store, delete its line from the file, and restart with `contagents service install`. The Keychain item's service is `contagents-` followed by the instance name, which is `main` unless the config says otherwise, and `-w` at the end makes `security` ask for the value, so it never appears in your shell history.

```sh
security add-generic-password -s contagents-main -a ANTHROPIC_API_KEY -w
```

With systemd, `systemd-creds` reads the value from stdin and encrypts it into the `credentials` folder next to the config.

```sh
mkdir -m 700 -p ~/.contagents/credentials
read -rs KEY && printf %s "$KEY" | systemd-creds encrypt --user --name=ANTHROPIC_API_KEY - ~/.contagents/credentials/ANTHROPIC_API_KEY.cred; unset KEY
```

## Running in the background

`contagents service install` starts the server now and at every login, with launchd on macOS or a systemd user unit on Linux. It waits for Docker and restarts after a crash. Run it again after a `git pull` or a Node change to restart with the new version. `contagents service status`, `logs` and `uninstall` do what they say. To run in a terminal instead, use `contagents serve`.

On Linux, run `sudo loginctl enable-linger $USER` if the server should start at boot without a login.

## Upgrading

To move to a new release, run `git pull` in your clone, or `git checkout` the release's tag, and then `contagents service install` to restart the server on the new code. Your config, keys, past runs and schedules stay where they are, and the database adds anything new it needs when the server starts. Read the release notes first, because anything an upgrade needs you to do by hand is listed at the top under "Before you upgrade". Every night CI starts the latest release on a fresh home, asks it a question and then starts main on that same home, so an upgrade that would lose your runs or refuse your config fails there before it reaches a release.

Version 0.1.0 listened on port 8787, and later versions listen on 8790 unless the config sets `port`. Setup in 0.1.0 didn't write a port into the config, so a server installed with it moves to 8790 on upgrade. To keep the old address, add `"port": 8787` to `~/.contagents/config.json` before you restart. Otherwise, change your MCP clients, your dashboard bookmark and any reverse proxy to 8790.

## Sandboxing agents with gVisor

Plain containers share the host kernel, so a kernel exploit inside an agent would escape. [gVisor](https://gvisor.dev) gives each agent its own kernel in user space. Agent and planner containers use it when the config has `"runtime": "runsc"`. The broker and the image store stay on plain Docker, because they run only our code. Setup adds the line for a new config when Docker has gVisor, and `contagents doctor` checks that the runtime exists.

On Ubuntu, install it and register it with Docker.

```sh
curl -fsSL https://gvisor.dev/archive.key | sudo gpg --dearmor -o /usr/share/keyrings/gvisor-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" | sudo tee /etc/apt/sources.list.d/gvisor.list
sudo apt-get update && sudo apt-get install -y runsc
sudo runsc install && sudo systemctl reload docker
```

On macOS with Colima, run the same four commands inside the VM after `colima ssh`. Colima rewrites Docker's settings on every start, so also replace `docker: {}` in `~/.colima/default/colima.yaml` with the lines below.

```yaml
docker:
  runtimes:
    runsc:
      path: /usr/bin/runsc
```

Then add `"runtime": "runsc"` to `~/.contagents/config.json` and restart the server with `contagents service install`. On macOS, agents run as root inside the sandbox with every capability dropped, because the VM shows shared files as owned by root and gVisor enforces that owner. Files they write still belong to you on the Mac. Docker Desktop has not been tested with gVisor.

## Rootless Docker and SELinux

With rootless Docker, root inside a container is your own user on the host, so agents run as container root with every capability dropped, and their files still belong to you. Contagents detects rootless Docker by itself. Containers in rootless mode cannot reach services on the host's loopback address, so a local model server needs an address on another interface. gVisor together with rootless Docker has not been tested.

When Docker enforces SELinux labels, containers cannot read files labelled for your home folder. Contagents labels its own broker config for containers, and leaves your folders alone, because a label also changes what other programs may do with them. `contagents doctor` checks each granted folder and prints the command to run, which is `chcon -R -t container_file_t <folder>`. New files inherit the label, but files moved in from elsewhere keep their old one, so run the command again after moving files in, or make the label permanent with `semanage fcontext` and `restorecon`. Agents still run confined as `container_t`.

On Ubuntu with the `docker.io` package, these commands switch to rootless Docker. They stop the root daemon and take you out of the `docker` group, because a user who can still reach root Docker gains nothing from rootless mode. Run them before `contagents service install`, or restart the service afterwards.

```sh
sudo apt install rootlesskit slirp4netns uidmap
sudo systemctl disable --now docker.service docker.socket containerd
sudo gpasswd -d $USER docker
PATH=/usr/share/docker.io/contrib:$PATH dockerd-rootless-setuptool.sh install --force
systemctl --user enable docker
docker context create rootless --docker host=unix:///run/user/$(id -u)/docker.sock
docker context use rootless
sudo loginctl enable-linger $USER
```

`--force` is needed because the root daemon's socket file stays behind after it stops. The setup tool ends with an error that it cannot find `docker` next to itself, which is harmless with this package.

With Docker's own `docker-ce` packages, which include `docker-ce-rootless-extras`, these commands follow [Docker's rootless guide](https://docs.docker.com/engine/security/rootless/). The setup tool creates the `rootless` context and switches to it by itself.

```sh
sudo apt install uidmap dbus-user-session
sudo systemctl disable --now docker.service docker.socket
sudo rm -f /var/run/docker.sock
dockerd-rootless-setuptool.sh install
sudo loginctl enable-linger $USER
```

If another rootless containerd runs for your user, such as the one Lima starts for nerdctl, stop it first, because rootless Docker connects to it and then every container fails to mount.

Both setups pass the full test suite, rootless Docker on Ubuntu 24.04 and 26.04 with `docker.io` and on Ubuntu 26.04 with `docker-ce`, and SELinux on Fedora 44. Under rootless Docker, run the tests with `TEST_HOST` set to the host's own network address, such as `TEST_HOST=$(hostname -I | cut -d' ' -f1)`, because the containers cannot reach the test's fake model on the loopback address.

## Watching runs

`contagents run` shows each step as it happens and streams the answer. `contagents runs` lists your recent runs with time and cost. `contagents show <run-id>` shows a timeline with the plan, image, model calls, tool calls, service calls and refusals. Add `--json` to `run` or `show` for scripts.

Everything stays in `state/contagents.db` on this machine. It holds queries, answers and the first 500 characters of each tool call, and it does not hold tool output. Costs are pi's estimates, and local models show none.

Runs and their events are deleted after `retentionDays`, which is 90 unless you change it in `config.json`. Set it to 0 to keep everything. Cleanup happens when the server starts and once a day.

### Follow-up questions

`contagents run --continue "and what about Q4?"` follows up on your most recent run. Over the API, send `"continue": "<run-id>"` with the query, and the dashboard has an "Ask a follow-up" button on answered runs. The planner and the agent see the questions and answers of up to five earlier answered turns in that conversation, as untrusted text. Each turn is planned and authorised again, so access never carries over from one turn to the next. Only the caller who started a conversation can continue it, and the response names it in `session`.

### Dashboard

Open http://127.0.0.1:8790 in a browser and paste the token from `~/.contagents/token`. The page lists your runs, shows each run's timeline and answer, follows a running run as it goes and lets you ask a question. A run waiting for approval shows the exact access and an Allow button. The token stays in that browser tab only, and the page sees the same runs as the CLI. The server answers only to the host names `127.0.0.1`, `localhost` and `[::1]`, so another website cannot reach it through a DNS trick, and also to `publicUrl` when one is set.

You can attach up to 5 files, 10 MB in all, to a question, such as a spreadsheet, a PDF, a text file or an image. They go into a folder of that conversation only, which its runs and follow-ups can read and nothing else can, and which the planner offers like any other folder. The folder is removed a day after the conversation's last run. An uploaded file counts as private data, so a plan that pairs it with a service that can send data out needs approval first. A configured folder cannot be called `upload`.

In the dashboard, choose the files under the question. From the terminal, add `--file <path>` once for each file, as in `contagents run --file q3.pdf --file sales.xlsx "how do these compare?"`. Over the API and in the MCP `run` tool, send `"files": [{"name": "q3.pdf", "data": "<base64>"}]` with the query. All three go through the same checks on names, types, count and size.

A question with files always gets read access to its own upload folder, even if the planner leaves it out. Spaces and brackets in file names become underscores when the files are saved, so an agent never has to quote their paths. Small local models often forget the package for a type such as PDF, so a package can list the file extensions it opens in `reads`, as in `"poppler": { "manager": "apt", "spec": "poppler-utils", "description": "Reads PDF files, with pdftotext and pdfinfo", "reads": ["pdf"] }`. Setup adds `poppler` for PDFs and `xlsx2csv` for Excel `.xlsx` files, both granted to the `analyst` role. Older `.xls` files have no reader yet. When a plan grants a folder with files of that type and no package that reads them, the server adds the package and `bash`, as long as the caller's role grants both, and the plan is then checked like any other. A plan with a package and no `bash` also gets `bash`, because a package is only usable through it.

### Setup pages

An admin sees a Setup tab in the dashboard, where they can change the config without editing the file. Admin access comes only from the config file. Setup gives it to the first principal. A principal gets it with `"admin": true`, and a provider can name one group with `"admin": "<group>"`, whose members are admins. An agent cannot be an admin. Because the config is the policy, an admin can give themselves any access, so keep the list short.

Each change from the dashboard is checked like the file itself, and a change that would make the config invalid is refused with the reason. The server keeps the previous file as `config.json.bak` and records who changed what, which the Changes page shows. If someone edits the file while a page is open, the page's next change is refused, and it asks you to reload. Admin access and token hashes can only be changed in the file.

A service's `baseUrl` must use https, or plain http to this machine as `localhost` or `host.docker.internal`, which is how the broker reaches the host. This holds for the file and for every page, so a secret never crosses a network unencrypted by accident. Under rootless Docker, `host.docker.internal` is not the host, so a service on the host needs the host's own address and `"plainHttp": true` on the service in the file. Use that flag only for a host on a network you trust.

### Exporting traces

To send each run as an OpenTelemetry trace to Jaeger, Phoenix, Langfuse or another OTLP backend, add a `telemetry` block to the config and restart the server.

```json
"telemetry": { "url": "http://localhost:4318", "headers": { "authorization": "Basic ${LANGFUSE_AUTH}" }, "content": false }
```

Each run becomes one trace, with spans for planning, the image, the agent, every model call, every tool call and every service call. Model spans follow the OpenTelemetry GenAI conventions for model names and token counts, and cost is in `contagents.cost_usd`. A header value can name a secret as `${NAME}`, and the server reads it from the [key store](#keys). Export is off unless `url` is set. With `content` off, which is the default, queries, answers, tool arguments, service URLs and the agent's reasons stay on this machine. Export runs after the run finishes, so a slow or failing backend never delays an answer.

## Agents over MCP

Other agents, such as Claude Code, can hand work to Contagents through MCP at `http://127.0.0.1:8790/mcp`. Each agent gets its own principal with an `owner`, the person who approves its extra access, and its roles must be a subset of the owner's.

```json
"principals": {
  "dj": { "tokenSha256": "<hash>", "roles": ["analyst", "triager"] },
  "dj-claude-code": { "tokenSha256": "<hash>", "roles": ["analyst"], "owner": "dj" }
}
```

Run `contagents token` to make the agent's token and hash, add the principal, and add the server to Claude Code.

```sh
claude mcp add --transport http contagents http://127.0.0.1:8790/mcp --header "Authorization: Bearer <agent token>"
```

The server offers three tools. `run` takes a query and an optional `continue`, and reports progress while it works. `get_run` and `list_runs` read the agent's own runs. There is no tool for approving access. When a run needs more, the agent gets the exact access and a link to that run in the dashboard, and only the owner can approve it there. An owner who signs in through a provider is named `<provider>:<sub>`, which `contagents login` prints. Their roles come from their groups, so the server checks the agent's roles against them only when they approve, and refuses an approval for access they do not hold themselves. The approved run still runs as the agent, with the agent's grants, and records who approved it. The owner sees the agent's runs in the dashboard and through the API, and the agent sees only its own.

The endpoint speaks MCP revision 2026-07-28 and the older handshake, without sessions, and it refuses browser requests. Closing the connection cancels the run. Claude Code gives up on a tool call after five quiet minutes, and Contagents sends progress at least once a minute to stay inside that. The design is in [docs/design/mcp.md](docs/design/mcp.md).

### Codex, Copilot, Grok Build and Antigravity

Codex, GitHub Copilot, Grok Build (which used to be Cursor) and Google Antigravity add Contagents the same way, either with an agent token in an environment variable such as `CONTAGENTS_TOKEN`, or by leaving the token header out and signing in as a person through the identity provider (see [Signing in from MCP clients](#signing-in-from-mcp-clients)). Each client except the `grok` terminal tool gives up on a tool call sooner than a long run takes, so raise its timeout above `runTimeoutMs`. What each client supports, with links to its docs, is in [docs/design/clients.md](docs/design/clients.md).

For Codex, add this to `~/.codex/config.toml`. Codex doesn't let progress extend `tool_timeout_sec`, so it has to cover the whole run. Leave `bearer_token_env_var` out to sign in as a person instead.

```toml
[mcp_servers.contagents]
url = "http://127.0.0.1:8790/mcp"
bearer_token_env_var = "CONTAGENTS_TOKEN"
tool_timeout_sec = 660
```

For Copilot in VS Code, JetBrains or the Copilot CLI, add this to `~/.copilot/mcp-config.json` or a workspace `.mcp.json`. A call that sends progress stays alive for ten times `timeout`. A Business or Enterprise organization has to turn on the "MCP servers in Copilot" policy first. Leave `headers` out to sign in as a person instead.

```json
{ "mcpServers": { "contagents": { "type": "http", "url": "http://127.0.0.1:8790/mcp",
  "headers": { "Authorization": "Bearer ${CONTAGENTS_TOKEN}" }, "tools": ["*"], "timeout": 120000 } } }
```

For the `grok` terminal tool, add this to `~/.grok/config.toml`. `grok mcp add --header` would write the token itself into that file. Leave `bearer_token_env_var` out to sign in as a person instead.

```toml
[mcp_servers.contagents]
url = "http://127.0.0.1:8790/mcp"
bearer_token_env_var = "CONTAGENTS_TOKEN"
```

For the Grok Build desktop app, add this to `~/.cursor/mcp.json`.

```json
{ "mcpServers": { "contagents": { "url": "http://127.0.0.1:8790/mcp", "headers": { "Authorization": "Bearer ${env:CONTAGENTS_TOKEN}" } } } }
```

For Antigravity App, CLI (`agy`) or IDE, add this to `~/.gemini/config/mcp_config.json` (or run `agy mcp add contagents http://127.0.0.1:8790/mcp`). Antigravity times out tool calls after 3 minutes by default, so set `timeoutSeconds` above `runTimeoutMs`. Leave `headers` out to sign in as a person instead.

```json
{ "mcpServers": { "contagents": { "serverUrl": "http://127.0.0.1:8790/mcp", "timeoutSeconds": 660,
  "headers": { "Authorization": "Bearer <agent token>" } } } }
```

Each client that uses `CONTAGENTS_TOKEN` reads it when it starts, so export it in the terminal you start the client from. Without it, Copilot leaves the server out without saying why, and Grok falls back to signing in through the identity provider. Grok keeps a background process that holds on to the old environment, so run `grok leader kill` after changing its config or environment. Give a static token to an agent principal with an owner, because only an agent's owner approves its extra access, and a principal without an owner approves its own. A client that runs on your machine can still use your own credentials, such as a signed-in `gh`, to do part of a task outside Contagents, so ask it to do the whole task through the `run` tool.

The Copilot cloud agent, Codex cloud, Grok Build's cloud agents and Antigravity Remote Agents run on their vendor's machines, so they need the server's public https address (see [A public address for a team](#a-public-address-for-a-team)). For the Copilot cloud agent, save `Bearer <agent token>` as a repository secret named `COPILOT_MCP_CONTAGENTS_AUTH`, and add the server in the repository's Copilot cloud agent settings with `"headers": { "Authorization": "$COPILOT_MCP_CONTAGENTS_AUTH" }` and `"tools": ["run", "get_run"]`. It calls tools without asking anyone, so give it an agent principal with a narrow role. I haven't found a documented way to add an MCP server to Codex cloud.

### Signing in from MCP clients

Claude, Antigravity, GitHub Copilot (CLI and VS Code), Codex and Grok Build can sign a person in through the identity provider instead of using an agent token. Mark the provider they should use with `"mcp": true`.

```json
"oidc": {
  "keycloak": { "issuer": "https://id.example.com/realms/contagents", "clientId": "contagents", "mcp": true, "roles": { "analysts": ["analyst"] } }
}
```

A request to `/mcp` without a token gets a 401 that points to `/.well-known/oauth-protected-resource/mcp`, which names that provider. The client signs the person in there and sends an access token whose audience is the MCP address, such as `https://contagents.example.com/mcp`. The server accepts a provider token at `/mcp` only with that audience, and the rest of the API refuses it, so no MCP client can use its token to approve access. The person is named `<provider>:<subject>`, as in the dashboard, and their runs and approvals are the same ones they see there. Agent tokens keep working.

Clients register with the provider in two ways, depending on the client.

- **Client ID metadata documents (CIMD):** Claude (`claude.ai`), Antigravity (`https://antigravity.google/oauth/client-metadata.json`), Copilot CLI (`https://github.com/copilot/cli/client-metadata.json`) and VS Code (`https://vscode.dev/oauth/client-metadata.json`) identify themselves with a published HTTPS document. In Claude Code and Antigravity CLI, run `/mcp` and choose Authenticate. In Copilot CLI, launch `copilot` without a static `headers` block in `~/.copilot/mcp-config.json`, and VS Code reuses that `copilot-mcp-oauth` Keychain token through the shared `copilot-runtime`. claude.ai and Claude Desktop connect from Anthropic's cloud, so both the server and the provider need public https addresses (see [A public address for a team](#a-public-address-for-a-team)).
- **Dynamic Client Registration (DCR):** Grok and Codex register dynamically. Grok's local OAuth callback binds `127.0.0.1:8787`, which is why Contagents listens on `8790` by default. A server that still listens on 8787 has to move to another port before Grok can sign in on the same machine. For Codex against Keycloak 26.8, run `codex mcp login --oauth-client-registration dcr contagents`, because Keycloak 26.8 rejects an extra field (`token_endpoint_auth_methods_supported`) in Codex's CIMD document.

`scripts/keycloak.sh` sets up both CIMD and anonymous DCR in Keycloak 26.8 with its experimental `cimd` and `resource-indicators` features. It registers `<CONTAGENTS_URL>/mcp` as a bearer-only resource client, attaches a `groups` and MCP audience mapper to the default scope for dynamically registered and CIMD clients (leaving the `contagents` dashboard client separate), restricts anonymous DCR to loopback and known client callback domains, and allows CIMD documents from `claude.ai`, `antigravity.google`, `github.com`, `vscode.dev` (plus `code.visualstudio.com` for its logo), `chatgpt.com` and `openai.com`. I haven't set this up with Entra ID or Okta yet.

## Scheduled runs

The server can start runs by itself. Each schedule in the config names a principal, a query and a time in five-field cron form, read in the server's local time.

```json
"schedules": {
  "weekly-tickets": { "principal": "dj", "query": "Summarise last week's tickets in tickets/", "cron": "0 9 * * 1" }
}
```

A scheduled run goes through the same planner and policy as any other run and shows in the history under its principal. When it needs more access, it waits for approval in the dashboard and does not retry by itself. The server checks the principal on every tick, so removing the principal from the config stops its schedules. A new schedule waits for its next time. A time missed while the server was down or the machine slept runs once when the server catches up, however many times were missed, as long as the gap is under 31 days. A server already at its run limit tries again on the next minute. The cron fields accept `*`, numbers, ranges, lists and steps, and Sunday is 0 or 7. Names such as `MON` are not accepted.

Set `"paused": true` on a schedule to stop it without removing it. A paused schedule does not run, and when it is resumed it waits for its next time instead of catching up on the times it missed. Admins can also manage schedules on the Schedules page in the dashboard's Setup tab. The page shows each schedule's next run time and links to the run it last started. While a cron time is typed, the form shows the next three times it matches. "Run now" starts the schedule's query straight away as its principal and leaves the next run time as it was.

## Signing in with an identity provider

People can sign in with an OIDC provider instead of a static token, and their groups in that provider decide their roles. Each provider goes under `oidc`, and `roles` maps a value of the token's `groups` claim to Contagents roles.

```json
"oidc": {
  "keycloak": { "issuer": "http://localhost:18080/realms/contagents", "clientId": "contagents", "roles": { "analysts": ["analyst"] } }
}
```

Run `contagents login` to sign in from the terminal with the device flow. It saves the token in `~/.contagents/login.json` and refreshes it, and `contagents logout` removes it. The dashboard shows a "Sign in with" button for each provider, and the provider must allow `http://127.0.0.1:8790/v1/login/callback` as a redirect, plus `<publicUrl>/v1/login/callback` when the server has a public address. The page renews its token a minute before it expires through `POST /v1/login/refresh`, because its content security policy keeps it from calling the provider itself. The provider's refresh token has to outlive the access token, so in Keycloak keep the access token lifespan shorter than the SSO session idle time, which is 30 minutes by default. A caller signed in this way is named `<provider>:<subject>` in the history.

The server checks the signature against the provider's published keys, which it fetches again when a token names an unknown key, at most once a minute, and keeps the last good keys if a fetch fails. It also checks the issuer, the audience (`audience`, or `clientId` when it is not set) and the expiry. It accepts RS256 and ES256 by default, and `algorithms` can add EdDSA. Roles follow the config on every run, so removing a mapping denies the next run. Set `"token": "access"` for providers that issue JWT access tokens for an API, and `"claim": "email"` for providers without groups, such as Google, where only verified addresses count. Issuers must use https, except on a loopback host. Static tokens keep working for scripts and agents.

`scripts/keycloak.sh` starts a local Keycloak with a test realm for trying this, with the user `alice` in the `analysts` group.

## API

All routes are on 127.0.0.1 and need a bearer token. Teammates on other machines reach them through a public address, as the next section describes.

- `POST /v1/runs` takes `{"query": "..."}`, with optional `"files": [{"name": "report.pdf", "data": "<base64>"}]`, and returns `run_id`, `status`, `answer`, `plan` and `cache` (`base`, `hot`, `cold` or `built`). With `Accept: application/x-ndjson` it returns one event per line and ends with a `result` line that carries the status in `code`.
- `GET /v1/runs` lists your last 50 runs.
- `GET /v1/runs/<id>` returns one of your runs with its events.
- `GET /v1/login` lists the sign-in providers without needing a token.

## A public address for a team

The server only listens on 127.0.0.1, so teammates on other machines reach it through a TLS proxy on the same host. Set the address they use in the config and restart the server.

```json
"publicUrl": "https://contagents.example.com"
```

The server then answers to that host name as well as the local ones, sends people who sign in through the proxy back to `https://contagents.example.com/v1/login/callback`, and puts the public address in approval links and in the `claude mcp add` command the People page shows. It refuses a public address that is not https, because tokens would cross the network in the clear. Requests under any other host name are still refused.

[Caddy](https://caddyserver.com) gets a certificate by itself and keeps the original host name, so this is the whole Caddyfile.

```
contagents.example.com {
	reverse_proxy 127.0.0.1:8790 {
		flush_interval -1
	}
}
```

On a host that teammates reach, use [rootless Docker](#rootless-docker-and-selinux). With the usual Docker, anyone who can use Docker is root on the host, so a bug in Contagents or someone who takes over the server could take over the host as well. With rootless Docker they only get the rights of the user that runs Contagents. `contagents doctor` warns when a server with a public address uses root Docker.

`flush_interval -1` passes run progress on as it happens, which keeps MCP clients from giving up on a long run. With nginx, set `proxy_set_header Host $host`, `proxy_buffering off` and a `proxy_read_timeout` longer than `runTimeoutMs`. `contagents doctor` checks that the dashboard answers at the public address. People sign in through an identity provider there, and agents use their static tokens. A teammate who uses the CLI sets `CONTAGENTS_URL` to the public address and `CONTAGENTS_TOKEN` to the token from the People page, or runs `contagents login`.

The identity provider has to be reachable at its issuer address from both the server and the teammates' browsers, and that address must use https. Add `https://contagents.example.com/v1/login/callback` to the provider's allowed redirects. A Keycloak on the same host needs `--hostname` set to its public https address and `--proxy-headers=xforwarded` behind the proxy, so that the issuer in its tokens matches the one in the config. Expose only its `/realms/` and `/resources/` paths, which keeps the admin console off the internet.

## When access is missing

An agent that lacks a tool or package can say so. The router then plans once more and starts a second container, and the response has `escalated`, `first_plan` and `missing`. The second plan may add tools and packages within your grants. It may not add a folder, a write mode or a service rule, because the agent's reason could come from a hostile document.

When the second plan adds a folder, a write mode or a service rule, or the first run had a writable folder or a service method other than GET, the run stops with HTTP 409 and status `needs_access`. The response lists the exact additions in `adds`. In a terminal, `contagents run` shows them and asks whether to allow them for one run. You can also run `contagents approve <run-id>` later, or send `POST /v1/runs/<run-id>/approve`. The approved run uses the proposed plan without calling the planner again, and the response names the stopped run in `approved_from`.

An approval works once, only for the caller who made the run, and only within 15 minutes. Policy is checked again first, so it can never exceed your grants. When `repeats_changes` is true, the first run could have changed data, and approving runs the query again from the start.

## Pinned tools

You can add your own tools as pi extensions. Write the tool as one TypeScript file that imports only `node:` built-ins and `typebox`, read it carefully, and run `contagents tools add <file>`. That copies it to `~/.contagents/tools/<sha256>/tool.ts` and prints a config entry like this one.

```json
"tools": { "echo_x": { "sha256": "9f2c...", "description": "Echoes text back.", "packages": [] } }
```

Paste it into `config.json` with a description in your own words, because the planner sees that description, and add the tool's name to a role's `tools`. The planner can then choose the tool like a built-in one. The runner mounts its folder read-only and loads it into pi, and `packages` lists catalogue packages the tool needs, which a plan must then include. If the file changes after you pinned it, plans that use the tool are refused with 403 until you pin the new version, and every other run keeps working.

Review the code before you pin it. A pi extension runs with pi's full rights inside the container, so it can override a built-in tool, change other tools' inputs and results, and use any service the plan allows. The container and the broker stay the boundary. The design for tools that an agent writes and a person approves is in [docs/design/agent-written-tools.md](docs/design/agent-written-tools.md), and this is its first stage.

## Subfolders

A plan can narrow a folder to a subfolder, such as `reports/2024`, when the query names one. A role can also grant just a subfolder, for example `"folders": { "reports/2024": "ro" }`. A subfolder plan is allowed when a granted folder or a wider granted subfolder covers it with the same or a stronger mode, and the agent then sees only that subfolder at `/work/reports/2024`. Contagents mounts it through a Docker volume with `volume-subpath`, so Docker itself resolves the path and refuses a symlink that leads out of the folder. A path segment must start with a letter or digit, so `..` and hidden folders cannot be named.

## GitHub App tokens

A personal GitHub token works everywhere you do for as long as it lives, so a GitHub service can sign in as a GitHub App instead. The broker then holds the App's private key and asks GitHub for an installation token the first time a run calls the service. That token expires within an hour, works only on the repos named in the run's rules, and has only the permissions those rules need, such as issues read for a `GET` on `/repos/acme/app/issues`. A rule outside `/repos/<owner>/<repo>` keeps every repo the App is installed on, and a path whose permission Contagents doesn't know, such as `/repos/acme/app/hooks`, keeps the App's own permissions. The run's timeline says which repos and permissions the token covered, and never shows the token.

Create a GitHub App with the permissions your roles need, install it on the repos they use, and download a private key. The App ID is on the App's settings page, and the installation ID is the number at the end of the installation's settings URL. Replace `secretEnv` in the service's `auth` with the App, and save the private key under the name `keyEnv` gives, as described under [Keys](#keys). The Services page also accepts the key pasted as it is.

```json
"auth": { "header": "authorization", "prefix": "Bearer ", "githubApp": { "appId": "123456", "installationId": "78901234", "keyEnv": "GITHUB_APP_KEY" } }
```

In `secrets.env` the key goes on one line with `\n` where its line breaks were, which `awk 'NF {printf "%s\\n", $0}' key.pem` prints.

## Private data and outside services

An agent that reads private files and can also write to an outside service could send those files out, for example because a document it read told it to. A plan that pairs the two therefore stops with `needs_access` and waits for approval, in the same way as missing access. The response lists the risky pair in `flow`, and the terminal shows it before asking. Every folder counts as private and every service as external, unless the config marks a folder with `"private": false` or a service with `"external": false`. Services limited to GET do not trigger the stop.

## Plan cache

A repeated query reuses its plan for a day and skips the planner, and the progress shows "Reused a plan". The cache key covers the caller, the planner model, the caller's grants, the catalogue, the file types in granted folders and the exact query, so a change to any of them plans again. A cached plan is still checked against current policy before it runs. Only a plan whose run answered without extra access is kept, and a cached plan that later fails or escalates is dropped.

## Image cleanup

When the server starts, before it accepts requests, it removes images that no request can reach any more. These are images built on an old base, or from a package that changed or left the catalogue. It also removes images unused for `coldDays`, which is 30 unless you change it, and 0 turns off the age limit. A removed image is rebuilt when it is next needed.

Images also expire, so that they pick up security patches. An image built more than `maxImageDays` ago, which is 30 unless you change it, is rebuilt without the build cache the next time a run needs it, and the rebuilt image replaces the old one in both stores. The base image is rebuilt in the same way when the server starts. Operating system patches in the underlying Node image need a new pinned digest, and `contagents doctor` warns when that digest is older than `maxImageDays`. Run `scripts/bump-base.sh` to pin the newest one, then restart the server. Every image is rebuilt once after that. Setting `maxImageDays` to 0 turns expiry off.

Docker's build cache is shared with your other projects and is left alone.

## Limits

Without gVisor, containers share a kernel, so a kernel exploit would escape. gVisor narrows this to a gVisor bug. The router can control Docker, which makes it equivalent to root on its host. An agent with private data and a writable service can move data between them within the caller's grants. The [threat model](docs/threat-model.md) explains what Contagents protects against and what it assumes, and [SECURITY.md](SECURITY.md) says how to report a vulnerability privately. The [GitHub issues](https://github.com/djhoomin/contagents/issues) list the deferred work.

## Tests

`npm run test:unit` needs only Node. `npm test` also needs Docker, and it uses a fake model so it needs no key. It first runs `npm run check`, which type-checks the server, the broker, the tests and the dashboard script, so run `npm install` once to get TypeScript. TypeScript is only a development dependency, and Contagents itself still runs with no dependencies. The two pi extensions in `image/` are left out of the check, because their types come from pi inside the image.

## Licence

Contagents is licensed under the [Apache License 2.0](LICENSE), and the copyright is mine, as [NOTICE](NOTICE) says. The dashboard fonts are under the SIL Open Font License, and their licence files are in `web/fonts`.
