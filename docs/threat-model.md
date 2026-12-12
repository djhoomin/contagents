# Threat model

This page puts the reasoning behind Contagents' security in one place. It says what Contagents protects, who it protects against, what it assumes about the host, and what it doesn't protect against. The design notes in [docs/design](design) go deeper on isolation, identity and MCP, and [SECURITY.md](../SECURITY.md) says how to report a hole.

## What it protects

- **The host**, which means the machine Contagents runs on and the files on it that no role grants.
- **Folders**, each of which should be readable or writable only by runs that a role and a plan allow.
- **Keys**, such as model provider keys and service tokens in the Keychain, systemd credentials or `secrets.env`, which no agent should ever hold.
- **Services**, such as GitHub, which a run should reach only on the methods and paths its plan allows.
- **The run history**, where a caller should see only their own runs, and an owner should also see the runs of their agents.

## Who it protects against

1. **Hostile content.** Agents read documents, web pages and API responses that someone else wrote, and one instruction hidden in a PDF can take over an agent. Contagents treats every agent and everything it reads as hostile.
2. **A model that proposes too much.** The planner is a model too, so it can be wrong or misled by the query.
3. **A caller who wants more than their roles give them**, whether that's a person or an agent working for one.
4. **An agent that tries to approve its own access**, for example because a hostile document told it to.
5. **Someone on the network without a valid token or sign-in.**

## How it protects

**Each run is boxed in.** Every run gets a fresh container with a read-only root filesystem, every capability dropped, `no-new-privileges`, and limits on memory, CPU and processes. Its network is internal and reaches only the broker. Only the folders in the run's plan are mounted, read-only unless the plan says otherwise, and a subfolder is mounted by Docker itself so a symlink can't lead out of it. With gVisor, the agent also talks to a user-space kernel instead of the host's.

**Keys stay in the broker.** A run gets a token signed by the server that names its model and its service rules and expires shortly after the run's time limit. The broker holds the real keys, checks that token on every request, allows only the methods and path prefixes in it, doesn't follow redirects, and limits each run to a fixed number of requests. The broker only receives the keys that a provider or service in the config names.

**Code decides, and a person approves anything more.** The planner proposes access, and plain code checks the proposal against the caller's roles. Anything beyond them stops the run with `needs_access` until a person approves it in the dashboard. When an agent asks for more in the middle of a run, the second plan may only add tools and packages, because its reason could come from a hostile document. A plan that pairs private data with a service that can write somewhere outside also stops for approval.

**Agents can't approve.** An agent's principal has an owner, its roles must be a subset of the owner's, and only the owner can approve its extra access, in the dashboard. A token that Claude gets through MCP sign-in names the MCP address as its audience, and the rest of the API refuses it, so Claude can't use it to approve anything.

**The server is closed to the network by default.** It listens on 127.0.0.1 and refuses any host name other than the local ones and the configured public address, which must be https. Static tokens are stored as hashes. Identity provider tokens are checked for issuer, audience, signature and expiry. A service URL must be https, unless it's on this machine or the operator marks it as a trusted plain http host.

**Config changes are checked.** Every change through the dashboard or the API goes through the same validation as the config file, and a change based on an old version of the config is refused.

## What it assumes

- **The host and its administrators are trusted**, along with the Docker daemon, the kernel and gVisor where it's used.
- **The operator is trusted.** They write the config, choose the catalogue packages and review every pinned tool before pinning it, because a pinned tool runs with pi's full rights inside the container. An admin in the dashboard is trusted in the same way, because an admin can add any folder on the host and point a provider or service at any address, which sends its key there.
- **The identity provider is trusted** to sign people in and to put the right groups in its tokens.
- **The model provider sees what the agent sees.** Queries, file contents an agent reads and service responses go to the model provider, unless you use a local model.
- **The TLS proxy is set up correctly** on a host that teammates reach, as the README describes.

## What it doesn't protect against

- **A hijacked agent misusing its own run's access.** It can read every folder its run was given, change files in a writable folder, call the service paths its plan allows and send what it read to the model provider. The data flow check stops the riskiest pairing for approval, but services limited to GET don't trigger it, and a GET can still carry data out in its URL. It can also write its own records into the run's trail, so the tool calls and usage a run shows are the agent's own account of what it did. The service calls in the trail come from the broker's log, which an agent can't change.
- **A kernel exploit.** Without gVisor, containers share the host kernel. With gVisor, an escape needs a gVisor bug as well. Micro-VMs are tracked in [#11](https://github.com/djhoomin/contagents/issues/11).
- **A compromised server.** The server can control Docker, which makes it equivalent to root on a host with the usual Docker. Rootless Docker limits that to the rights of the user that runs Contagents, and a gate that builds every container itself is tracked in [#12](https://github.com/djhoomin/contagents/issues/12). On macOS, Colima mounts your home folder writable into its VM, so a compromised server has your account either way.
- **Keys on the host.** With the default `"file"` store, `secrets.env` holds keys in plain text, protected only by its file mode. The Keychain and systemd credentials keep them encrypted at rest, but anyone who runs code as your user can still ask the store for them, and while the broker runs they also sit in Docker's storage, which anyone who controls Docker can read. A personal GitHub token doesn't expire, so a GitHub App is the safer choice, because the broker then mints a token per run that expires within an hour and covers only that run's repos, while the App's own private key stays in the key store like any other key.
- **Stolen tokens.** Static tokens don't expire until they're replaced on the People page, and anyone holding one acts as its principal.
- **A busy server.** `maxRuns` caps how many runs happen at once, but one caller can still use every slot.
- **Wrong answers.** An agent can misread a file or get the arithmetic wrong, and nothing here checks that.
