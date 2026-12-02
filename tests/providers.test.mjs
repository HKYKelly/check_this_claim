import test from 'node:test';
import assert from 'node:assert/strict';
import { nvidiaCompletion } from '../backend/nvidia.mjs';
import { searchWeb } from '../backend/search.mjs';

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

const settings = { sources: 3, chars: 100 };
const block = (title, url) => 'Title: ' + title + '\nURL: ' + url + '\nPublished: N/A\nHighlights:\n' + '引用资料'.repeat(60);

test('search uses public MCP results, interleaves perspectives, deduplicates and limits evidence', async () => {
  const hits = await searchWeb(['甲','乙'], settings, undefined, async (url, init) => {
    assert.equal(url, 'https://mcp.exa.ai/mcp');
    assert.equal(init.headers.Authorization, undefined);
    const { query } = JSON.parse(init.body).params.arguments;
    const blocks = query === '甲' ? [block('一','https://one.example/doc#a'), block('三','https://three.example/doc')] :
      [block('二','https://two.example/doc'), block('一','https://one.example/doc#b')];
    const text = JSON.stringify({ id: 1, result: { content: [{ type: 'text', text: blocks.join('\n\n---\n\n') }] } });
    return query === '甲' ? new Response('event: message\ndata: ' + text + '\n\n', { headers: { 'content-type': 'text/event-stream' } })
      : new Response(text, { headers: { 'content-type': 'application/json' } });
  });
  assert.deepEqual(hits.map(s => [s.id, s.url]), [['S1','https://one.example/doc'],['S2','https://two.example/doc'],['S3','https://three.example/doc']]);
  assert.ok(hits.every(s => s.notes[0].length === 100));
});

test('retrieval errors are distinguishable from a successful query with no sources', async () => {
  await assert.rejects(searchWeb(['甲'], settings, undefined, async () => new Response('', { status: 429 })), /联网检索服务/);
  const empty = await searchWeb(['甲'], settings, undefined, async () => Response.json({ id: 1, result: { content: [] } }));
  assert.deepEqual(empty, []);
});
