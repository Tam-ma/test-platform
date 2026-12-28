---
schema: 1
kind: pr
pr: 117
title: Add exact 3-review merge rule, refusal handling, and @./AGENTS.md import
date: 2026-12-28
session: b52dbe3b-a5cb-4c6e-acd1-3fa890f544be
agent: antigravity
---

## What happened
Follow-up to PR #116 in `AGENTS.md` and `CLAUDE.md`:
- Added the exact merge wording in this repository ("All three reviews exist for the exact commit being merged, and none has an open serious finding. A missing, broken-off or refused review counts as not passed.").
- Added empty-output/non-zero-exit failure handling, Astra refusal handling (ask coordinator, never switch models or reword brief to work around the limit), and the requirement that the responsible agent run startup commands like `trail recall` and include results in read-only reviewer briefs.
- Extended OpenCode throwaway-copy safety ("no credentials, no push, no server", no hidden answers) explicitly to documentation writing as well as reviews, and required `--standalone` on every OpenCode call (never from the home folder).
- Specified `opencode-go/glm-5.4` for code reviews and `opencode-go/glm-5.3` for documentation and flows (running GLM and Kimi once on the final commit after Astra passes, recording the exact GLM version).
- Added `@./AGENTS.md` to `CLAUDE.md` so Claude Code loads `AGENTS.md` directly, and updated the section heading to cover all standing rules.

Drafted with OpenCode (`opencode-go/glm-5.4`) in a sandboxed throwaway folder and reviewed independently by Astra, GLM, and Kimi.

## What we learned
- A plain Markdown mention in `CLAUDE.md` does not load `AGENTS.md` in Claude Code; `@./AGENTS.md` does.
- Sandboxed read-only reviewers without a shell cannot run `trail recall`, so the responsible agent must run it and include the output in the brief.
