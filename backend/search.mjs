import { createHash } from 'node:crypto';
import { diagnosticError, RequestError } from './nvidia.mjs';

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
      name: 'web_search_exa', arguments: { query, numResults: settings.perQuestion,
        objective: 'Find primary and independent sources. Return passages with dates, scope, and evidence for or against the claim.' },
    } }),
  });
  if (!res.ok) throw new RequestError(res.status === 429 ? 429 : 502, '联网检索服务暂时不可用，请稍后重试。', res.status);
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
      if (excerpt && hits.length < settings.perQuestion) {
        const title = header[1].trim();
        const fingerprint = createHash('sha256').update(JSON.stringify([title, excerpt])).digest('hex');
        hits.push({ url: url.href, title, fingerprint, notes: [excerpt.slice(0, settings.chars)] });
      }
    }
  }
  return hits;
}

export function createSearchSession(signal, fetcher = fetch, log = () => {}) {
  async function search(queries, settings) {
    const batches = await Promise.all(queries.map(async (query, index) => {
      const started = Date.now();
      const label = '问题 ' + (index + 1);
      log('search', { message: label + ' 已发出' });
      try {
        const hits = await lookup(query, settings, signal, fetcher);
        log('search', { message: label + ' 返回 ' + hits.length + ' 条资料', elapsedMs: Date.now() - started });
        return { query, failed: false, hits };
      } catch (error) {
        signal?.throwIfAborted();
        log('search', { message: label + ' 失败：' + diagnosticError(error), severity: 'error', elapsedMs: Date.now() - started });
        return { query, failed: true, hits: [], error };
      }
    }));
    signal?.throwIfAborted();
    const failed = batches.find(b => b.failed);
    if (failed && batches.every(b => !b.hits.length)) throw failed.error;
    return batches.map(({ error, ...batch }) => batch);
  }
  return { search };
}

export function searchWeb(queries, settings, signal, fetcher = fetch) {
  return createSearchSession(signal, fetcher).search(queries, settings);
}

// Group exact URL or exact title + full retrieved passage, including transitive matches.
export function gather(batches, chars) {
  const groups = new Set();
  const keys = new Map();
  for (const { query, hits } of batches) {
    for (const hit of hits) {
      const identifiers = ['url:' + hit.url];
      if (hit.fingerprint) identifiers.push('text:' + hit.fingerprint);
      const matches = [...new Set(identifiers.map(key => keys.get(key)).filter(Boolean))];
      const group = matches[0] || { title: hit.title, urls: new Set(), queries: new Set(), notes: new Set(), keys: new Set() };
      groups.add(group);
      for (const other of matches.slice(1)) {
        for (const name of ['urls', 'queries', 'notes', 'keys']) for (const item of other[name]) group[name].add(item);
        for (const key of other.keys) keys.set(key, group);
        groups.delete(other);
      }
      group.urls.add(hit.url);
      group.queries.add(query);
      for (const note of hit.notes) group.notes.add(note);
      for (const key of identifiers) { keys.set(key, group); group.keys.add(key); }
    }
  }
  return [...groups].map((g, i) => {
    const notes = [...g.notes];
    // Keep passages from each question within the per-source context budget.
    const share = Math.floor(chars / notes.length);
    return {
      id: 'S' + (i + 1), url: [...g.urls][0], urls: [...g.urls], title: g.title,
      notes: notes.map(note => note.slice(0, share)), queries: [...g.queries], appearances: g.queries.size,
    };
  });
}
