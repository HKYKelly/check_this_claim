import { RequestError } from './nvidia.mjs';

function rpcResult(body, contentType) {
  if (!contentType.includes('text/event-stream')) return JSON.parse(body);
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter(s => s.startsWith('data:')).map(s => s.slice(5).trimStart()).join('\n');
    if (data) {
      const msg = JSON.parse(data);
      if (msg.id === 1) return msg;
    }
  }
  throw new RequestError(502, '检索服务未返回完整结果。');
}

async function lookup(query, settings, signal, fetcher) {
  const res = await fetcher('https://mcp.exa.ai/mcp', {
    method: 'POST', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'web_search_exa', arguments: { query, numResults: settings.sources,
        objective: 'Find primary and independent sources. Return passages with dates, scope, and evidence for or against the claim.' },
    } }),
  });
  if (!res.ok) throw new RequestError(res.status === 429 ? 429 : 502, '联网检索服务暂时不可用，请稍后重试。');
  const reply = rpcResult(await res.text(), res.headers.get('content-type') || '');
  if (reply.error || reply.result?.isError || !Array.isArray(reply.result?.content)) {
    throw new RequestError(502, '检索服务未能完成查询。');
  }
  const hits = [];
  for (const part of reply.result.content) {
    if (part.type !== 'text') continue;
    for (const block of part.text.split(/\r?\n---\r?\n(?=\s*Title:)/)) {
      const header = /^\s*Title:\s*([^\r\n]+)\r?\nURL:\s*(https?:\/\/[^\s]+)[^\n]*\n/i.exec(block);
      if (!header) continue;
      let url;
      try { url = new URL(header[2]); } catch { continue; }
      if (url.username || url.password) continue;
      url.hash = '';
      const excerpt = /^(?:Highlights|Text|Content|Summary):[ \t]*([\s\S]+)/m.exec(block.slice(header[0].length))?.[1]?.trim();
      if (excerpt) hits.push({ url: url.href, title: header[1].trim(), notes: [excerpt.slice(0, settings.chars)] });
    }
  }
  return hits;
}

export async function searchWeb(queries, settings, signal, fetcher = fetch) {
  const results = await Promise.allSettled(queries.map(query => lookup(query, settings, signal, fetcher)));
  signal?.throwIfAborted();
  const batches = results.filter(r => r.status === 'fulfilled').map(r => r.value);
  if (!batches.length) throw results[0].reason;
  const sources = new Map();
  // Interleave searches so evidence from another perspective can reach the ranker.
  for (let i = 0; i < Math.max(...batches.map(b => b.length)); i++) {
    for (const batch of batches) {
      const hit = batch[i];
      if (!hit || sources.has(hit.url)) continue;
      sources.set(hit.url, { id: 'S' + (sources.size + 1), ...hit });
      if (sources.size === settings.sources) return [...sources.values()];
    }
  }
  if (!sources.size && batches.length < results.length) throw results.find(r => r.status === 'rejected').reason;
  return [...sources.values()];
}
