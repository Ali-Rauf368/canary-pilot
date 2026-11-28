# Canary Pilot

A progressive delivery controller. It moves traffic to a new release step by step, compares the canary to the stable baseline with statistical tests, and then promotes, holds or rolls back on its own.

No dependencies. It runs on Node 24's built-in TypeScript support.

```bash
npm start        # dashboard at http://localhost:4300
npm test         # 12 tests: stats + end-to-end rollout scenarios
```

## How it works

```
 start ─▶ 5% ─bake─▶ judge ─pass─▶ 25% ─▶ 50% ─▶ promote 100%
                       │ hold (inconclusive, up to maxHolds)
                       └ fail / critical regression ─▶ rollback 0%
```

- **Judge** ([src/analysis.ts](src/analysis.ts)): each metric is checked against the baseline.
  - Continuous metrics (latency) are compared on their medians with a **Mann–Whitney U test**, with tie correction.
  - Rate metrics (errors) use a **two-proportion z-test**.
  - A metric fails only if the change is both larger than its tolerance *and* statistically significant. A large change that isn't significant yet counts as `marginal`.
  - Metric results are combined into a weighted score from 0 to 100.
  - If a `critical` metric fails, the rollout rolls back right away, even in the middle of a bake.
- **Controller** ([src/controller.ts](src/controller.ts)): a state machine (`progressing / paused / promoted / rolledback / aborted`). It runs against two interfaces, `TrafficRouter` and `MetricsSource`, so you can plug in Istio or Linkerd for routing and Prometheus or Datadog for metrics.
- **Simulator** ([src/simulator.ts](src/simulator.ts)): a seeded synthetic cluster with four release profiles: `healthy`, `slow`, `buggy` and `fails-under-load`. The last one only breaks once it gets 50% of traffic.

## API

| Method | Path | |
|---|---|---|
| POST | `/api/rollouts?profile=healthy` | start a rollout |
| POST | `/api/rollouts/{pause,resume,abort}` | operator controls |
| GET | `/api/state` | current snapshot |
| GET | `/api/stream` | Server-Sent Events live feed |

## Roadmap

- Prometheus `MetricsSource` and Istio `VirtualService` router
- Kubernetes CRD + operator loop
- Sequential testing (mSPRT) so the controller can decide early without p-hacking
- Persisted rollout history + approval gates
