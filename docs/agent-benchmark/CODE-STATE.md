# State of the code (2026-12-03)

Run on `main` at `76aea56` (last change 2026-06-19), macOS, Node 25.2.1, npm 11.6.2, clean
`npm ci` in each package.

## Summary

| Check | API (`packages/api`) | Web (`packages/web`) |
|---|---|---|
| Install (`npm ci`) | passes; 16 audit findings (1 critical, 9 high) | passes; 24 audit findings (2 critical, 13 high) |
| Tests | **69 of 69 pass** (12 files, vitest) | **fails**: 7 of 8 suites fail to load; the 5 tests that load pass |
| Type check | not set up (no TypeScript in the package; CI does not type-check the API) | **fails**: 25 errors |
| Build | **passes**: `wrangler deploy --dry-run` bundles the Worker (1,171 KiB, 206 KiB gzip) | **fails**: `next build` stops on module-not-found |
| Lint | none configured | **fails**: ESLint config needs `eslint-plugin-react-refresh`, not installed |
| In CI | yes (`ci.yml`: `npm ci` + `vitest run`, Node 20) | no |

So: the API is sound. The web app cannot be built or deployed today. Root `npm run build` runs
the web build, so it fails too.

## API output

```
 Test Files  12 passed (12)
      Tests  69 passed (69)
```

```
Total Upload: 1171.19 KiB / gzip: 206.44 KiB
Your Worker has access to the following bindings:
env.KV   KV Namespace
env.DB   (aibaas) D1 Database
env.ENVIRONMENT ("development")
--dry-run: exiting now.
```

`npx tsc --noEmit` cannot run: TypeScript is not a dependency of the package. Wrangler and
vitest strip types without checking them, so type errors in the API go unnoticed.

## Web output

`next build`:

```
Failed to compile.

./src/pages/auth/RegisterPage.test.tsx
Module not found: Can't resolve 'react-router-dom'
./src/pages/auth/RegisterPage.test.tsx
Module not found: Can't resolve 'vitest'
./src/pages/auth/RegisterPage.tsx
Module not found: Can't resolve 'react-router-dom'
./src/pages/auth/VerifyEmailPage.tsx
Module not found: Can't resolve 'react-router-dom'

> Build failed because of webpack errors
```

**Cause:** files left over from an earlier Vite + React Router version of the app.
`src/pages/` is a reserved folder in Next.js (the Pages Router), so Next tries to build every
file in it as a page. Also left over: `src/App.tsx`, `src/main.tsx`, `index.html`,
`vite.config.ts`, `vitest.config.ts`, and duplicate `next.config.js`/`.mjs`,
`postcss.config.js`/`.mjs`, `tailwind.config.js`/`.ts`.

`jest`:

```
FAIL src/tests/__tests__/contexts/AuthContext.test.tsx
FAIL src/tests/__tests__/components/LoginPage.test.tsx
FAIL src/__tests__/ChangePasswordPage.test.tsx
FAIL src/__tests__/PasswordStrengthMeter.test.tsx
FAIL src/tests/__tests__/services/token.service.test.ts
FAIL src/__tests__/PasswordRequirementsChecklist.test.tsx
FAIL src/__tests__/ResetPasswordPage.test.tsx
PASS __tests__/components/APIKeysPage.test.tsx
Test Suites: 7 failed, 1 passed, 8 total
Tests:       5 passed, 5 total
```

Each failing suite stops at `Cannot find module 'vitest'`: they were written for vitest and the
package runs Jest.

`tsc --noEmit`: 25 errors. The same leftovers (`vitest`, `react-router-dom`, a `firstName` field
that `RegisterData` no longer has) plus Playwright typing errors in `e2e/` (`page.blur`, axe
`RunOptions`, assigning `NODE_ENV`).

`next lint`:

```
Failed to load plugin 'react-refresh' declared in '.eslintrc.cjs':
Cannot find module 'eslint-plugin-react-refresh'
```

## Other findings

- **A private key is committed**: `packages/api/keys/private.pem` and `public.pem`. Nothing in
  `src/` reads them. The repository is public.
- **Passwords** are hashed with unsalted SHA-256 (`packages/api/src/utils/crypto.ts`).
- **Open Dependabot PRs** since July–September 2026 (#23, #29, #30, #32); the last API one
  failed CI.
- **CLAUDE.md** lists four mounted routes; `src/index.ts` also mounts `/v1` and `/test-bank`.
- **The benchmark engine** (`src/services/benchmark/`) and its script are Node-only and use old
  model ids (`claude-3-5-sonnet-20241022`). Not mounted in the Worker.
- **The seed scripts do not run.** `npx tsx src/db/seeds/seed-test-bank.ts` stops at once:
  `Error [ERR_MODULE_NOT_FOUND]: Cannot find module '…/src/db/index'`. `seed-llm-models.ts`
  imports the same deleted module. Nothing in the repo can load the 108 seeded tasks or the
  model catalog into D1 today.
- **CI runs on Node 20**, which reached end of life in April 2026.

None of these were changed in this PR. Fixes are proposed as Epic B0 in
[PROPOSED-SHAPE.md](./PROPOSED-SHAPE.md).
