# Canary Pilot

A full-stack progressive delivery platform. It moves traffic to a new release step by step and compares the canary to the stable baseline with statistical tests. It then promotes, holds or rolls back on its own. Claude plans rollouts from a plain-English description of the change, and writes the release report when a rollout finishes.

```bash
npm install
export ANTHROPIC_API_KEY=...   # optional; AI features turn off cleanly without it
npm start                      # http://localhost:4300
npm test                       # 20 tests
npm run typecheck
```

| Env var | Default | |
|---|---|---|
| `PORT` | `4300` | HTTP port |
| `DB_PATH` | `canary-pilot.db` | SQLite file (`:memory:` for ephemeral) |
| `TICK_MS` | `1000` | analysis interval |
| `API_TOKEN` | unset | if set, every `/api/*` route except `/api/health` needs `Authorization: Bearer <token>` (the dashboard reads it from `?token=`) |
| `CLAUDE_MODEL` | `claude-opus-5-5` | model for AI features |

## Architecture

```
 Browser SPA (public/)  ──REST──▶  server.ts  ──▶  RolloutManager ──▶ RolloutController ×N ──▶ TrafficRouter / MetricsSource
        ▲                              │                 │                   │                      (simulator today)
        └──────── SSE (/api/stream) ◀──┴── broadcasts ◀──┤                   └─▶ analysis.ts (Mann–Whitney U, two-proportion z)
                                                         ├─▶ Store (node:sqlite: rollouts, events, reports)
                                                         └─▶ AiService (Claude: planner + release analyst)
```

- **Stats engine** ([src/analysis.ts](src/analysis.ts), [src/stats.ts](src/stats.ts)):
  - Latency is compared with a Mann–Whitney U test. Error rate uses a two-proportion z-test.
  - A metric fails only if its change is bigger than the tolerance *and* statistically significant.
  - Metric results combine into a weighted 0–100 score. A failing critical metric triggers an immediate rollback.
- **Controller** ([src/controller.ts](src/controller.ts)):
  - A state machine that moves through steps, bakes, holds or rolls back.
  - It's written against `TrafficRouter` and `MetricsSource` interfaces, so Istio or Prometheus can be plugged in later.
- **Manager** ([src/manager.ts](src/manager.ts)):
  - Runs many rollouts at once, with only one per service at a time.
  - Saves every event to SQLite and streams updates to the dashboard.
  - After a restart, rollouts that were still running are marked as aborted.
- **API** ([src/server.ts](src/server.ts)): input checked with zod, an optional bearer token, a size limit on request bodies, and one Server-Sent Events stream for live updates.
- **Dashboard** ([public/](public/)):
  - Rollout list and live detail view, with a traffic split bar, a score and weight chart, a per-metric statistics table and an event log.
  - The AI planner and an AI report that streams in as it's written.

## AI features ([src/ai.ts](src/ai.ts))

1. **Rollout planner:** describe the change (for example, "switching the payments DB driver, latency-sensitive"). Claude returns a rollout config with a risk level and a short rationale.
   - It uses structured outputs (`messages.parse` with a zod schema), and zod checks the result again.
   - Rules the JSON schema can't express, such as steps that must go up, are enforced in that second check.
2. **Release analyst:** when a rollout is promoted or rolled back, Claude writes a postmortem-style report from the event log and the metric statistics, and the report streams live to the dashboard.
   - The event log is trimmed before sending: only the decision events keep their full statistics.
   - Reports are saved to the database and can be generated again.

Both use `claude-opus-5-5` with server-side refusal fallbacks (`fallbacks: "default"`). They handle the `refusal` and `max_tokens` stop reasons and map SDK errors to HTTP status codes using the SDK's error classes. Tests use a fake `AiService`, so `npm test` never calls the API.

## API

| Method | Path | |
|---|---|---|
| GET | `/api/health` | status + AI availability (public) |
| GET | `/api/meta` | profiles, default config, outcome stats |
| GET/POST | `/api/rollouts` | list / create `{service, profile, config?, plannedBy?}` |
| GET | `/api/rollouts/:id` | rollout + events + AI reports |
| POST | `/api/rollouts/:id/{pause,resume,abort}` | operator controls |
| POST | `/api/rollouts/:id/report` | (re)generate AI report (streams over SSE) |
| POST | `/api/ai/plan` | `{description}` → `{config, rationale, risk}` |
| GET | `/api/stream` | Server-Sent Events |

## Roadmap

- Prometheus `MetricsSource` and Istio `VirtualService` router
- Kubernetes CRD + operator loop
- Sequential testing (mSPRT) so the controller can decide early without p-hacking
- Approval gates before promotion
