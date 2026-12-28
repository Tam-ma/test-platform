---
schema: 1
kind: pr
pr: 116
title: Add standing code review, documentation, and own-choices rules to agent instructions
date: 2026-12-28
session: b52dbe3b-a5cb-4c6e-acd1-3fa890f544be
agent: antigravity
---

## What happened
Added two standing repository rules to `AGENTS.md` (outside the `agent-trail` markers) and referenced them from `CLAUDE.md`:
- Independent code reviews for repository changes by Astra (`gpt-6.3-astra`), GLM (`opencode-go/glm-5.4`), and Kimi (`opencode-go/kimi-k3.1-pro`), plus OpenCode documentation drafting/checking and throwaway-copy safety rules (explicitly separate from benchmark judging, which remains Fable and Neon).
- A running list of taste and design choices made outside the owner's prompt, recording the other options actually considered.

Drafted with OpenCode (`opencode-go/glm-5.4`) in a throwaway copy and reviewed independently by Astra, GLM, and Kimi.

## What we learned
- Running all three independent reviewers caught complementary details: Astra caught tightening the hidden-answer ban to cover the throwaway copy as well as prompts; GLM caught scoping the running-list rule in `CLAUDE.md` to all work and including the PR's trail event before merge.

## Keep doing
- Always run OpenCode inside a fresh throwaway copy with no git remotes, no credentials, read-only permissions for reviews, and no hidden benchmark answers.
