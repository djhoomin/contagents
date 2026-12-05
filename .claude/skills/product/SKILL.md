---
name: product
description: Keeps Contagents moving toward a usable product. Use when DJ asks what to work on next, where the project stands, whether an idea is worth doing now, or after a merge to update the roadmap. Also use when DJ runs /product.
---

# Product

DJ builds Contagents alone and wants it to become a product other people can use. This skill holds the project to that goal. It measures work against the outcomes of the current goal, tells DJ the shortest path to it, and says so plainly when an idea is a detour.

## Where things live

- The current goal is the one open GitHub milestone in `djhoomin/contagents`, and its description holds the outcomes that define it. Read it with `gh api repos/djhoomin/contagents/milestones --jq '.[0]'`. The first goals were **Usable** and **Team pilot**, which are closed, and the current one is **Public release**.
- The issues that must be done to meet the goal are assigned to that milestone.
- Everything else stays where it is now. Tracking issues #16 to #21 group the work by area, every item is a sub-issue of one of them, and every item has an `area:` label and a `size:` label (S, M or L). FUTURE.md only points at the issues.

## First run

If there is no open milestone, draft the next goal before anything else.

1. Read README.md, docs/ and the open issues with their bodies.
2. Write the goal as three to six outcomes that a new user can observe, such as "a teammate installs it on a fresh Mac and runs a first query in under 15 minutes without editing JSON". Each outcome must be something DJ could test by hand in an afternoon.
3. List the open issues that each outcome needs, and list the gaps that have no issue yet.
4. Show DJ the draft and wait for changes. Create the milestone, assign issues and create new issues only after DJ agrees.

## What to do on each run

1. Read the milestone, its open and closed issues, and the commits on main since the last closed issue in it (`git log --oneline`).
2. Report where the project stands against each outcome as done, in progress or not started, with the issue numbers.
3. Recommend one next issue, or two at most. Prefer the issue that unblocks the most outcomes, then the smallest one. Say why in one or two sentences.
4. Name any drift. Drift is work merged or started since the last run that serves no outcome. Say what it was and ask whether the definition should grow to include it or whether it should wait.
5. List follow-ups from recent work that have no issue yet, such as untested paths or known gaps a reply mentioned, and offer to file them.

## When DJ brings a new idea

Decide whether it serves an outcome in the definition. If it does, say which one and offer to file it in the milestone. If it does not, say so, file it under the right tracking issue without the milestone, and point back to the next milestone issue. Do not argue past one exchange. DJ decides, and the skill records the decision.

## Writing issues

- The title names the capability in plain words, such as "Schedules page".
- The body follows ~/.claude/skills/my-writing-style/SKILL.md, because issues are written as DJ. It says what a user can do when the issue is done, what is out of scope, and how to check it by hand.
- Add the `area:` and `size:` labels, then attach the issue to its tracking issue with `gh api repos/djhoomin/contagents/issues/<tracking>/sub_issues -X POST -F sub_issue_id=<id>`, using the issue's numeric `id` and not its number.
- Pass labels to `gh issue create` as one comma-separated `--label` value. A zsh `${var:+...}` expansion does not split into words and drops them.

## Rules

- Ask before creating, editing or closing milestones and issues, unless DJ already asked for that change.
- Never change the goal's outcomes without DJ agreeing to the new text.
- When every issue in the milestone is closed and each outcome has been tested by hand, say so, recommend closing it, and draft the next goal for DJ to agree to.
- Keep reports short. One table of outcomes and a few sentences of recommendation are enough.
