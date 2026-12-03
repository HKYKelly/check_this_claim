import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createServer } from '../backend/server.mjs';

function request(port, path, options = {}) {
  const req = http.request({ host: '127.0.0.1', port, path, method: options.method,
    headers: { host: '127.0.0.1:8765', ...options.headers } });
  const response = once(req, 'response').then(([res]) => res);
  req.end(options.body);
  return response;
}
async function* messages(res) {
  res.setEncoding('utf8');
  let text = '';
  for await (const chunk of res) {
    text += chunk;
    let end;
    while ((end = text.indexOf('\n\n')) >= 0) {
      const record = text.slice(0, end);
      text = text.slice(end + 2);
      if (record.startsWith('event:')) yield JSON.parse(record.split('\ndata: ')[1]);
    }
  }
}
async function collect(res) {
  let s = '';
  for await (const chunk of res) s += chunk;
  return s;
}

test('monitor follows concurrent real HTTP checks, recovers history, and isolates origin access', { timeout: 8000 }, async t => {
  const context = { title: '主题', before: '前文', after: '后文' };
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const server = createServer(async (claim, signal, { onTrace, onDiagnostic, context: received }) => {
    if (claim === '等待') assert.deepEqual(received, context);
    onTrace('search', 'input', { claim });
    if (claim === '失败') {
      onDiagnostic('search', { message: '检索词 2 失败（上游状态码 429）', severity: 'error', elapsedMs: 12 });
      throw Error();
    }
    if (claim === '取消') await once(signal, 'abort');
    if (claim === '等待') await gate;
    onTrace('search', 'output', { sources: [], queries: [] });
    return { verdict: 'insufficient_evidence', sources: [], reasons: [{ explanation: '无来源', sourceIds: [] }] };
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  t.after(() => { release(); server.closeAllConnections(); server.close(); });
  const post = (claim, streaming = false) => request(port, '/api/check', { method: 'POST',
    headers: { 'content-type': 'application/json', accept: streaming ? 'application/x-ndjson' : 'application/json' },
    body: JSON.stringify({ claim, context: claim === '等待' ? context : undefined }) });
  const feed = await request(port, '/monitor/events');
  const updates = messages(feed);
  assert.deepEqual((await updates.next()).value, []);
  const pending = post('等待');
  let live = (await updates.next()).value.run;
  assert.equal(live.status, 'running');
  assert.equal(live.claim, '等待');
  assert.deepEqual(live.events[0].data.context, context);
  const failed = await post('失败');
  assert.equal(failed.statusCode, 502); await collect(failed);
  const cancelled = await post('取消', true);
  cancelled.destroy();
  release();
  assert.equal(JSON.parse(await collect(await pending)).verdict, 'insufficient_evidence');
  const finished = new Map();
  while (finished.size !== 3) {
    const { run } = (await updates.next()).value;
    if (run.ended) finished.set(run.claim, run);
  }
  assert.equal(finished.get('等待').id, live.id);
  assert.deepEqual(finished.get('等待').events.map(e => e.stage), ['input','search','search','return']);
  assert.equal(finished.get('失败').status, 'failed');
  assert.equal(finished.get('取消').status, 'cancelled');
  assert.match(finished.get('取消').events.at(-1).data.message, /并行检索期间客户端断开连接/);
  assert.equal(finished.get('失败').events.find(e => e.kind === 'log').data.severity, 'error');
  assert.match(finished.get('失败').events.at(-1).data.message, /并行检索/);
  const invalid = await request(port, '/api/check', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ claim: '测试', context: { after: '字'.repeat(601) } }) });
  assert.equal(invalid.statusCode, 400);
  await collect(invalid);
  feed.destroy();
  const reconnect = await request(port, '/monitor/events');
  const restored = (await messages(reconnect).next()).value;
  assert.deepEqual(new Set(restored.map(r => r.id)), new Set([...finished.values()].map(r => r.id)));
  reconnect.destroy();
  for (const headers of [{ origin: 'https://example.com' }, { 'sec-fetch-site': 'cross-site' }, { host: 'example.com:8765' }]) {
    const denied = await request(port, '/monitor/events', { headers });
    assert.equal(denied.statusCode, 403); await collect(denied);
  }
});
