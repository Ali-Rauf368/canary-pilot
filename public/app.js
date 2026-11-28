const $ = (id) => document.getElementById(id);
const token = new URLSearchParams(location.search).get('token');
const api = async (path, opts = {}) => {
  const res = await fetch(path, {
    ...opts,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

let rollouts = [];
let selected = null; // full detail of selected rollout
let aiEnabled = false;
let streaming = ''; // in-flight AI report text for selected rollout

// ---------- bootstrap ----------
const health = await api('/api/health');
aiEnabled = health.ai.enabled;
$('aiPill').textContent = aiEnabled ? `AI: ${health.ai.model}` : 'AI: off (set ANTHROPIC_API_KEY)';
$('aiPill').classList.toggle('on', aiEnabled);
$('planBtn').disabled = !aiEnabled;

const meta = await api('/api/meta');
$('profile').innerHTML = meta.profiles.map((p) => `<option>${p}</option>`).join('');
$('config').value = JSON.stringify(meta.defaultConfig, null, 2);
await refreshList();

// ---------- AI planner ----------
$('planBtn').onclick = async () => {
  const btn = $('planBtn');
  btn.disabled = true; btn.textContent = 'Claude is planning…';
  $('planOut').innerHTML = '';
  try {
    const plan = await api('/api/ai/plan', { method: 'POST', body: JSON.stringify({ description: $('desc').value }) });
    $('config').value = JSON.stringify(plan.config, null, 2);
    $('config').dataset.plannedBy = $('desc').value;
    const cls = { low: 'pass', medium: 'marginal', high: 'fail' }[plan.risk];
    $('planOut').innerHTML = `<div class="plan"><b class="${cls}">Risk: ${esc(plan.risk)}</b> · ${plan.config.steps.join('% → ')}% → 100%<br>${esc(plan.rationale)}</div>`;
  } catch (e) {
    $('planOut').innerHTML = `<div class="err">${esc(e.message)}</div>`;
  } finally {
    btn.disabled = false; btn.textContent = '✨ Plan with Claude';
  }
};

// ---------- create ----------
$('startBtn').onclick = async () => {
  $('createErr').textContent = '';
  let config;
  try { config = JSON.parse($('config').value); } catch { $('createErr').textContent = 'config is not valid JSON'; return; }
  try {
    const r = await api('/api/rollouts', {
      method: 'POST',
      body: JSON.stringify({ service: $('service').value, profile: $('profile').value, config, plannedBy: $('config').dataset.plannedBy || undefined }),
    });
    await refreshList();
    select(r.id);
  } catch (e) { $('createErr').textContent = e.message; }
};
$('config').oninput = () => delete $('config').dataset.plannedBy;

// ---------- list ----------
async function refreshList() {
  rollouts = await api('/api/rollouts');
  renderList();
  const s = (await api('/api/meta')).stats;
  $('stats').textContent = Object.entries(s).map(([k, v]) => `${v} ${k}`).join(' · ');
}
function renderList() {
  $('list').innerHTML = rollouts.length ? rollouts.map((r) => `
    <div class="item ${selected?.id === r.id ? 'sel' : ''}" data-id="${r.id}">
      <div><b>${esc(r.service)}</b> <small>#${r.id} · ${esc(r.profile)}</small><br><small>${new Date(r.createdAt).toLocaleTimeString()}</small></div>
      <div style="text-align:right"><span class="phase p-${r.phase}">${r.phase}</span><br><small>${r.weight}%</small></div>
    </div>`).join('') : '<div class="muted">No rollouts yet</div>';
  for (const el of $('list').querySelectorAll('.item')) el.onclick = () => select(Number(el.dataset.id));
}

async function select(id) {
  streaming = '';
  selected = await api(`/api/rollouts/${id}`);
  renderList();
  renderDetail();
}

// ---------- detail ----------
function renderDetail() {
  const r = selected;
  if (!r) return;
  const last = [...r.events].reverse().find((e) => e.analysis)?.analysis;
  const running = ['progressing', 'paused', 'idle'].includes(r.phase);
  const report = r.reports[0];
  $('detail').innerHTML = `
    <div class="panel">
      <div class="row" style="margin:0;justify-content:space-between">
        <div><b style="font-size:18px">${esc(r.service)}</b> <span class="muted">#${r.id} · profile ${esc(r.profile)}</span></div>
        <div class="row" style="margin:0">
          <button data-a="pause" ${r.phase !== 'progressing' ? 'disabled' : ''}>Pause</button>
          <button data-a="resume" ${r.phase !== 'paused' ? 'disabled' : ''}>Resume</button>
          <button data-a="abort" ${!running ? 'disabled' : ''}>Abort</button>
        </div>
      </div>
      <div class="traffic"><div class="stable" style="width:${100 - r.weight}%">${r.weight < 92 ? `stable ${100 - r.weight}%` : ''}</div><div class="canary" style="width:${r.weight}%">${r.weight > 8 ? `canary ${r.weight}%` : ''}</div></div>
      <div class="kpis">
        <div class="kpi"><b class="phase p-${r.phase}" style="font-size:20px">${r.phase}</b><span>phase</span></div>
        <div class="kpi"><b>${last?.score ?? '–'}</b><span>canary score</span></div>
        <div class="kpi"><b>${r.config.steps.join(' → ')}</b><span>steps (%)</span></div>
        <div class="kpi"><b>${r.events.length}</b><span>events</span></div>
      </div>
      ${r.plannedBy ? `<div class="plan">✨ Planned by Claude from: “${esc(r.plannedBy)}”</div>` : ''}
    </div>
    <div class="panel"><h2>Score & traffic over time</h2>${chart(r.events)}</div>
    <div class="panel"><h2>Latest analysis</h2>
      <table><thead><tr><th>Metric</th><th>Baseline</th><th>Canary</th><th>Δ</th><th>p-value</th><th>Verdict</th></tr></thead>
      <tbody>${(last?.metrics ?? []).map((m) => `<tr><td>${m.name}${m.critical ? ' ★' : ''}</td><td>${fmt(m.baselineMedian)}</td><td>${fmt(m.canaryMedian)}</td>
        <td>${(m.relativeChange * 100).toFixed(1)}%</td><td>${m.p < 1 ? m.p.toExponential(1) : '1'}</td><td class="${m.verdict}">${m.verdict}</td></tr>`).join('') || '<tr><td colspan=6 class="muted">waiting for data…</td></tr>'}</tbody></table>
    </div>
    <div class="panel"><h2>✨ AI release report</h2>
      <div id="report" class="report">${streaming ? md(streaming) : report ? md(report.content) + `<p class="muted">Generated by ${esc(report.model)} · ${new Date(report.createdAt).toLocaleString()}</p>` : `<p class="muted">${running ? 'A report is generated automatically when the rollout finishes.' : 'No report yet.'}</p>`}</div>
      <div class="row"><button class="ai" id="reportBtn" ${!aiEnabled || running || streaming ? 'disabled' : ''}>${report ? 'Regenerate' : 'Generate'} report</button><span id="reportErr" class="err"></span></div>
    </div>
    <div class="panel"><h2>Event log</h2><div id="log">${[...r.events].reverse().map((e) => `<div class="${e.message.startsWith('ROLLBACK') ? 'fail' : ''}">${new Date(e.at).toLocaleTimeString()}  ${esc(e.message)}</div>`).join('')}</div></div>`;
  for (const b of $('detail').querySelectorAll('[data-a]')) {
    b.onclick = () => api(`/api/rollouts/${r.id}/${b.dataset.a}`, { method: 'POST' }).catch((e) => alert(e.message));
  }
  $('reportBtn').onclick = () => api(`/api/rollouts/${r.id}/report`, { method: 'POST' }).catch((e) => ($('reportErr').textContent = e.message));
  if (streaming) $('report').classList.add('cursor');
}

const fmt = (n) => (n == null || Number.isNaN(n) ? '–' : n < 1 ? (n * 100).toFixed(2) + '%' : n.toFixed(1));

function chart(events) {
  const pts = events.filter((e) => e.analysis);
  if (pts.length < 2) return '<div class="muted">collecting…</div>';
  const W = 800, H = 160, P = 24, t0 = pts[0].at, t1 = pts.at(-1).at || t0 + 1;
  const x = (t) => P + ((t - t0) / Math.max(1, t1 - t0)) * (W - 2 * P);
  const y = (v) => H - P - (v / 100) * (H - 2 * P);
  const line = (key, color) => `<polyline fill="none" stroke="${color}" stroke-width="2" points="${pts.map((e) => `${x(e.at).toFixed(1)},${y(key(e)).toFixed(1)}`).join(' ')}"/>`;
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="score and canary weight over time">
    ${[0, 50, 100].map((v) => `<line x1="${P}" x2="${W - P}" y1="${y(v)}" y2="${y(v)}" stroke="#252a34"/><text x="2" y="${y(v) + 3}">${v}</text>`).join('')}
    ${line((e) => e.weight, '#6e7681')}${line((e) => e.analysis.score, '#58a6ff')}
    <text x="${W - 150}" y="14" style="fill:#58a6ff">— score</text><text x="${W - 80}" y="14" style="fill:#8a90a0">— weight %</text>
  </svg>`;
}

// Minimal, escaped markdown renderer (headings, bold, code, lists, paragraphs).
function md(src) {
  const inline = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
  let html = '', list = null;
  for (const raw of src.split('\n')) {
    const l = raw.trimEnd();
    const li = l.match(/^\s*(?:[-*]|\d+\.)\s+(.*)/);
    if (li) { if (!list) { list = /^\s*\d/.test(l) ? 'ol' : 'ul'; html += `<${list}>`; } html += `<li>${inline(li[1])}</li>`; continue; }
    if (list) { html += `</${list}>`; list = null; }
    const h = l.match(/^(#{1,4})\s+(.*)/);
    if (h) html += `<h3>${inline(h[2])}</h3>`;
    else if (l) html += `<p>${inline(l)}</p>`;
  }
  return html + (list ? `</${list}>` : '');
}

// ---------- live updates ----------
let pending = null;
const scheduleRefresh = () => { if (!pending) pending = setTimeout(async () => { pending = null; await refreshList(); if (selected) { const s = streaming; selected = await api(`/api/rollouts/${selected.id}`); streaming = s; renderDetail(); } }, 150); };

const es = new EventSource('/api/stream' + (token ? `?token=${encodeURIComponent(token)}` : ''));
es.onmessage = (e) => {
  const msg = JSON.parse(e.data);
  const mine = selected && msg.id === selected.id;
  switch (msg.type) {
    case 'rollout': case 'event': scheduleRefresh(); break;
    case 'report-start': if (mine) { streaming = ' '; renderDetail(); } break;
    case 'report-chunk': if (mine) { streaming += msg.text; $('report').innerHTML = md(streaming); $('report').classList.add('cursor'); } break;
    case 'report-done': if (mine) { streaming = ''; scheduleRefresh(); } break;
    case 'report-error': if (mine) { streaming = ''; renderDetail(); $('reportErr').textContent = msg.error; } break;
  }
};
