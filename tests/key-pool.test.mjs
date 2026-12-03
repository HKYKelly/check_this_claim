import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createKeyPool } from '../backend/key-pool.mjs';
import { loadKeys } from '../backend/nvidia.mjs';

const slots = [1, 2, 3, 4, 5, 6, 7, 8].map(slot => ({ slot, key: 'only-for-test-' + slot }));
const ok = () => Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{}' } }] });
const request = { name: 'test', data: {}, schema: {}, effort: 'none' };
const tick = () => new Promise(resolve => setImmediate(resolve));

test('numbered files work with one or eight keys, deduplicate and respect the first-key override', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'hky-test-keys-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = pathToFileURL(dir + '/');
  await assert.rejects(loadKeys(root, ''), /配置英伟达/);
  await writeFile(join(dir, 'Check-Agent-API-key-Nvidia.txt'), slots[0].key);
  assert.deepEqual(await loadKeys(root, ''), slots.slice(0, 1));
  await Promise.all(slots.slice(1).map(s => writeFile(join(dir, 'Check-Agent-API-key-Nvidia' + s.slot + '.txt'), s.key)));
  assert.deepEqual(await loadKeys(root, ''), slots);
  assert.deepEqual((await loadKeys(root, slots[1].key)).map(s => s.slot), [1, 3, 4, 5, 6, 7, 8]);
});

test('global pool dispatches eight distinct slots once each, reuses only freed slots and cancels queued work', async () => {
  const sent = [], releases = [];
  const client = createKeyPool(async (_, init) => {
    sent.push(init.headers.Authorization);
    await new Promise(resolve => releases.push(resolve));
    return ok();
  });
  const cancel = new AbortController();
  const running = slots.map(() => client(slots)(request));
  const cancelled = client(slots, cancel.signal)(request);
  const queuedRequest = client(slots)(request);
  await tick();
  assert.deepEqual(sent, slots.map(s => 'Bearer ' + s.key));
  cancel.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  releases[2]();
  await tick();
  assert.equal(sent.length, slots.length + 1);
  assert.equal(sent.at(-1), sent[2]);
  releases.forEach(release => release());
  await Promise.all([...running, queuedRequest]);
});

test('429 cooldown is shared, honors Retry-After, retries once and keeps key material out of logs', async () => {
  const times = [], logs = [];
  const client = createKeyPool(async (_, init) => {
    times.push(Date.now());
    const name = JSON.parse(init.body).response_format.json_schema.name;
    return name === 'limited' ? new Response('', { status: 429, headers: { 'Retry-After': '1' } }) : ok();
  })(slots);
  const limited = assert.rejects(client({ ...request, name:'limited', onDispatch: msg => logs.push(msg) }), { upstreamStatus: 429 });
  await tick();
  const healthy = client(request);
  await Promise.all([limited, healthy]);
  assert.equal(times.length, 3);
  assert.ok(times[1] - times[0] >= 990);
  assert.ok(logs.some(s => s.includes('等待 1 秒')));
  assert.ok(logs.every(msg => slots.every(s => !msg.includes(s.key))));
});

test('rank deadline cuts off the provider after dispatch and frees the slot for queued work', async () => {
  let calls = 0;
  const client = createKeyPool(async (_, init) => {
    if (++calls === 1) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 500);
        init.signal.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal.reason); }, { once: true });
      });
    }
    return ok();
  })(slots.slice(0, 1));
  const slow = assert.rejects(client({ ...request, timeoutMs: 20 }), { name: 'TimeoutError' });
  const queued = client({ ...request, timeoutMs: 5 });
  await Promise.all([slow, queued]);
  assert.equal(calls, 2);
});

test('replays the same job on the next free slot and skips rejected credentials on later jobs', async () => {
  const sent = [], logs = [];
  const pool = createKeyPool(async (_, init) => {
    sent.push([init.headers.Authorization, init.body]);
    return init.headers.Authorization.endsWith('-1') ? new Response('', { status: 401 }) : ok();
  });
  const both = slots.slice(0, 2);
  const job = { ...request, data: { claim: '同一任务' }, onDispatch: msg => logs.push(msg) };
  await pool(both)(job);
  await pool(both)(job);
  assert.deepEqual(sent.map(([auth]) => auth), [both[0], both[1], both[1]].map(s => 'Bearer ' + s.key));
  assert.equal(sent[0][1], sent[1][1]);
  assert.ok(logs.some(line => line.includes('转交')));
  assert.ok(logs.every(line => both.every(s => !line.includes(s.key))));
  await assert.rejects(pool(both.slice(0, 1))(job), { upstreamStatus: 401 });
  assert.equal(sent.length, 3);
});

test('transient failures get one alternate dispatch, invalid input and cancellation get none', async () => {
  for (const [status, expected] of [[503, 2], [400, 1], [403, slots.length]]) {
    let calls = 0;
    const pool = createKeyPool(async () => { calls++; return new Response('', { status }); });
    await assert.rejects(pool(slots)(request), { upstreamStatus: status });
    assert.equal(calls, expected);
  }
  const controller = new AbortController();
  let dispatched = 0;
  const pool = createKeyPool(async () => { dispatched++; controller.abort(); throw new TypeError(); });
  await assert.rejects(pool(slots, controller.signal)(request), { name: 'AbortError' });
  assert.equal(dispatched, 1);
});

test('handoff waits for the first healthy busy slot to become available', async () => {
  let fail, release;
  const calls = [];
  const pool = createKeyPool(async (_, init) => {
    const name = JSON.parse(init.body).response_format.json_schema.name;
    calls.push([name, init.headers.Authorization]);
    if (calls.length === 1) return new Promise(resolve => { fail = () => resolve(new Response('', { status: 401 })); });
    if (name === 'occupied') await new Promise(resolve => { release = resolve; });
    return ok();
  })(slots.slice(0, 2));
  const job = pool(request), occupied = pool({ ...request, name: 'occupied' });
  await tick(); fail(); await tick();
  assert.equal(calls.length, 2);
  release();
  await Promise.all([job, occupied]);
  assert.deepEqual(calls[2], [request.name, calls[1][1]]);
});

test('explicit per-key throttling transfers immediately and respects that slot’s retry delay', async () => {
  const calls = [];
  const client = createKeyPool(async (_, init) => {
    calls.push(init.headers.Authorization);
    return calls.length === 1 ? Response.json({ error: { scope: 'api_key' } },
      { status: 429, headers: { 'Retry-After': '120' } }) : ok();
  })(slots.slice(0, 2), AbortSignal.timeout(2000));
  await client(request);
  await client(request);
  assert.deepEqual(calls, [slots[0], slots[1], slots[1]].map(s => 'Bearer ' + s.key));
});
