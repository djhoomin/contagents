---
name: site
description: Keeps the public tour at site/index.html (contagents.djhuman.net) true to what Contagents does now. Use when DJ runs /site, asks to update or deploy the tour, or after a merge that changes something a user can see, such as setup, the dashboard, the CLI, MCP, roles, approvals or file uploads.
---

# Site

`site/index.html` is a single self-contained page with no build step. It is a tour for people who know little about agents, such as a former manager, as well as for engineers. It is served at https://contagents.djhuman.net by the Cloudflare Worker `contagents-tour`, configured in `wrangler.jsonc`.

## What to do on each run

1. Read the marker on line 3, `<!-- tour checked against main at <sha> on <date> -->`, and list what changed since then with `git log --oneline <sha>..main` and `git diff --stat <sha>..main`.
2. Decide which changes a visitor would notice. Internal refactors, tests and fixes that change no output do not count. Check each part of the page against the code it depicts.

   | Part of the page | Where the truth is |
   |---|---|
   | Step 1 terminal | `install.sh`, `src/setup.ts`, `src/service.ts` |
   | Step 2 table and config | `src/policy.ts`, `src/oidc.ts`, the README sections on roles, principals and MCP |
   | Step 3 pipeline and logs | `src/server.ts`, `src/events.ts`, `src/client.ts`, `broker/` |
   | Step 3 examples | the README sections on uploads, MCP, approvals and the broker |
   | Hero and "Before the tour" | the README intro |

3. Report what is out of date and what a new feature could add, such as a new example question. Recommend the smallest set of edits, and wait for DJ to agree before writing anything beyond fixing facts that are now wrong.
4. Make the edits, then update the marker to the current `main` sha and today's date.
5. Look at the page once with headless Chrome, light at desktop width and dark at phone width, and fix what the screenshots show. Headless Chrome lays out at least 500 pixels wide, so a narrower screenshot cuts the page off. The setup terminal and the first example play when they scroll into view, and the long time budget lets them finish.

```sh
C="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
"$C" --headless --hide-scrollbars --blink-settings=preferredColorScheme=1 --window-size=1280,3800 --virtual-time-budget=30000 --screenshot=<scratchpad>/light.png file://$PWD/site/index.html
"$C" --headless --hide-scrollbars --force-dark-mode --window-size=500,2600 --virtual-time-budget=30000 --screenshot=<scratchpad>/dark.png file://$PWD/site/index.html
```

6. Commit on a branch and open a PR only when DJ asks, as for any other change. Deploy only when DJ asks, with `npx wrangler deploy`, which reads `wrangler.jsonc` at the repo root and serves the Worker `contagents-tour` on contagents.djhuman.net. If wrangler is not signed in, ask DJ to run `! npx wrangler login`. Always deploy from a clean checkout of `origin/main`, such as a temporary `git worktree add --detach <scratchpad>/deploy origin/main`, and remove it afterwards. Another branch may lack `wrangler.jsonc`, and then wrangler guesses a folder, publishes it as a new Worker and edits `package.json`.

## Rules for the content

- Every example must be something the product does today. Never show a feature from an open issue, such as a Slack adapter, as if it exists. A planned feature may appear only in a clearly labelled "Coming" line.
- Terminal and log lines follow the real wording in the code. Examples use the fictional company Acme and invented people, and the footer says so.
- Each example keeps its "In plain terms" summary of one or two sentences that someone outside software would follow. Keep the plain-language "Before the tour" section accurate when the threat model changes.
- The copy follows ~/.claude/skills/my-writing-style/SKILL.md and the CLAUDE.md writing rules, with no dashes, semicolons or slogans.
- Keep the brand from `web/style.css`, which is gunmetal #2c3539, yellow #f2c12e only for what a run is given, Unbounded for headings and Martian Mono for technical text.
- Keep the page self-contained, with fonts from Google Fonts and no scripts from elsewhere, so it can be hosted as one file.
