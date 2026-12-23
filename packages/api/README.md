```txt
npm install
npm run dev
```

`npm run dev` uses this checkout's own scratch database (`.wrangler/state`). To serve the real
benchmark results, run `benchmark/bin/platform-api.sh` instead (see [benchmark/README.md](../../benchmark/README.md#start-the-platform-api)).

```txt
npm run deploy
```

[For generating/synchronizing types based on your Worker configuration run](https://developers.cloudflare.com/workers/wrangler/commands/#types):

```txt
npm run cf-typegen
```

Pass the `CloudflareBindings` as generics when instantiation `Hono`:

```ts
// src/index.ts
const app = new Hono<{ Bindings: CloudflareBindings }>()
```
