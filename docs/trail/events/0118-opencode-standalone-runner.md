---
schema: 1
kind: pr
pr: 118
title: Always pass --standalone on OpenCode CLI calls in benchmark runner
date: 2026-12-28
session: b52dbe3b-a5cb-4c6e-acd1-3fa890f544be
agent: antigravity
---

## What happened
Updated `benchmark/kit/runner/run-claude-code.mjs` so every OpenCode invocation passes `--standalone`:
- `opencode run --standalone --format json --model <model> ...`
- `opencode --standalone --version` for the frozen tool-version check

Added a unit test verifying `--standalone` is always present in OpenCode runner arguments (initial and resumed calls).

## What we learned
Without `--standalone`, OpenCode CLI calls attach to a shared OpenCode service started by Tamma Desktop, which can trigger macOS folder permission prompts in Tamma's name.
