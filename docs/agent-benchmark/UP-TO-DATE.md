# Bringing judges, models and dependencies up to date

Checked 2026-12-03. Model names change fast and the public sources disagree, so every id below
says where it came from. **Read each vendor's model list (`/v1/models`) before seeding an id.**

## Judges

The platform's judge panel dates from 2025: Claude Opus 4.1, Claude Sonnet 4.5, GPT-5, Codex,
DeepSeek R1, Gemini 2.5 Pro, GLM-4.6 and Kimi K2, at 12.5% each
(`docs/BENCHMARKING-METHODOLOGY.md`). Every one of those has been replaced by its vendor.

**Proposal: the platform's judges are the kit's judges**, so a prompt test and an agent run are
judged the same way:

| Judge | Model | Run through | Source |
|---|---|---|---|
| `fable` | `claude-fable-5-2` | Claude Code | the kit's `config/roles.json`; Anthropic's current top model |
| `neon` | `gemini-4-neon-high` | Antigravity (`agy`) | the kit's `config/roles.json`; `gemini-4-neon` is on Google's Gemini API model list |
| optional third | `gpt-6.2-astra` | Codex | OpenAI's models page lists it as the flagship. Adds a third vendor; the kit would need a Codex judge |

Rules that go with it:

- **Judges are data**, not code: a judges table (name, model, tool, rubric version, active),
  replacing `systemConfig.defaultJudgeModelId` and the hard-coded panel.
- **The rubric is versioned**: task done, tests pass, 1–5 per heading (correctness, code
  quality, error handling, logging, tests, data checks, observability), a reason each.
- **No weights and no blend.** Each verdict is shown on its own, with agreement.
- **Same-vendor flag.** When a judge's vendor is the tested model's vendor (Fable judging an
  Opus run), the verdict is marked, so any home-team bias can be checked.

## The model catalog (`seed-llm-models.ts`)

Today it seeds 12 models from 2024: `claude-3-5-sonnet-20241022`, `claude-3-5-haiku-20241022`,
`claude-3-opus-20240229`, `gpt-4o`, `gpt-4o-mini`, `o1`, `o1-mini`, `gemini-2.0-flash-exp`,
`gemini-1.5-pro`, `gemini-1.5-flash`, `mistral-large-latest`, `deepseek-chat`. All are
superseded, and most are retired.

Proposed replacement:

| Vendor | Ids | Source | Confidence |
|---|---|---|---|
| Anthropic | `claude-fable-5-2`, `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-haiku-5-5` | Anthropic's model table, as cached in the kit's `pricing.json` (2026-11-03), with list prices | high |
| OpenAI | `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6-luna` | OpenAI's API models page. Its own pages disagree on whether the 6.2 or 6.0/6.1 ids are current | medium: check `/v1/models` |
| Google | `gemini-4-carbon`, `gemini-4-neon`, `gemini-4-hydrogen` | Gemini API docs. `gemini-4-argon` is deprecated there: requests route to `gemini-4-carbon` from 2026-12-15 | medium |
| Open-weight | DeepSeek V4.x, Kimi K3, GLM-5.3/5.4, Qwen3.8 | secondary blogs only, which disagree | low: not seeded until confirmed on the vendor's own page |

Prices come from the kit's `pricing.json` where it has them (micro-dollars per 1M tokens, the
unit `llmModels` already uses). Others are left empty and show as unknown, never zero, as in
the kit.

Better than a hand-kept list: a small script that refreshes the catalog from each vendor's
`/models` endpoint and flags ids that disappeared. That is what the old story 2.4 (dynamic model
discovery) is good for.

## Providers (`src/providers/`)

Anthropic, OpenAI and Google are there, tested against mocks only. Before use, one live smoke
call per provider with a current model id (needs the owner's keys, outside CI). The old
benchmark-only `model-interface.ts` goes (TEST-STRUCTURE.md).

## Runtime and dependencies

| What | Today | Latest (npm, 2026-12-03) | Note |
|---|---|---|---|
| Node in CI | 20 | 24 or 26 (LTS) | Node 20 reached end of life in April 2026. The kit needs 22 or later |
| Workers `compatibility_date` | 2025-11-11 | a current date | Raise it with the Wrangler upgrade and run the tests |
| `wrangler` | 4.99.0 | 4.170.0 | Dependabot PR #32 fails only on an out-of-sync lock file |
| `hono` / `zod` / `drizzle-orm` / `vitest` | 4.12 / 4.4 / 0.45.2 / 4.1.8 | 4.13 / 4.6 / 0.45.4 / 4.1.12 | minor |
| `better-sqlite3` (tests) | 12 | 13 | major |
| `next` | 15.5 | 16.5 | major. `next lint` is removed in 16 |
| `eslint` | 8 | 10 | major: flat config |
| `tailwindcss` | 3 | 4 | major: new config format |
| `typescript` | 6 | 7 | major |
| `jest` | 29 | 30 | major |
| `recharts`, `framer-motion`, `lucide-react` | 2, 12, 0.454 | 3, 14, 1.87 | majors |

Order: fix the web build on the current versions first (B0.2), then the minor updates, then one
major at a time with the tests green after each.
