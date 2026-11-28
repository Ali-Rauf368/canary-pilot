// HTTP API + Server-Sent Events live dashboard.

import { createServer, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { RolloutController } from './controller.ts';
import { SimulatedCluster, profiles } from './simulator.ts';
import { defaultRollout } from './config.ts';

const PORT = Number(process.env.PORT ?? 4300);
const TICK_MS = Number(process.env.TICK_MS ?? 1000);

let controller: RolloutController | null = null;
let timer: NodeJS.Timeout | null = null;
const clients = new Set<ServerResponse>();

function broadcast(data: unknown) {
  const line = `data: ${JSON.stringify(data)}\n\n`;
  for (const c of clients) c.write(line);
}

function snapshot() {
  if (!controller) return { phase: 'idle', weight: 0, history: [] };
  return { phase: controller.phase, weight: controller.weight, step: controller.stepIndex, history: controller.history };
}

async function startRollout(profile: string) {
  if (timer) clearInterval(timer);
  const cluster = new SimulatedCluster(profiles[profile], { seed: Date.now() & 0xffff });
  controller = new RolloutController(defaultRollout, cluster, cluster);
  controller.on('event', (ev) => broadcast({ type: 'event', event: ev, phase: controller!.phase, weight: controller!.weight }));
  broadcast({ type: 'reset', profile });
  await controller.start();
  timer = setInterval(async () => {
    if (!controller || controller.isTerminal()) { if (timer) clearInterval(timer); return; }
    await controller.tick();
  }, TICK_MS);
}

const json = (res: ServerResponse, code: number, body: unknown) => {
  res.writeHead(code, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://x');
  try {
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(await readFile(new URL('../public/index.html', import.meta.url)));
    }
    if (req.method === 'GET' && url.pathname === '/api/state') return json(res, 200, snapshot());
    if (req.method === 'GET' && url.pathname === '/api/profiles') return json(res, 200, Object.keys(profiles));
    if (req.method === 'GET' && url.pathname === '/api/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify({ type: 'snapshot', ...snapshot() })}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/rollouts') {
      const profile = url.searchParams.get('profile') ?? 'healthy';
      if (!profiles[profile]) return json(res, 400, { error: `unknown profile ${profile}` });
      await startRollout(profile);
      return json(res, 201, snapshot());
    }
    const action = url.pathname.match(/^\/api\/rollouts\/(pause|resume|abort)$/)?.[1];
    if (req.method === 'POST' && action) {
      if (!controller) return json(res, 409, { error: 'no rollout' });
      if (action === 'abort') await controller.abort();
      else controller[action]();
      return json(res, 200, snapshot());
    }
    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 500, { error: String(e) });
  }
}).listen(PORT, () => console.log(`Canary Pilot on http://localhost:${PORT}`));
