# Deployment and use cases

Contagents descends from Mimir, which a team used through MCP. The target is the same: one server per team, used by people through the dashboard and chat and by agents through MCP, with every request going through the same policy, approvals and audit trail. This document describes who is involved, how Contagents is deployed, what people use it for and what is still missing. The open work is tracked in [GitHub issues](https://github.com/djhoomin/contagents/issues).

## Who is involved

Every deployment has the same parties, even when one person plays all of them, as on a personal laptop.

| Party | What they do | What they need |
|---|---|---|
| Callers | Ask questions and get work done | A quick way in, clear answers and few interruptions |
| Agents | Hand work to Contagents from Claude Code, Claude Desktop or a team's own agents | A standard protocol, results they can act on, and no way to widen their own access |
| Operators | Install Contagents and write the config with its roles, folders, services and tools | Simple setup, safe defaults and an admin view that beats editing JSON |
| Approvers | Approve extra access, risky data flows and new tools | Enough context to decide quickly, and a record of each decision |
| Data and service owners | Own the folders and APIs that agents touch | Proof that access stays inside the grants, with a log of every run |

An agent is a caller in its own right. It gets its own principal and a role narrower than the person it works for, so the history shows that an agent acted and on whose behalf. An agent can never approve its own extra access. When a run stops with `needs_access`, the agent receives the exact additions and a link, and a person approves them in the dashboard. The approval exists to keep a person in control of new data access, and a calling agent could be talked into approving by the same hostile document that caused the request.

## Ways to deploy

### A personal assistant on one machine

This is what runs today. One person uses their own files through the CLI and the dashboard, Contagents runs as a background service with launchd or systemd, and agents run under gVisor where it is installed. It suits questions over local documents, data analysis and triage of the person's own GitHub issues. It needs little more than polish.

### A shared team server

A Linux host runs Contagents for a team of roughly 5 to 50 people. This is the main target, and most of the open work is here.

- The server listens only on 127.0.0.1, and the dashboard refuses other host names. A team needs it behind a reverse proxy with TLS, and that needs sign-in through the team's identity provider, because static tokens do not scale past a few people ([#2](https://github.com/djhoomin/contagents/issues/2)).
- The router can control Docker, which makes it equivalent to root on its host. On a shared host the router should run as its own user and reach Docker only through a small gate that builds every container itself ([#12](https://github.com/djhoomin/contagents/issues/12)). Kata Containers would give each agent its own lightweight VM on hosts with hardware virtualisation ([#11](https://github.com/djhoomin/contagents/issues/11)).
- Services use one shared secret per service, so a service such as GitHub sees one account for the whole team. Each person should act with their own linked account ([#3](https://github.com/djhoomin/contagents/issues/3)).
- Granted folders are paths on the host. Team data tends to live on network shares or in services such as Google Drive and SharePoint. A share can be mounted on the host and granted as a folder, while a SaaS store fits better as a brokered service with delegated credentials.
- Operators edit `config.json` by hand. A read-only admin view in the dashboard would be the first step, because config changes should stay deliberate and reviewable.

### Contagents as a capability for other agents

Agents such as Claude Code and Claude Desktop speak MCP. When Contagents serves MCP, any of them can hand off a task such as "summarise the finance reports" and have it run in a least-privilege sandbox with approvals, data flow control and a full record, which those agents do not provide by themselves. This is how Mimir was used, and it is the first piece of the team direction to build, because it is small and useful even on one machine. The design is in [design/mcp.md](design/mcp.md).

## Use cases

These are the cases to test each change against.

1. **Questions over documents with a strict scope.** A person asks what the Q3 report says about churn, and the agent reads only the reports folder, or only `reports/2024`. This works today.
2. **Reports written to an output folder.** The agent reads a data folder and writes a summary to a folder granted as `rw`. This works today.
3. **Triage with approval.** The agent reads new GitHub issues, labels them and asks before it comments. The approval flow and data flow control cover the asking. Acting as the person, instead of a shared account, needs delegated credentials.
4. **Delegation from another agent.** A developer's Claude Code session asks Contagents to analyse a folder it cannot see. Contagents plans, runs, returns the answer and sends any request for more access to the developer's dashboard. This needs the MCP front door.
5. **Recurring jobs.** A team wants a summary of last week's tickets every Monday. Nothing schedules runs yet.
6. **Questions about a file someone brings.** A person who does not code uploads a spreadsheet and asks about it. The dashboard has no upload yet, and an upload needs its own short-lived folder.
7. **Team tools.** An operator pins a reviewed tool, such as a reader for an internal file format, and grants it to one role. This works today with pinned tools, and agent-written tools are the later stages of [#6](https://github.com/djhoomin/contagents/issues/6).

## Order of work

1. The MCP front door at `/mcp` on the existing server, with a static token per agent and approvals through the dashboard.
2. OIDC sign-in and guidance for running behind a TLS reverse proxy, which also gives MCP its OAuth.
3. The Docker gate for shared hosts.
4. Delegated credentials, starting with GitHub.
5. A scheduler for recurring runs, and uploads in the dashboard.

Slack ([#1](https://github.com/djhoomin/contagents/issues/1)) fits after delegated credentials, and multiple hosts ([#5](https://github.com/djhoomin/contagents/issues/5)) only once one host is too small.
