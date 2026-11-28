// HTTP API + Server-Sent Events + static dashboard.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import { Store } from './db.ts';
import { RolloutManager, type Broadcast } from './manager.ts';
import { createAi, toAiError, type AiService } from './ai.ts';
import { profiles } from './simulator.ts';
import { defaultRollout } from './config.ts';
import { CreateRolloutSchema } from './schema.ts';

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export function createApp(opts: { store?: Store; ai?: AiService; tickMs?: number; token?: string } = {}) {
  const store = opts.store ?? new Store();
  const ai = opts.ai ?? createAi();
  const token = opts.token ?? process.env.API_TOKEN;
  const abandoned = store.abandonInFlight();
  if (abandoned) console.log(`marked ${abandoned} interrupted rollout(s) as aborted`);
  const manager = new RolloutManager(store, ai, { tickMs: opts.tickMs ?? Number(process.env.TICK_MS ?? 1000) });
  const clients = new Set<ServerResponse>();

  manager.on('broadcast', (msg: Broadcast) => {
    const line = `data: ${JSON.stringify(msg)}\n\n`;
    for (const c of clients) c.write(line);
  });

  const json = (res: ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  async function body(req: IncomingMessage): Promise<unknown> {
    let size = 0;
    const chunks: Buffer[] = [];
    for await (const c of req) {
      size += c.length;
      if (size > 64 * 1024) throw new HttpError(413, 'body too large');
      chunks.push(c);
    }
    if (!chunks.length) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString()); } catch { throw new HttpError(400, 'invalid JSON'); }
  }

  function authorized(req: IncomingMessage, url: URL) {
    if (!token) return true;
    const given = (req.headers.authorization?.replace(/^Bearer /, '') ?? url.searchParams.get('token') ?? '');
    const a = Buffer.from(given), b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname;
    try {
      if (req.method === 'GET' && (path === '/' || path === '/app.js')) {
        const file = path === '/' ? 'index.html' : 'app.js';
        res.writeHead(200, { 'content-type': path === '/' ? 'text/html' : 'text/javascript' });
        return res.end(await readFile(new URL(`../public/${file}`, import.meta.url)));
      }
      if (path === '/api/health') {
        return json(res, 200, { ok: true, ai: { enabled: ai.enabled, model: ai.model }, auth: !!token });
      }
      if (path.startsWith('/api/') && !authorized(req, url)) throw new HttpError(401, 'unauthorized');

      if (req.method === 'GET' && path === '/api/meta') {
        return json(res, 200, { profiles: Object.keys(profiles), defaultConfig: defaultRollout, stats: store.stats() });
      }
      if (req.method === 'GET' && path === '/api/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
        res.write(': connected\n\n');
        clients.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 15000);
        req.on('close', () => { clearInterval(ping); clients.delete(res); });
        return;
      }
      if (req.method === 'GET' && path === '/api/rollouts') return json(res, 200, store.listRollouts());
      if (req.method === 'POST' && path === '/api/rollouts') {
        const parsed = CreateRolloutSchema.safeParse(await body(req));
        if (!parsed.success) throw new HttpError(400, parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
        const { service, profile, config, plannedBy } = parsed.data;
        const id = await manager.create(service, profile, config ?? defaultRollout, plannedBy);
        return json(res, 201, store.getRollout(id));
      }
      if (req.method === 'POST' && path === '/api/ai/plan') {
        const b = (await body(req)) as { description?: unknown };
        if (typeof b.description !== 'string' || b.description.trim().length < 5 || b.description.length > 2000) {
          throw new HttpError(400, 'description must be 5-2000 characters');
        }
        try { return json(res, 200, await ai.plan(b.description.trim())); } catch (e) { throw toAiError(e); }
      }

      const m = path.match(/^\/api\/rollouts\/(\d+)(?:\/(pause|resume|abort|report))?$/);
      if (m) {
        const id = Number(m[1]);
        const rollout = store.getRollout(id);
        if (!rollout) throw new HttpError(404, 'rollout not found');
        if (req.method === 'GET' && !m[2]) {
          return json(res, 200, { ...rollout, events: store.events(id), reports: store.reports(id) });
        }
        if (req.method === 'POST' && m[2] === 'report') {
          if (!ai.enabled) throw new HttpError(503, 'AI is disabled: set ANTHROPIC_API_KEY');
          manager.report(id).catch(() => {}); // streamed over SSE
          return json(res, 202, { started: true });
        }
        if (req.method === 'POST' && m[2]) {
          await manager.control(id, m[2] as 'pause' | 'resume' | 'abort');
          return json(res, 200, store.getRollout(id));
        }
      }
      throw new HttpError(404, 'not found');
    } catch (e: any) {
      const status = typeof e?.status === 'number' ? e.status : 500;
      if (status === 500) console.error(e);
      if (!res.headersSent) json(res, status, { error: e?.message ?? String(e) });
    }
  });

  return { server, manager, store, close: () => { manager.shutdown(); for (const c of clients) c.end(); server.close(); } };
}

if (import.meta.main) {
  const PORT = Number(process.env.PORT ?? 4300);
  const { server, close } = createApp();
  server.listen(PORT, () => console.log(`Canary Pilot on http://localhost:${PORT}`));
  process.on('SIGINT', () => { close(); process.exit(0); });
}
