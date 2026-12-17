# 🚩 FlagForge: self-hosted feature flags

**Ship code dark, then turn it on for the right people.** FlagForge is a small, self-hosted feature-flag service. It has targeting rules, reusable segments and deterministic percentage rollouts. Changes reach your apps over SSE in milliseconds. Every change goes into an audit log with a diff.

![frontend](https://img.shields.io/badge/frontend-vanilla%20JS%20%2B%20Canvas-7c5cff) ![backend](https://img.shields.io/badge/backend-Node.js%20%2F%20Express-22d3ee) ![tests](https://img.shields.io/badge/tests-12%20passing-22c55e)

## Features

- **Flag types:** boolean, string, number and JSON, with up to 20 variations each.
- **Three environments** (Development, Staging, Production). Each one has its own on/off state, rules and keys. You can copy targeting from one environment to another; the on/off state is left as it was.
- **Evaluation order**, as in the big vendors: flag off → individual targets → rules (first match wins) → default rule.
- **17 operators:** `in`, `notIn`, `contains`, `startsWith`, `endsWith`, `matches` (regex), `<`, `≤`, `>`, `≥`, `semver <`, `semver ≥`, date before/after, `is set`, and in / not in segment. Nested attributes (`user.org.id`) and array attributes are supported.
- **Percentage rollouts** use MurmurHash3 on `flagKey.salt.userKey` to pick a bucket from 0 to 99,999. The same user always gets the same variation. When you grow a rollout from 10% to 40%, everyone in the first 10% stays in it. You can **bucket by any attribute**, such as `org`, so a whole company moves together.
- **Segments:** reusable groups made of user keys to always include or exclude, plus rules. A segment can't be deleted while a flag uses it, and the server guards against segments that reference each other in a loop.
- **Live simulator:** paste a user context and the page shows which variation your *unsaved* draft would serve, and why. It also runs a 10,000-user Monte-Carlo chart of the expected split.
- **Live SSE streaming:** a saved change reaches every connected SDK (and the dashboard) at once. The browser SDK reconnects through EventSource; the Node SDK reconnects with exponential backoff.
- **Two kinds of keys:** a *server key* downloads the full ruleset so evaluation happens locally. A *client key* is safe to put in the browser because it only gets back evaluated values. Server keys can be rotated, and connected server SDKs are dropped when you do.
- **Insights:** evaluation counts per hour and per variation, stacked on a Canvas chart. Server SDKs batch their counts and send them in the background.
- **Audit log:** every change records the actor, environment and a line-by-line JSON diff.
- **Safety:** you confirm production changes, a flag has to be archived before it can be deleted, there is an unsaved-changes bar with validation, and admin keys are compared in constant time.
- **Live demo store** (`/demo.html`): a sample shop whose banner, checkout button, grid size and recommendations come from flags. Change a flag in the dashboard and the shop updates without a reload.

## Tech stack

| Layer | Details |
| --- | --- |
| Shared engine | `public/rules.js` (UMD). The same code evaluates flags in the server, the dashboard simulator and both SDKs |
| Frontend | Vanilla JS SPA, HTML5 Canvas charts, EventSource |
| SDK | `public/sdk.js`: the browser uses a client key; Node 18+ uses a server key and evaluates locally |
| Backend | Node.js 20+, Express 4, SSE, JSON file storage with atomic writes |
| Tooling | `node:test` (12 tests), Dockerfile with healthcheck, GitHub Actions (Node 20/22 + Docker build) |

## Run locally

```bash
git clone https://github.com/RaximjonRaximov/flagforge-toggles.git
cd flagforge-toggles
npm install
ADMIN_KEY=my-secret npm start   # http://localhost:3000
npm test
```

If you don't set `ADMIN_KEY`, a random admin key is created, printed to the console and saved in the data file. Demo flags and a segment are created on the first start. Open **▶ Live demo store** in the sidebar to watch flags change live.

With Docker:

```bash
docker build -t flagforge .
docker run -p 3000:3000 -e ADMIN_KEY=my-secret -v flagforge-data:/data flagforge
```

Environment variables: `PORT` (default `3000`), `ADMIN_KEY` and `DATA_FILE` (default `./data/db.json`).

## Using the SDK

```js
// Node: local evaluation, no network call per check
const FlagForge = require('./sdk.js');            // copy public/sdk.js + public/rules.js
const ff = await FlagForge.init({ baseUrl: 'http://localhost:3000', key: process.env.FLAGFORGE_SDK_KEY });
if (ff.variation('new-checkout', false, { key: user.id, country: 'UZ' })) { /* new flow */ }
ff.on('change', keys => console.log('flags changed', keys));
```

```html
<!-- Browser: client key, the server evaluates -->
<script src="http://localhost:3000/rules.js"></script>
<script src="http://localhost:3000/sdk.js"></script>
<script>
  const ff = await FlagForge.init({ baseUrl: 'http://localhost:3000', key: 'cli-pro-…', context: { key: 'user-42' } });
  ff.variation('banner-theme', 'classic');
</script>
```

## API

Admin endpoints need `Authorization: Bearer <ADMIN_KEY>` (and an optional `X-Actor` header for the audit log).

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/api/health` | Health check |
| GET | `/api/meta` | Supported operators |
| GET | `/api/environments` | Environments and their keys |
| POST | `/api/environments/:env/rotate` | Rotate the server SDK key |
| GET / POST | `/api/flags` | List (`?q=&tag=&archived=`) or create `{ key, name, type, variations, tags, temporary }` |
| GET / PATCH | `/api/flags/:key` | Read, or update name, description, tags and variations |
| PUT | `/api/flags/:key/environments/:env` | Replace targeting `{ on, offVariation, targets, rules, fallthrough }` |
| POST | `/api/flags/:key/environments/:env/toggle` | Turn on/off `{ on? }` |
| POST | `/api/flags/:key/copy` | Copy targeting `{ from, to }` |
| POST / DELETE | `/api/flags/:key/archive`, `/api/flags/:key` | Archive or restore, then delete (archived flags only) |
| GET | `/api/flags/:key/insights?env=` | Hourly evaluation counts per variation (24h) |
| GET / PUT / DELETE | `/api/segments[/:key]` | Manage segments |
| GET | `/api/audit?flag=&env=&limit=` | Audit log with before/after |
| POST | `/api/evaluate` | Dry-run `{ flagKey, env, context, draft? }` |
| GET | `/sdk/ruleset` | 🔑 server key: full ruleset for one environment |
| POST | `/sdk/evaluate` | 🔑 client or server key: `{ context, flags?, withReasons? }` → values |
| POST | `/sdk/events` | 🔑 server key: `{ counts: [{ flag, variation, count }] }` |
| GET | `/sdk/stream?key=` | SSE stream of `change` events |

## Project structure

```
public/  rules.js · sdk.js · app.js · index.html · style.css · demo.html
src/     store.js (JSON persistence)
server.js  Express app (createApp is exported for tests)
test/    rules.test.js · api.test.js
```

## License

MIT
