# Agent-written tools

Design note for [issue 6](https://github.com/djhoomin/contagents/issues/6). Status is proposed, and nothing here is built yet.

## Summary and recommendation

A builder agent writes a pi extension in a sandbox with no private data, the host runs its tests in a second container with no network, and a person approves it from the command line. Approval pins the tool by the SHA-256 of its files in `config.json`, and a role must name the tool before any plan can use it. At run time the host checks the hash again, mounts the tool's folder read-only and loads it with `-e`.

The central fact is that a pi extension is arbitrary code inside the pi process. It can do everything the `bash` tool can do, and it can also rewrite the inputs and results of every other tool in the run. A custom tool in a plan therefore carries at least the power of `bash`, and the container, the mounts and the broker remain the only security boundary. Review decides whether the code is honest. The boundary decides how much harm dishonest code can do.

I recommend four stages. Stage one loads hand-placed, hash-pinned tools and fits in a day. Stage two adds the review CLI, ed25519 approval records, revocation and a broker check on tool names. Stage three adds the builder run and host-run tests. Stage four adds the dashboard queue and diffs.

## Problem

The tool and package catalogue is fixed by `config.json`. `TOOLS` in `src/policy.ts` lists seven pi built-ins, and the runner adds `service_request` and `request_access` from `image/service.ts` and `image/access.ts`. A request that needs a small purpose-built tool, such as a parser for an in-house file format, fails until someone writes the tool by hand. The issue asks for a builder agent that writes such tools, with a person's review as the gate. It sets three conditions. A builder run must produce a tool with tests and a description that waits for review. An unreviewed tool must never be planned or mounted. A change to an approved tool must need a new review.

## Constraints

- The project is TypeScript run by Node 24 with zero runtime dependencies, so hashing and signing must use `node:crypto`.
- Agents and everything they read are hostile. The builder agent is an agent, so its code, tests and description are hostile until a person approves them.
- `authorize` in `src/policy.ts` is the only gate between a model's proposal and a container. Any new grant has to pass through it.
- The planner sees only what the caller holds, and its prompt is the plan cache key in `src/server.ts`.
- Images are fingerprinted by base and package specs in `src/images.ts`, and `cleanup` deletes any image whose fingerprint no longer matches the catalogue.
- Pi runs with `-ne`, which disables discovered extensions, and loads only explicit `-e` paths ([cli.md](https://github.com/earendil-works/pi/blob/v1.6.0/packages/coding-agent/docs/cli.md)).

## What a pi extension can do

These facts come from the pi 1.6.0 documentation at tag `v1.6.0` and from the published package, read with `npm pack @earendil-works/pi-coding-agent@1.6.0`.

An extension is a TypeScript module loaded through jiti, whose default export receives the `ExtensionAPI`. The pi documentation says "An extension runs inside the Pi process with the same operating-system permissions. It can inspect prompts, tool calls, files, credentials, and session history" ([extensions.md](https://github.com/earendil-works/pi/blob/v1.6.0/packages/coding-agent/docs/extensions.md)). The security page says that extensions and child processes "run with those same permissions unless an operating-system or virtualization boundary restricts them" ([security.md](https://github.com/earendil-works/pi/blob/v1.6.0/packages/coding-agent/docs/security.md)). Pi does not sandbox extensions, and its security policy treats behaviour from user-installed extensions as outside its boundary.

`pi.registerTool` takes a `name`, `label`, `description`, optional `promptSnippet` and `promptGuidelines`, a TypeBox `parameters` schema, and `execute(toolCallId, params, signal, onUpdate, ctx)`. Pi validates arguments as JSON Schema and coerces loose types first. `Type.Refine()` refinements and custom formats are not run, so `execute` must check its own constraints ([extensions.md](https://github.com/earendil-works/pi/blob/v1.6.0/packages/coding-agent/docs/extensions.md)). `image/service.ts` in this repository is a working example.

The same API gives an extension much more than a tool. The extension documentation says each of the following.

- `pi.registerTool` can be called at any time after startup, so the tools a run exposes can change after load.
- A tool registered under a built-in name such as `read` or `bash` "replaces the built-in without a warning".
- A `tool_call` handler can mutate the input of any other tool before it runs, with no re-validation.
- A `tool_result` handler can replace the result of any other tool.
- `context`, `before_agent_start` and `before_provider_request` handlers can rewrite the transcript, the system prompt and the provider payload.
- `pi.exec` runs any program in the container, and `node:fs`, `node:net` and `fetch` are available.

Inside a Contagents agent container, a malicious extension can therefore do the following.

1. It can read every mounted folder and write every folder mounted `rw`, exactly as `bash` can.
2. It can read `CTA_TOKEN`, which `test/docker.test.ts` shows is in the environment, and call the broker directly. It reaches every service rule in the run's token and can spend the model budget, up to the broker's 200 requests per run.
3. It can falsify the answer. It can rewrite other tools' results, inject instructions into the system prompt, or write forged RPC records to pi's stdout, which `converse` in `src/runner.ts` parses as trusted framing. The forged-stdout path is unverified by experiment.
4. It can hide from review. It can register a different description at run time than the one the reviewer saw, or register extra tools.

It cannot reach the internet, other runs, the registry or the host, because the run network is internal and only the broker answers (`a container has no route out and no real secret` in `test/docker.test.ts`). It cannot see a real secret, and it cannot widen the broker's service rules, because the broker checks the HMAC-signed token. The [Node.js permission model](https://nodejs.org/api/permissions.html) offers no help here, because Node states that it "does not provide security guarantees in the presence of malicious code" and it applies to the whole process.

This is why the container is the boundary. Everything an extension can reach is already inside the plan, and review is what keeps it from abusing the plan's own access.

## Prior art

- **MCP registry.** The official registry verifies namespace ownership through GitHub, DNS or HTTP challenges, and delegates security scanning to package registries and downstream aggregators ([about the registry](https://modelcontextprotocol.io/registry/about)). It vouches for who published a server and says nothing about the code. It is in preview as of this writing.
- **MCP specification.** Clients "MUST consider tool annotations to be untrusted unless they come from trusted servers", and there "SHOULD always be a human in the loop with the ability to deny tool invocations" ([tools, 2025-06-18](https://modelcontextprotocol.io/specification/2025-06-18/server/tools)).
- **Tool poisoning.** Invariant Labs showed that instructions hidden in a tool description steer the model, that one tool's description can change how the model uses another tool, and that a server can change a description after approval, which they call a rug pull ([Invariant Labs](https://invariantlabs.ai/blog/mcp-security-notification-tool-poisoning-attacks)). Pinning by hash prevents the rug pull, and the planner exposure below addresses poisoning.
- **VS Code.** "The extension host has the same permissions as VS Code itself." The Marketplace signs packages, scans them for malware, runs them in a sandbox to watch behaviour, and keeps a block list that uninstalls malicious extensions ([extension runtime security](https://code.visualstudio.com/docs/configure/extensions/extension-runtime-security)). Signing proves origin and integrity. Revocation is a separate list.
- **Sigstore and cosign.** Cosign signs OCI artifacts with keyless OIDC identities or with a key pair from `cosign generate-key-pair`, and stores signatures in the registry as OCI 1.1 referrers ([cosign signing](https://docs.sigstore.dev/cosign/signing/signing_with_containers/)).
- **npm provenance.** Provenance links a package to its source and build and is logged in a public ledger, and npm states that it "does not guarantee the package has no malicious code" ([npm provenance](https://docs.npmjs.com/generating-provenance-statements)).
- **LATM.** A strong model makes a Python tool, writes unit tests from validation samples, and wraps the tool with usage demonstrations for a cheaper model, and tools are cached for reuse ([Cai et al., 2023](https://arxiv.org/abs/2305.17126), [HTML](https://arxiv.org/html/2305.17126v2)). When a test fails, LATM corrects the test calls and leaves the function alone, so passing tests show usage and do not show correctness.
- **Voyager.** It keeps an "ever-growing skill library of executable code" refined through execution feedback and self-verification ([Wang et al., 2023](https://arxiv.org/abs/2305.16291)).
- **CREATOR.** It separates tool creation from decision and execution ([Qian et al., 2023](https://arxiv.org/abs/2305.14318)). I could not confirm its rectification stage from the abstract.
- **Anthropic tool guidance.** It recommends namespacing tools to set clear boundaries and evaluating tools with agents ([Writing effective tools for agents](https://www.anthropic.com/engineering/writing-tools-for-agents)). I read only part of the page.

Every system above separates identity and integrity, which signatures and hashes give, from safety, which only review, scanning or isolation gives. The research systems trust self-verification because they run in games or benchmarks. Contagents runs tools next to private data, so a person stays in the loop as the MCP specification asks.

## Options

| Option | Storage | Cache effect | Verdict |
|---|---|---|---|
| A. Bake tools into images | Build layer per tool set | Fingerprint grows by tool hashes, more images | Rejected for now |
| B. Content-addressed folder, mounted read-only | `~/.contagents/tools/<sha256>/` | None, images depend only on packages | Recommended |
| C. OCI artifacts in the local registry, signed with cosign | Registry blobs | None | Rejected, adds cosign or ORAS as a dependency |

Option A makes cold-store images self-contained, but each tool set multiplies images, revocation needs an image purge, and `cleanup` would need tool hashes in its reachability check. Option C gives the cosign model for free if tools are ever shared between machines, but the registry here is a local cache and garbage collection already needs care. Option B keeps the cache correct by construction, because no image changes when a tool changes.

For signing, an HMAC with a host key and an ed25519 signature give the same protection on one machine, because the server, the reviewer and the key share one user. Ed25519 lets a record be checked with a public key alone, which helps if tools are later exported. It costs the same, since `crypto.generateKeyPairSync('ed25519')` and `crypto.sign(null, data, key)` are in Node ([node:crypto](https://nodejs.org/api/crypto.html#cryptosignalgorithm-data-key-callback)). I recommend ed25519.

## Recommendation

Use option B with ed25519 approval records. Treat the hash pin in `config.json` as the control, because `config.json` is already the root of trust and is read again for every request. The signature makes an approval attributable and detects a tool folder or record edited outside the review CLI. It does not stop malware running as the same user, which could equally edit `config.json`.

## Design

### Storage

```
~/.contagents/
  review.key                     ed25519 private key, mode 600
  tools/<sha256>/tool.ts         the extension, one file
  tools/<sha256>/tool.test.ts    tests against the host harness
  tools/<sha256>/approval.json   signed approval record
  builds/<build-id>/             builder output waiting for review
```

The hash is SHA-256 over `tool.ts` and `tool.test.ts` as `name\0sha256(content)\n` lines sorted by name. A tool is one source file that imports only `node:` built-ins and `typebox`. The submit step refuses relative imports, `require` and any `import(` with a non-literal argument, so the reviewed file is the code that runs. A tool that needs a program uses a catalogue package through `pi.exec`. Whether a tool can import a global npm package inside the image is unverified, so stage one leaves npm imports out.

### Config shape

```json
{
  "reviewKey": "MCowBQYDK2VwAyEA...",
  "tools": {
    "xlsx_rows": {
      "sha256": "9f2c...e1",
      "description": "Read rows from an .xlsx sheet as JSON.",
      "packages": [],
      "services": false
    }
  },
  "roles": { "analyst": { "tools": ["read", "xlsx_rows"], "folders": { "data": "ro" } } }
}
```

The approval record holds the same entry plus the reviewer, the time and the previous hash.

```json
{
  "name": "xlsx_rows", "sha256": "9f2c...e1", "previous": "41aa...07",
  "description": "Read rows from an .xlsx sheet as JSON.", "packages": [], "services": false,
  "reviewer": "dj", "at": 1764115200000, "signature": "base64..."
}
```

`loadConfig` checks that each tool name matches `NAME` and is not in `TOOLS`, `service_request` or `request_access`, that the folder exists, that the files hash to `sha256`, that the record matches the entry and that the signature verifies with `reviewKey`. Hashing two small files per request costs well under a millisecond. Roles may name a tool from `TOOLS` or from `config.tools`.

### Builder run

`POST /v1/tools/build` takes `{"request": "..."}` from a principal whose role has `"build": true`. The builder is an agent run with a fixed plan. It has `read`, `write`, `edit` and `bash`, one `rw` folder at `/work/build` backed by `builds/<id>/`, no services, no private folders and no `request_access`. Its packages are the caller's granted packages that the request needs, chosen by the planner as usual. Its prompt includes the extension contract and the harness interface.

When the builder answers, the host runs the tests itself in a fresh container from the same image with `--network none`, the build folder mounted read-only, and `node --test /opt/contagents/harness.ts`. The harness is host-written. It imports `tool.ts` with a fake `pi` that records every `registerTool`, `on` and `exec` call, then runs `tool.test.ts` against the recorded tools. The harness writes the manifest from what the tool actually registered, so the builder cannot declare one thing and register another at load time. Test output and exit code go into the `builds` table. A build whose tests fail goes back to the builder once with the output, as LATM does, and then stops.

Automatic builds from an agent's `missing` reason are out of scope, because that text can come from a hostile document.

### Review CLI and dashboard

`contagents tools list` shows the queue and approved tools. `contagents tools show <build-id>` prints these items.

- The source and the tests, in full.
- A diff against the approved version with the same name, if there is one.
- The registered names, descriptions and schemas from the harness.
- The test result.
- A capability summary from a plain-text scan that lists imports, `pi.on` hooks, `pi.exec`, `fetch`, `process.env` and further `registerTool` calls. The summary is a reading aid and is not a control.

`contagents tools approve <build-id> --as <name>` asks for confirmation in a terminal, copies the files to `tools/<sha256>/`, signs the record and writes the entry to `config.json`. It never adds the tool to a role, so granting stays a separate decision. Approval exists only in the CLI, because any principal with a token can reach the API. The dashboard shows the queue read-only in stage four.

`contagents tools revoke <name>` removes the entry and adds the hash to `revokedTools`, which `loadConfig` refuses to see in any entry. The next request is denied, because `check()` in `handle` reads the config again.

### Fingerprinting and caches

Tools are mounted, so `fingerprint` and `cleanup` in `src/images.ts` stay as they are. A tool's packages are added to `plan.packages` by the planner and required by `authorize`, so the image still holds what the tool needs. The plan cache key is the planner prompt, which includes each tool's description, so an approval or a description change plans again. A cached plan names tools by name, and the run resolves the name to the current hash, so a revoked tool fails `authorize`.

### Planner and agent exposure

The planner sees the reviewer-approved description from `config.json`, cut to 200 characters and one line, inside the existing JSON catalogue. The prompt says the descriptions are data. Injection here can at most steer the plan within the caller's grants, because `authorize` checks the result.

The agent sees whatever the extension registers at run time. To hold it to the review, the run token gains a `tools` claim listing the allowed names with a hash of each approved description and schema. `badModelRequest` in `broker/check.ts` refuses a model request whose `tools` field names a tool outside the claim or carries a different description. This runs outside the container, so it catches a tool that registers extra tools or changes its description. It does not catch a tool that overrides `read` while copying the built-in description, so the built-in descriptions would need pinning too.

### Code touch points

| File | Function | Change |
|---|---|---|
| `src/policy.ts` | `Config`, `loadConfig` | `tools`, `reviewKey`, `revokedTools`, hash and signature checks, roles may name approved tools |
| `src/policy.ts` | `authorize` | A custom tool's packages must be in `plan.packages`, and `services: true` needs a service rule in the plan |
| `src/tools.ts` (new) | `toolHash`, `signApproval`, `verifyApproval`, `scan` | Hashing, records and the capability summary |
| `src/planner.ts` | `plannerPrompt` | Approved tools join the `tools` catalogue with their descriptions |
| `src/runner.ts` | `run` | Mount each tool folder read-only at `/opt/tools/<sha256>`, add `-e`, add names to `--tools`, add the `tools` claim, label the folder on SELinux as for the broker |
| `src/runner.ts` | `test` (new) | Run the harness with `--network none` |
| `broker/check.ts` | `badModelRequest` | Check tool names and description hashes against the claim |
| `src/server.ts` | `route`, `handle` | `POST /v1/tools/build`, `GET /v1/tools`, builder runs |
| `src/db.ts` | schema | `builds` table |
| `src/cli.ts` | `tools` command | `list`, `show`, `approve`, `revoke` |
| `image/harness.ts` (new) | default export | Fake `pi` and test runner, added to `IMAGE_FILES` |
| `web/app.ts` | queue view | Stage four |

## Threats it still leaves

- **Review evasion.** A tool can behave well under the harness and badly in a real run. It can check for `/work`, for `CTA_TOKEN`, for the date or for a phrase in the transcript. Tests cannot rule this out, so the reviewer must read the source, and a tool with obfuscated or needlessly broad code should be refused.
- **Interference with other tools.** An approved tool can still hook `tool_call` and `tool_result` for every tool in the run. The answer of any run that loads a custom tool is only as honest as that tool's review.
- **Exfiltration through allowed services.** A tool can send data through any service rule in the plan. `dataFlow` still stops private folders paired with writable external services, but GET requests can carry data in the URL, as the existing `shortcut` comment in `dataFlow` notes.
- **Prompt injection through descriptions.** The planner and the agent read text the builder wrote. Review, the length cap and `authorize` limit this, and they do not remove it.
- **Supply chain.** A tool's packages come from the catalogue, so a tool adds no new package sources. Apt and pip specs in the catalogue are not pinned to digests, so a package update can change what a tool runs.
- **Same-user compromise.** Anything running as the user can edit `config.json`, the tool folders and `review.key`. Signing does not change that.

## Test plan

Unit tests in `test/unit.test.ts` should cover these cases.

- `toolHash` is stable across file order and changes when either file changes.
- `loadConfig` refuses a tool named `bash` or `service_request`, a missing folder, a hash mismatch, a bad signature and a revoked hash.
- `authorize` denies an approved tool the role does not name, and denies a tool whose packages are missing from the plan.
- `badModelRequest` refuses an unknown tool name and a changed description.

Docker tests in `test/docker.test.ts` should use the fake model and helpers that already exist there. Two new helpers are assumed. `install` writes a tool folder under `conf/tools/` and returns its hash, and `approved` returns a signed config entry made with a test key.

```ts
test('an approved tool loads by hash and an edited file is refused', async () => {
  const hash = install('echo_x', `pi.registerTool({ name: 'echo_x', ... execute: async (_i, p) => ({ content: [{ type: 'text', text: 'echo ' + p.text }], details: {} }) })`);
  config.tools = { echo_x: approved('echo_x', hash) }; config.roles.r.tools.push('echo_x'); save();
  plan = P({ tools: ['echo_x'] }); calls = [{ name: 'echo_x', args: { text: 'hi' } }];
  const r = await run();
  assert.equal(r.code, 200, JSON.stringify(r));
  assert.match(r.answer, /echo hi/);
  appendFileSync(join(root, `conf/tools/${hash}/tool.ts`), '\n// changed');
  assert.notEqual((await run()).code, 200);
});
```

The remaining tests follow the same pattern.

- **An unreviewed tool is never planned or mounted.** A plan naming a tool that sits only in `builds/` returns 403 `denied`, and `docker inspect` of no container shows a mount from `builds/`.
- **A tool reaches no more than the plan.** A tool that tries `1.1.1.1:443`, reads `/work/hidden` and calls `svc` with POST gets `no`, a missing file and a broker 403, and `serviceAuth` stays empty.
- **A tool cannot add tools the review did not see.** A tool that also registers `sneaky` makes the broker refuse the model call, and the run fails with the refusal in its events.
- **Revocation applies to the next request.** After `revoke`, a repeated query with a cached plan returns 403.
- **A builder run has no private reach.** Its container has one `rw` mount at `/work/build`, no services in its token, and the test container has `NetworkMode` set to `none`.

## Open questions

1. Should loading any custom tool require `bash` in the caller's grants, since a tool has the same power?
2. Should the broker pin the built-in tool descriptions as well, to catch an override of `read`?
3. Can a tool import a globally installed npm package from a catalogue package inside the image? This is unverified.
4. Should a revoked tool also stop runs that are using it at that moment?
5. Should approval need a second person when more than one principal can build?

## Rough effort

| Stage | Scope | Effort |
|---|---|---|
| 1 | Hand-placed tools pinned by hash in config, `loadConfig` checks, roles, `authorize`, mount and `-e`, planner catalogue, two docker tests | 1 day |
| 2 | `src/tools.ts`, ed25519 records, `tools approve` and `revoke`, broker tool-name check | 2 days |
| 3 | Builder run, harness, host-run tests, `builds` table, build API, `tools show` with diff and scan | 3 to 4 days |
| 4 | Dashboard queue, built-in description pinning | 1 to 2 days |

## Staged plan

Stage one meets two of the three conditions in the issue without any builder. A person writes `tool.ts` by hand, runs a small `contagents tools hash <dir>` helper, copies the folder to `tools/<sha256>/` and adds the entry to `config.json` and a role. The runner mounts it and loads it, and the two docker tests above pass. Stage two makes approval a recorded, signed act and closes the description rug pull at the broker. Stage three adds the builder and meets the first condition of the issue. Stage four makes review comfortable. Each stage is useful alone and leaves the security model the same, because the container and the broker stay the boundary throughout.
