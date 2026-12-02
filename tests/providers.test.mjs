import test from 'node:test';
import assert from 'node:assert/strict';
import { nvidiaCompletion } from '../backend/nvidia.mjs';
import { searchWeb, fetchSourceContents, canonicalizeUrl, isPrivateIp, extractHtmlArticle } from '../backend/search.mjs';

test('NVIDIA receives chat messages, low temperature and schema; only final answer content is returned', async () => {
  const signal = new AbortController().signal;
  const complete = nvidiaCompletion('test-only', signal, async (url, init) => {
    assert.equal(url, 'https://integrate.api.nvidia.com/v1/chat/completions');
    assert.equal(init.headers.Authorization, 'Bearer test-only');
    assert.equal(init.signal, signal);
    const body = JSON.parse(init.body);
    assert.equal(body.reasoning_effort, 'low');
    assert.equal(body.temperature, 0.1);
    assert.equal(body.response_format.json_schema.name, 'plan_search');
    assert.deepEqual(body.messages.map(m => m.role), ['system', 'user']);
    return Response.json({ choices: [{ finish_reason: 'stop', message: { content: '{"queries":["任务"]}', reasoning_content: 'unused' } }] });
  });
  assert.deepEqual(await complete({ name: 'plan_search', instructions: '指示', data: {}, schema: {}, effort: 'low' }), { queries: ['任务'] });
});

test('rejected credentials and malformed JSON have clear errors and never trigger another provider', async () => {
  let calls = 0;
  const complete = nvidiaCompletion('test-only', undefined, async () => { calls++; return new Response('', { status: 401 }); });
  await assert.rejects(complete({}), /英伟达推理密钥未通过认证/);
  assert.equal(calls, 1);

  const badJson = nvidiaCompletion('test-only', undefined, async () =>
    Response.json({ choices: [{ finish_reason: 'stop', message: { content: 'not-json' } }] }));
  await assert.rejects(badJson({ effort: 'low' }), /结构化结果/);
});

const settings = { sources: 3, candidatePool: 6, maxPerDomain: 2, chars: 100 };
const block = (title, url, date = '2025-05-01', author = 'Alice') =>
  `Title: ${title}\nURL: ${url}\nPublished Date: ${date}\nAuthor: ${author}\nHighlights:\n` + '引用资料'.repeat(60);

test('search canonicalizes URLs, blocks self-citation, limits domain flooding, and preserves dates', async () => {
  const res = await searchWeb(['甲', '乙'], {
    ...settings,
    excludeUrl: 'https://www.origin.example/rumor?utm_source=x#top',
  }, undefined, async (url, init) => {
    assert.equal(url, 'https://mcp.exa.ai/mcp');
    const { query } = JSON.parse(init.body).params.arguments;
    const blocks = query === '甲'
      ? [
          block('原网页', 'https://m.origin.example/rumor?fbclid=123'),
          block('一', 'https://www.one.example/doc/?utm_campaign=test#a', '2025-01-10', 'Editor'),
          block('三', 'https://three.example/doc', 'N/A', ''),
        ]
      : [
          block('一重复', 'https://one.example/doc', 'N/A', ''),
          block('二', 'https://two.example/a'),
          block('二同域2', 'https://two.example/b'),
          block('二同域3', 'https://two.example/c'),
        ];
    const text = JSON.stringify({ id: 1, result: { content: [{ type: 'text', text: blocks.join('\n\n---\n\n') }] } });
    return query === '甲'
      ? new Response('event: message\ndata: ' + text + '\n\n', { headers: { 'content-type': 'text/event-stream' } })
      : new Response(text, { headers: { 'content-type': 'application/json' } });
  });

  assert.equal(res.excludedOriginUrls.length, 1);
  assert.ok(!res.sources.some(s => s.domain === 'origin.example'));
  assert.deepEqual(res.sources.map(s => [s.id, s.domain]), [
    ['S1', 'one.example'],
    ['S2', 'two.example'],
    ['S3', 'three.example'],
    ['S4', 'two.example'],
  ]);
  // two.example capped at maxPerDomain=2 (two.example/c dropped)
  assert.equal(res.sources.filter(s => s.domain === 'two.example').length, 2);
  assert.equal(res.sources[0].publishedDate, '2025-01-10');
  assert.equal(res.sources[0].author, 'Editor');
  assert.equal(res.sources[2].publishedDate, null);
  assert.ok(res.sources.every(s => s.rawExcerpt.length === 100));
});

