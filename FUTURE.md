# Future work

These items were left out of v1 on purpose. Each one lists what would make it worth building.

## Entry points and identity

- [ ] **Slack adapter.** It maps a Slack user to a principal and calls `POST /v1/runs`. Build it when people outside the terminal need access.
- [ ] **OIDC or SSO tokens.** These replace static bearer tokens and map identity provider groups to roles. Build this before there are many users to manage by hand.
- [ ] **Delegated credentials.** The agent acts on a service with the caller's own credential in place of a shared service secret.

## Runs

- [ ] **Multi-turn sessions.** Every run starts with no memory of earlier runs.
- [ ] **Multiple hosts.** Single-flight builds and the concurrency cap live in one process, so more hosts need a shared queue and lock.

## Tools and access

- [ ] **Agent-written tools.** A builder agent writes new tools on demand. This needs review and signing before a tool can enter the catalogue.
- [ ] **Folder subpaths.** Checking a path and then mounting it leaves a race with symlinks. Narrow access comes from smaller named folders in v1.
- [ ] **Data flow control.** An agent with private data and a writable service can move data between them within the caller's grants.
- [ ] **Caller-approved data escalation.** A run that needs another folder or service stops with `needs_access`. The caller could approve the exact addition, which keeps a person in control of new data access.

## Cache

- [ ] **Cold store garbage collection.** The registry grows without a limit until someone runs its garbage collector by hand.
- [ ] **Plan cache.** An identical query still calls the planner. Add this if planner latency or cost becomes noticeable.
- [ ] **Image expiry.** Images are rebuilt only when their fingerprint changes, so operating system patches need a new base digest.

## Isolation

- [ ] **gVisor or micro-VM runtime.** Plain containers share a kernel, so a kernel exploit would escape.
- [ ] **Less privileged Docker access.** Access to the Docker socket makes the router equivalent to root on its host.

## Setup and observability

- [ ] **OpenTelemetry export.** Events could be sent to LangSmith, Langfuse or Phoenix. It should be off by default, because traces hold private content.
- [ ] **Web dashboard.** Runs are visible only in the terminal and through the API.
- [ ] **Event retention.** The events table grows without a limit.
- [ ] **Background service.** A launchd or systemd unit would start the server at login.
- [ ] **Rootless Docker and SELinux.** Setup refuses both, because folder mounts need user ID mapping or labels.
