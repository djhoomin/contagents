# Security policy

Contagents exists to give AI agents less access than the people who run them, so a hole in it matters to me, and I'd much rather hear about one privately than read about it in an issue.

## Reporting a vulnerability

Please report it through GitHub's private vulnerability reporting. Open the repo's **Security** tab, choose **Report a vulnerability**, and describe what you found, how to reproduce it and what an attacker gains. Only you and I can see the report, and we can work on a fix together in a private fork before anything is public.

Please don't open a public issue, pull request or discussion about it until a fix is released.

I build Contagents on my own, so I'll reply within 7 days, tell you whether I can reproduce it, and keep you posted until it's fixed. Once the fix is out, I'll publish an advisory that credits you, unless you'd rather stay anonymous.

## What is in scope

Anything in this repo counts, which means the server, the broker, the CLI, the dashboard, the install script and the pi extensions in `image/`. These are the kinds of reports I care about most.

- An agent or a document it reads gets access beyond what its run was given, such as another folder, a key, another service path or a way out of its network.
- A caller gets access beyond their roles without the approval the README describes, or an agent approves its own access.
- Someone without a valid token or sign-in reaches the API, the dashboard or MCP, or one person reads another person's runs.
- A config change through the dashboard or API weakens the server in a way the config file itself would refuse.
- A secret ends up somewhere it shouldn't, such as a container, a log or a trace.

[The threat model](docs/threat-model.md) lists what Contagents protects against and what it assumes. A report about something it lists as not protected, such as a hijacked agent misusing the access its own run was given, is still welcome if you found a way to make it worse than the threat model says.

## What is out of scope

- Bugs in Docker, gVisor, the Linux kernel, pi or a model provider. Please report those to their projects, and tell me too if Contagents makes them easier to reach.
- Attacks that need an operator to write a hostile config, pin a hostile tool or add a hostile package to the catalogue, because the operator is trusted.
- The throwaway Keycloak in `scripts/keycloak.sh`, which is for trying sign-in on one machine.
- The tour site at contagents.djhuman.net, which is a static page.

## Supported versions

I fix security problems on `main` and in the latest release. Older releases don't get fixes, so please upgrade.