test('partial search errors are reported in failedQueries while total failure throws', async () => {
  await assert.rejects(searchWeb(['甲'], settings, undefined, async () => new Response('', { status: 429 })), /联网检索服务/);

  const partial = await searchWeb(['甲', '乙'], settings, undefined, async (_url, init) => {
    const { query } = JSON.parse(init.body).params.arguments;
    if (query === '乙') return new Response('', { status: 429 });
    const text = JSON.stringify({ id: 1, result: { content: [{ type: 'text', text: block('一', 'https://one.example/doc') }] } });
    return Response.json(JSON.parse(text));
  });
  assert.equal(partial.succeededQueries, 1);
  assert.equal(partial.totalQueries, 2);
  assert.equal(partial.failedQueries.length, 1);
  assert.equal(partial.failedQueries[0].query, '乙');
});

test('canonicalizeUrl and SSRF guards block private IPs, localhost, and internal hosts', async () => {
  assert.equal(canonicalizeUrl('https://m.example.com/a/?utm_source=foo&b=2&a=1#frag').canonical, 'example.com/a?a=1&b=2');
  assert.equal(isPrivateIp('127.0.0.1'), true);
  assert.equal(isPrivateIp('10.0.0.5'), true);
  assert.equal(isPrivateIp('169.254.169.254'), true);
  assert.equal(isPrivateIp('172.16.0.1'), true);
  assert.equal(isPrivateIp('192.168.1.1'), true);
  assert.equal(isPrivateIp('::1'), true);
  assert.equal(isPrivateIp('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateIp('::ffff:7f00:1'), true);
  assert.equal(isPrivateIp('93.184.216.34'), false);

  const fetched = await fetchSourceContents([
    'http://127.0.0.1:8080/secret',
    'http://[::ffff:127.0.0.1]/secret',
    'https://public.example.com/article',
  ], { fullTextChars: 500 }, undefined, async url => {
    assert.equal(url, 'https://public.example.com/article');
    return new Response('<html><head><meta property="article:published_time" content="2025-02-01"></head><body><article><p>' + 'Verified body text '.repeat(15) + '</p></article></body></html>', {
      headers: { 'content-type': 'text/html; charset=utf-8' },
    });
  }, {
    resolveHost: async host => host === 'public.example.com' ? [{ address: '93.184.216.34' }] : [{ address: '127.0.0.1' }],
  });

  assert.equal(fetched.size, 1);
  assert.equal(fetched.get('https://public.example.com/article').publishedDate, '2025-02-01');
  assert.ok(fetched.get('https://public.example.com/article').text.includes('Verified body text'));

  const longHtml = '<article>' + 'Head '.repeat(80) + 'TailCaveat '.repeat(40) + '</article>';
  const extracted = extractHtmlArticle(longHtml, 200);
  assert.ok(extracted.text.includes('Head'));
  assert.ok(extracted.text.includes('TailCaveat'));

  // Small maxChars must not invert slice
  const tiny = extractHtmlArticle(longHtml, 40);
  assert.ok(tiny.text.length <= 40);

  // Malformed Exa payload throws RequestError cleanly, and SearXNG preserves subpaths
  await assert.rejects(
    searchWeb(['甲'], settings, undefined, async () => new Response('<html>502</html>', { headers: { 'content-type': 'text/html' } })),
    /返回格式异常/
  );

  let searxUrlSeen = '';
  const searxRes = await searchWeb(['test'], settings, undefined, async url => {
    if (url.includes('mcp.exa.ai')) return new Response('', { status: 429 });
    searxUrlSeen = url;
    return Response.json({ results: [{ url: 'https://gov.example/doc', title: 'Doc', content: 'Official report content.' }] });
  }, { env: { SEARXNG_URL: 'http://127.0.0.1:8080/searxng' } });
  assert.ok(searxUrlSeen.startsWith('http://127.0.0.1:8080/searxng/search?'));
  assert.equal(searxRes.sources.length, 1);
});
