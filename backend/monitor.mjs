import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/monitor', ['index.html', 'text/html']],
  ['/monitor/', ['index.html', 'text/html']],
  ['/monitor/style.css', ['style.css', 'text/css']],
  ['/monitor/app.js', ['app.js', 'text/javascript']],
]);

// Retain all live requests and a small, process-local history of finished ones.
export function createMonitor(historyLimit = 20) {
  const runs = new Map();
  const clients = new Set();

  function publish(run) {
    const finished = [...runs.values()].filter(r => r.ended !== null).sort((a, b) => a.ended - b.ended);
    const removed = finished.slice(0, Math.max(0, finished.length - historyLimit)).map(r => r.id);
    for (const id of removed) runs.delete(id);
    if (!clients.size) return;
    const packet = 'event: update\ndata: ' + JSON.stringify({ run, removed }) + '\n\n';
    for (const client of clients) {
      if (client.writableLength > 4 * 1024 * 1024) client.destroy();
      else client.write(packet);
    }
  }

  function begin(claim, level, model, context) {
    const now = Date.now();
    const run = { id: randomUUID(), claim, level, model, started: now, ended: null, status: 'running', events: [] };
    runs.set(run.id, run);
    const stageNames = { input:'接收原文', rephrase:'补全说法', search:'并行检索', gather:'去重', validate:'验证相关性', filter:'选取证据', judge:'判定', return:'回传' };
    function terminal(stage, kind, data) {
      const status = { input:'开始', output:'完成', completed:'完成', failed:'失败', cancelled:'取消' }[kind];
      const line = new Date().toISOString() + ' [' + run.id.slice(0, 8) + '] +' + ((Date.now() - now) / 1000).toFixed(1) +
        '秒 ' + stageNames[stage] + ' ' + (status || '') + ' ' + (data.message || '') +
        (data.elapsedMs == null ? '' : '（' + (data.elapsedMs / 1000).toFixed(1) + ' 秒）');
      if (data.severity === 'error' || kind === 'failed') console.error(line);
      else console.log(line);
    }
    function record(stage, kind, data) {
      if (run.ended !== null) return;
      terminal(stage, kind, data);
      run.events.push({ stage, kind, at: Date.now(), data });
      publish(run);
    }
    record('input', 'output', { claim, level, ...(context && { context }) });
    function finish(status, data) {
      if (run.ended !== null) return;
      terminal('return', status, data);
      run.status = status;
      run.ended = Date.now();
      run.events.push({ stage: 'return', kind: status, at: run.ended, data });
      publish(run);
    }
    return { record, finish };
  }

  async function serve(req, res) {
    if (!assets.has(req.url) && req.url !== '/monitor/events') return false;
    const origin = req.headers.origin;
    if (req.method !== 'GET' || (origin && origin !== 'http://' + req.headers.host) ||
        (req.headers['sec-fetch-site'] === 'cross-site' && req.headers['sec-fetch-mode'] !== 'navigate')) {
      res.writeHead(403).end();
      return true;
    }
    const headers = {
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'self'; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
    };
    if (req.url === '/monitor/events') {
      res.writeHead(200, { ...headers, 'Content-Type': 'text/event-stream; charset=utf-8' });
      res.write('event: snapshot\ndata: ' + JSON.stringify([...runs.values()]) + '\n\n');
      clients.add(res);
      const timer = setInterval(() => { if (!res.writableNeedDrain) res.write(': keepalive\n\n'); }, 15000);
      res.on('close', () => { clearInterval(timer); clients.delete(res); });
    } else {
      const [name, mime] = assets.get(req.url);
      const bytes = await readFile(new URL('./dashboard/' + name, import.meta.url));
      res.writeHead(200, { ...headers, 'Content-Type': mime + '; charset=utf-8' }).end(bytes);
    }
    return true;
  }
  return { begin, serve };
}
