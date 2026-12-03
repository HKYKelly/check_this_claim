import test from 'node:test';
import assert from 'node:assert/strict';
import { nvidiaCompletion } from '../backend/nvidia.mjs';
import { createSearchSession, searchWeb, gather } from '../backend/search.mjs';

test('NVIDIA receives chat messages and a schema; only final answer content is returned', async () => {
  const signal = new AbortController().signal;
  const complete = nvidiaCompletion('test-only', signal, async (url, init) => {
    assert.equal(url, 'https://integrate.api.nvidia.com/v1/chat/completions');
    assert.equal(init.headers.Authorization, 'Bearer test-only');
    assert.equal(init.signal, signal);
    const body = JSON.parse(init.body);
    assert.equal(body.reasoning_effort, 'low');
    assert.equal(body.response_format.json_schema.name, 'plan_search');
    assert.deepEqual(body.messages.map(m => m.role), ['system','user']);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"queries":["任务"]}', reasoning_content: 'unused' } }] });
  });
  assert.deepEqual(await complete({ name: 'plan_search', instructions: '指示', data: {}, schema: {}, effort: 'low' }), { queries: ['任务'] });
});

test('rejected credentials have a clear error and never trigger another provider', async () => {
  let calls = 0;
  const complete = nvidiaCompletion('test-only', undefined, async () => { calls++; return new Response('', { status: 401 }); });
  await assert.rejects(complete({}), /英伟达推理密钥未通过认证/);
  assert.equal(calls, 1);
});

const settings = { perQuestion: 3, chars: 100 };
const block = (title, url) => 'Title: ' + title + '\nURL: ' + url + '\nPublished: N/A\nHighlights:\n' + '引用资料'.repeat(60);

test('per-question search preserves raw provenance and bounded excerpts for exact deduplication', async () => {
  const batches = await searchWeb(['甲','乙'], settings, undefined, async (url, init) => {
    assert.equal(url, 'https://mcp.exa.ai/mcp');
    assert.equal(init.headers.Authorization, undefined);
    const { query } = JSON.parse(init.body).params.arguments;
    const blocks = query === '甲' ? [block('一','https://one.example/doc#a'), block('三','https://three.example/doc')] :
      [block('二','https://two.example/doc'), block('一','https://one.example/doc#b')];
    const text = JSON.stringify({ id: 1, result: { content: [{ type: 'text', text: blocks.join('\n\n---\n\n') }] } });
    return query === '甲' ? new Response('event: message\ndata: ' + text + '\n\n', { headers: { 'content-type': 'text/event-stream' } })
      : new Response(text, { headers: { 'content-type': 'application/json' } });
  });
  const hits = gather(batches, settings.chars);
  assert.deepEqual(hits.map(s => [s.id, s.url]), [['S1','https://one.example/doc'],['S2','https://three.example/doc'],['S3','https://two.example/doc']]);
  assert.deepEqual(hits.map(s => s.appearances), [2,1,1]);
  assert.ok(hits.every(s => s.notes[0].length === 100));
});

test('retrieval errors are distinguishable from a successful query with no sources', async () => {
  await assert.rejects(searchWeb(['甲'], settings, undefined, async () => new Response('', { status: 429 })), /联网检索服务/);
  const empty = await searchWeb(['甲'], settings, undefined, async () => Response.json({ id: 1, result: { content: [] } }));
  assert.deepEqual(empty, [{ query:'甲',failed:false,hits:[] }]);
});

test('exact mirrors merge transitively; separate similar accounts survive; partial failures remain visible', async () => {
  const data = (url, fingerprint) => ({ title:'档案', url, fingerprint, notes:['相近内容'] });
  const sources = gather([
    {query:'一',hits:[data('https://a.example','1'),data('https://b.example','2'),data('https://c.example','3')]},
    {query:'二',hits:[data('https://a.example','2')]},
  ], 500);
  assert.equal(sources.length, 2);
  assert.deepEqual(sources[0].urls, ['https://a.example','https://b.example']);
  assert.equal(sources[0].appearances, 2);
  const batches = await searchWeb(['成功','失败'], settings, undefined, async (url, init) =>
    JSON.parse(init.body).params.arguments.query === '失败' ? new Response('', {status:429}) :
      Response.json({ id:1, result:{content:[{type:'text',text:block('档案','https://a.example')}]}}));
  assert.deepEqual(batches.map(s => [s.failed,s.hits.length]), [[false,1],[true,0]]);
});

test('independent questions start in parallel and preserve ordering and failures', async () => {
  const calls = [], logs = [], release = [];
  const session = createSearchSession(undefined, async (_, init) => {
    const query = JSON.parse(init.body).params.arguments.query;
    calls.push(query);
    await new Promise(resolve => release.push(resolve));
    return query === '乙' ? new Response('', {status:429}) : Response.json({
      id:1, result:{content:[{type:'text',text:block('档案','https://a.example')}]},
    });
  }, (stage, data) => logs.push(data));
  const pending = session.search(['甲','乙','丙'], settings);
  assert.deepEqual(calls, ['甲','乙','丙']);
  release.forEach(resolve => resolve());
  assert.deepEqual((await pending).map(s => s.failed), [false,true,false]);
  assert.ok(logs.some(d => d.severity === 'error' && d.message.includes('429') && d.elapsedMs >= 0));
});
