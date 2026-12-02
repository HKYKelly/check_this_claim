import { lookup as dnsLookup } from 'node:dns/promises';
import net from 'node:net';
import { RequestError } from './nvidia.mjs';

const TRACKING_PARAMS = new Set([
  'fbclid', 'gclid', 'dclid', 'msclkid', 'yclid', 'igshid', 'mc_cid', 'mc_eid',
  'spm', 'ref', 'ref_src', 'ref_url', 'source', 'ved', 'ei', 'si', '_hsenc', '_hsmi',
  'from', 'isappinstalled', 'share_token', 'share_source', 'feature',
]);

const MOBILE_PREFIX = /^(?:www\.|m\.|mobile\.|amp\.)/i;

export function normalizeDomain(hostname) {
  return String(hostname || '').trim().toLowerCase().replace(/\.$/, '').replace(MOBILE_PREFIX, '');
}

export function canonicalizeUrl(rawUrl) {
  let parsed;
  try { parsed = new URL(rawUrl); } catch { return null; }
  if (!['http:', 'https:'].includes(parsed.protocol)) return null;
  if (parsed.username || parsed.password) return null;
  parsed.hash = '';
  const cleanUrl = parsed.href;
  const host = normalizeDomain(parsed.hostname);
  const port = parsed.port && !((parsed.protocol === 'http:' && parsed.port === '80') || (parsed.protocol === 'https:' && parsed.port === '443'))
    ? ':' + parsed.port : '';
  const path = parsed.pathname.length > 1 ? parsed.pathname.replace(/\/+$/, '') : '/';
  const kept = [];
  for (const [k, v] of parsed.searchParams.entries()) {
    const lower = k.toLowerCase();
    if (lower.startsWith('utm_') || TRACKING_PARAMS.has(lower)) continue;
    kept.push([k, v]);
  }
  kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
  const query = kept.length ? '?' + new URLSearchParams(kept).toString() : '';
  return {
    url: cleanUrl,
    canonical: host + port + path + query,
    domain: host,
  };
}

export function isSamePage(a, b) {
  const ca = canonicalizeUrl(a);
  const cb = canonicalizeUrl(b);
  return Boolean(ca && cb && ca.canonical === cb.canonical);
}

function cleanMetaValue(value) {
  const text = String(value || '').trim();
  if (!text || /^(?:n\/a|na|none|null|unknown|—|-)$/i.test(text)) return null;
  return text.slice(0, 120);
}

function rpcResult(body, contentType) {
  if (!contentType.includes('text/event-stream')) {
    try { return JSON.parse(body); }
    catch { throw new RequestError(502, '检索服务返回格式异常，请稍后重试。'); }
  }
  for (const event of body.split(/\r?\n\r?\n/)) {
    const data = event.split(/\r?\n/).filter(s => s.startsWith('data:')).map(s => s.slice(5).trimStart()).join('\n');
    if (data) {
      let msg;
      try { msg = JSON.parse(data); } catch { continue; }
      if (msg?.id === 1) return msg;
    }
  }
  throw new RequestError(502, '检索服务未返回完整结果。');
}

export function parseExaText(text, maxChars) {
  const hits = [];
  const blocks = String(text || '').split(/\r?\n---\r?\n(?=\s*Title:)|\r?\n\r?\n(?=\s*Title:)/);
  for (const block of blocks) {
    const bodyMatch = /^[ \t]*(?:Highlights|Text|Content|Summary):[ \t]*([\s\S]+)/im.exec(block);
    const rawExcerpt = bodyMatch?.[1]?.trim();
    if (!rawExcerpt) continue;
    const headerPart = block.slice(0, bodyMatch.index);
    const titleMatch = /^[ \t]*Title:[ \t]*([^\r\n]+)/im.exec(headerPart);
    const urlMatch = /^[ \t]*URL:[ \t]*(https?:\/\/[^\s]+)/im.exec(headerPart);
    if (!titleMatch || !urlMatch) continue;
    const norm = canonicalizeUrl(urlMatch[1]);
    if (!norm) continue;
    const publishedMatch = /^[ \t]*(?:Published(?:\s+Date)?|Date):[ \t]*([^\r\n]+)/im.exec(headerPart);
    const authorMatch = /^[ \t]*Authors?:[ \t]*([^\r\n]+)/im.exec(headerPart);
    const sliced = rawExcerpt.slice(0, maxChars);
    hits.push({
      url: norm.url,
      canonicalUrl: norm.canonical,
      domain: norm.domain,
      title: titleMatch[1].trim(),
      publishedDate: cleanMetaValue(publishedMatch?.[1]),
      author: cleanMetaValue(authorMatch?.[1]),
      rawExcerpt: sliced,
      notes: [sliced],
      provider: 'exa',
    });
  }
  return hits;
}

async function lookupExa(query, settings, signal, fetcher) {
  const perQuery = Math.max(settings.perQueryResults || settings.sources || 6, 4);
  const res = await fetcher('https://mcp.exa.ai/mcp', {
    method: 'POST', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
        name: 'web_search_exa', arguments: {
          query,
          numResults: perQuery,
          objective: 'Find primary records, official data, peer-reviewed studies, fact-checks, and independent reporting with publication dates, caveats, and evidence for or against the claim.',
        },
      },
    }),
  });
  if (!res.ok) throw new RequestError(res.status === 429 ? 429 : 502, '联网检索服务暂时不可用，请稍后重试。');
  const reply = rpcResult(await res.text(), res.headers.get('content-type') || '');
  if (reply.error || reply.result?.isError || !Array.isArray(reply.result?.content)) {
    throw new RequestError(502, '检索服务未能完成查询。');
  }
  const hits = [];
  for (const part of reply.result.content) {
    if (part.type !== 'text') continue;
    hits.push(...parseExaText(part.text, settings.chars));
  }
  return hits;
}

async function lookupTavily(query, settings, signal, fetcher, apiKey) {
  const perQuery = Math.max(settings.perQueryResults || settings.sources || 6, 4);
  const res = await fetcher('https://api.tavily.com/search', {
    method: 'POST', redirect: 'error', signal,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      api_key: apiKey,
      query,
      max_results: perQuery,
      search_depth: settings.effort === 'high' ? 'advanced' : 'basic',
      include_raw_content: false,
    }),
  });
  if (!res.ok) throw new RequestError(res.status === 429 ? 429 : 502, '补充检索服务（Tavily）暂时不可用。');
  const data = await res.json();
  const hits = [];
  for (const item of data.results || []) {
    const norm = canonicalizeUrl(item.url);
    const content = String(item.content || '').trim();
    if (!norm || !content) continue;
    const sliced = content.slice(0, settings.chars);
    hits.push({
      url: norm.url,
      canonicalUrl: norm.canonical,
      domain: norm.domain,
      title: String(item.title || norm.domain).trim(),
      publishedDate: cleanMetaValue(item.published_date),
      author: null,
      rawExcerpt: sliced,
      notes: [sliced],
      provider: 'tavily',
    });
  }
  return hits;
}

async function lookupBrave(query, settings, signal, fetcher, apiKey) {
  const perQuery = Math.min(Math.max(settings.perQueryResults || settings.sources || 6, 4), 10);
  const endpoint = new URL('https://api.search.brave.com/res/v1/web/search');
  endpoint.searchParams.set('q', query);
  endpoint.searchParams.set('count', String(perQuery));
  const res = await fetcher(endpoint.href, {
    method: 'GET', redirect: 'error', signal,
    headers: { Accept: 'application/json', 'X-Subscription-Token': apiKey },
  });
  if (!res.ok) throw new RequestError(res.status === 429 ? 429 : 502, '补充检索服务（Brave）暂时不可用。');
  const data = await res.json();
  const hits = [];
  for (const item of data.web?.results || []) {
    const norm = canonicalizeUrl(item.url);
    const snippet = [item.description, ...(item.extra_snippets || [])].filter(Boolean).join('\n').trim();
    if (!norm || !snippet) continue;
    const sliced = snippet.slice(0, settings.chars);
    hits.push({
      url: norm.url,
      canonicalUrl: norm.canonical,
      domain: norm.domain,
      title: String(item.title || norm.domain).trim(),
      publishedDate: cleanMetaValue(item.page_age || item.age),
      author: null,
      rawExcerpt: sliced,
      notes: [sliced],
      provider: 'brave',
    });
  }
  return hits;
}

async function lookupSearxng(query, settings, signal, fetcher, baseUrl) {
  const normalizedBase = baseUrl.endsWith('/') ? baseUrl : baseUrl + '/';
  const endpoint = new URL('search', normalizedBase);
  endpoint.searchParams.set('q', query);
  endpoint.searchParams.set('format', 'json');
  const res = await fetcher(endpoint.href, {
    method: 'GET', redirect: 'error', signal,
    headers: { Accept: 'application/json' },
  });
  if (!res.ok) throw new RequestError(res.status === 429 ? 429 : 502, '补充检索服务（SearXNG）暂时不可用。');
  const data = await res.json();
  const hits = [];
  const limit = Math.max(settings.perQueryResults || settings.sources || 6, 4);
  for (const item of (data.results || []).slice(0, limit)) {
    const norm = canonicalizeUrl(item.url);
    const snippet = String(item.content || '').trim();
    if (!norm || !snippet) continue;
    const sliced = snippet.slice(0, settings.chars);
    hits.push({
      url: norm.url,
      canonicalUrl: norm.canonical,
      domain: norm.domain,
      title: String(item.title || norm.domain).trim(),
      publishedDate: cleanMetaValue(item.publishedDate),
      author: null,
      rawExcerpt: sliced,
      notes: [sliced],
      provider: 'searxng',
    });
  }
  return hits;
}

function activeProviders(env = process.env) {
  const list = [{ name: 'exa', run: lookupExa }];
  const tavilyKey = env.TAVILY_API_KEY?.trim();
  if (tavilyKey) list.push({ name: 'tavily', run: (q, s, sig, f) => lookupTavily(q, s, sig, f, tavilyKey) });
  const braveKey = env.BRAVE_SEARCH_API_KEY?.trim();
  if (braveKey) list.push({ name: 'brave', run: (q, s, sig, f) => lookupBrave(q, s, sig, f, braveKey) });
  const searxUrl = env.SEARXNG_URL?.trim();
  if (searxUrl) list.push({ name: 'searxng', run: (q, s, sig, f) => lookupSearxng(q, s, sig, f, searxUrl) });
  return list;
}

export async function searchWeb(queries, settings, signal, fetcher = fetch, options = {}) {
  const providers = options.providers || activeProviders(options.env);
  const excludeCanonical = new Set();
  if (settings.excludeUrl) {
    const norm = canonicalizeUrl(settings.excludeUrl);
    if (norm) excludeCanonical.add(norm.canonical);
  }
  for (const url of settings.excludeUrls || []) {
    const norm = canonicalizeUrl(url);
    if (norm) excludeCanonical.add(norm.canonical);
  }
  const originCanonical = settings.excludeUrl ? canonicalizeUrl(settings.excludeUrl)?.canonical : null;
  const maxPool = settings.candidatePool || settings.sources || 6;
  const maxPerDomain = settings.maxPerDomain || 2;
  const idOffset = settings.idOffset || 0;

  const jobs = [];
  for (const query of queries) {
    for (const provider of providers) {
      jobs.push({ query, provider: provider.name, promise: provider.run(query, settings, signal, fetcher) });
    }
  }
  const settled = await Promise.allSettled(jobs.map(j => j.promise));
  signal?.throwIfAborted();

  const batches = [];
  const failedQueries = [];
  const succeededQuerySet = new Set();
  const providersUsed = new Set();

  settled.forEach((outcome, index) => {
    const job = jobs[index];
    if (outcome.status === 'fulfilled') {
      succeededQuerySet.add(job.query);
      providersUsed.add(job.provider);
      batches.push({ query: job.query, provider: job.provider, hits: outcome.value });
    } else {
      failedQueries.push({
        query: job.query,
        provider: job.provider,
        reason: outcome.reason?.message || '检索请求失败',
        error: outcome.reason,
      });
    }
  });

  if (!batches.length) throw failedQueries[0].error;

  const byCanonical = new Map();
  const domainCounts = new Map();
  const excludedOriginUrls = new Set();
  const maxBatchLen = Math.max(0, ...batches.map(b => b.hits.length));

  // Interleave across queries & providers to preserve contrary/multi-angle perspectives,
  // enforce canonical URL deduplication, block self-citation, and enforce domain diversity.
  for (let i = 0; i < maxBatchLen && byCanonical.size < maxPool; i++) {
    for (const batch of batches) {
      if (byCanonical.size >= maxPool) break;
      const hit = batch.hits[i];
      if (!hit) continue;
      const key = hit.canonicalUrl || canonicalizeUrl(hit.url)?.canonical;
      if (!key) continue;
      if (originCanonical && key === originCanonical) {
        excludedOriginUrls.add(hit.url);
        continue;
      }
      if (excludeCanonical.has(key)) continue;
      if (byCanonical.has(key)) {
        const existing = byCanonical.get(key);
        if (!existing.matchedQueries.includes(batch.query)) existing.matchedQueries.push(batch.query);
        if (!existing.publishedDate && hit.publishedDate) existing.publishedDate = hit.publishedDate;
        if (!existing.author && hit.author) existing.author = hit.author;
        continue;
      }
      const domCount = domainCounts.get(hit.domain) || 0;
      if (domCount >= maxPerDomain) continue;
      domainCounts.set(hit.domain, domCount + 1);
      const id = 'S' + (idOffset + byCanonical.size + 1);
      byCanonical.set(key, {
        id,
        url: hit.url,
        canonicalUrl: key,
        domain: hit.domain,
        title: hit.title,
        rawTitle: hit.title,
        publishedDate: hit.publishedDate || null,
        author: hit.author || null,
        rawExcerpt: hit.rawExcerpt,
        notes: [hit.rawExcerpt],
        provider: hit.provider,
        matchedQueries: [batch.query],
      });
    }
  }

  const sources = [...byCanonical.values()];
  if (!sources.length && failedQueries.length > 0 && !excludedOriginUrls.size) {
    throw failedQueries[0].error;
  }

  return {
    sources,
    totalQueries: queries.length,
    succeededQueries: succeededQuerySet.size,
    failedQueries: failedQueries.map(({ query, provider, reason }) => ({ query, provider, reason })),
    excludedOriginUrls: [...excludedOriginUrls],
    providersUsed: [...providersUsed],
  };
}

// --- Controlled, SSRF-safe full-text page fetching for high-value source verification ---

export function isPrivateIp(ip) {
  if (!ip) return true;
  const clean = ip.toLowerCase().trim();
  if (clean.startsWith('::ffff:')) {
    const tail = clean.slice(7);
    if (net.isIP(tail) === 4) return isPrivateIp(tail);
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
    if (hex) {
      const hi = parseInt(hex[1], 16), lo = parseInt(hex[2], 16);
      return isPrivateIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    return true;
  }
  const version = net.isIP(clean);
  if (version === 4) {
    const parts = clean.split('.').map(Number);
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (version === 6) {
    if (clean === '::' || clean === '::1') return true;
    if (clean.startsWith('fe80:') || clean.startsWith('fc') || clean.startsWith('fd') || clean.startsWith('ff')) return true;
    return false;
  }
  return true;
}

function isBlockedHostname(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true;
  const bare = h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
  if (net.isIP(bare)) return isPrivateIp(bare);
  return false;
}

async function assertPublicUrl(rawUrl, resolveHost) {
  let parsed;
  try { parsed = new URL(rawUrl); } catch { throw new Error('Invalid URL'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error('Blocked URL protocol or credentials');
  }
  if (isBlockedHostname(parsed.hostname)) throw new Error('Blocked private hostname');
  if (resolveHost) {
    const addresses = await resolveHost(parsed.hostname);
    if (!addresses?.length) throw new Error('Unresolvable hostname');
    for (const entry of addresses) {
      const addr = typeof entry === 'string' ? entry : entry.address;
      if (isPrivateIp(addr)) throw new Error('Blocked private IP');
    }
  }
  return parsed.href;
}

function decodeHtmlEntities(text) {
  return text
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => { const cp = Number(n); return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''; })
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => { const cp = parseInt(h, 16); return cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''; });
}

export function extractHtmlArticle(html, maxChars = 6000) {
  const source = String(html || '');
  let publishedDate = null;
  let author = null;

  const metaDatePatterns = [
    /<meta[^>]+(?:property|name)=["'](?:article:published_time|og:published_time|pubdate|publishdate|date|dc\.date(?:\.issued)?|citation_publication_date)["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:article:published_time|og:published_time|pubdate|publishdate|date|dc\.date(?:\.issued)?|citation_publication_date)["']/i,
    /"datePublished"\s*:\s*"([^"]+)"/i,
    /<time[^>]+datetime=["']([^"']+)["']/i,
  ];
  for (const pattern of metaDatePatterns) {
    const m = pattern.exec(source);
    if (m?.[1]) { publishedDate = cleanMetaValue(m[1]); if (publishedDate) break; }
  }

  const authorPatterns = [
    /<meta[^>]+(?:name|property)=["'](?:author|article:author|dc\.creator|citation_author)["'][^>]+content=["']([^"']+)["']/i,
    /"author"\s*:\s*\{[^}]*"name"\s*:\s*"([^"]+)"/i,
  ];
  for (const pattern of authorPatterns) {
    const m = pattern.exec(source);
    if (m?.[1]) { author = cleanMetaValue(m[1]); if (author) break; }
  }

  const mainRegion =
    /<article\b[^>]*>([\s\S]*?)<\/article>/i.exec(source)?.[1] ||
    /<main\b[^>]*>([\s\S]*?)<\/main>/i.exec(source)?.[1] ||
    /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(source)?.[1] ||
    source;

  const stripped = mainRegion
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|iframe|nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(?:\/?(?:p|div|br|li|h[1-6]|tr|section|blockquote|figcaption)\b[^>]*>)/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const cleaned = decodeHtmlEntities(stripped)
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!cleaned) return { text: '', publishedDate, author };
  if (cleaned.length <= maxChars) return { text: cleaned, publishedDate, author };

  // Preserve both opening context (70%) and closing section (30%) so updates/corrections/caveats aren't truncated away.
  const headLen = Math.floor(maxChars * 0.7);
  const tailLen = maxChars - headLen - 16;
  if (tailLen <= 20) return { text: cleaned.slice(0, maxChars), publishedDate, author };
  const text = cleaned.slice(0, headLen).trimEnd() + '\n[...文中省略...]\n' + cleaned.slice(-tailLen).trimStart();
  return { text, publishedDate, author };
}

async function readTextLimited(response, maxBytes) {
  if (!response.body) return (await response.text()).slice(0, maxBytes);
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        chunks.push(value.subarray(0, value.byteLength - (total - maxBytes)));
        break;
      }
      chunks.push(value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function fetchOnePage(rawUrl, settings, signal, fetcher, resolveHost) {
  const timeoutMs = settings.fetchTimeoutMs || 8000;
  const maxBytes = settings.maxFetchBytes || 512 * 1024;
  const maxChars = settings.fullTextChars || 6000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onParentAbort = () => controller.abort();
  signal?.addEventListener('abort', onParentAbort, { once: true });

  try {
    let currentUrl = await assertPublicUrl(rawUrl, resolveHost);
    for (let hop = 0; hop < 3; hop++) {
      const res = await fetcher(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          Accept: 'text/html, text/plain;q=0.9, application/xhtml+xml;q=0.8',
          'User-Agent': 'CheckThisClaimVerifier/1.0 (+local-fact-check)',
        },
      });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location');
        if (!loc) return null;
        currentUrl = await assertPublicUrl(new URL(loc, currentUrl).href, resolveHost);
        continue;
      }
      if (!res.ok) return null;
      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      if (!contentType.includes('text/html') && !contentType.includes('text/plain') && !contentType.includes('xhtml')) {
        return null;
      }
      const raw = await readTextLimited(res, maxBytes);
      if (contentType.includes('text/plain')) {
        const text = raw.trim();
        return text ? { text: text.slice(0, maxChars), publishedDate: null, author: null } : null;
      }
      const extracted = extractHtmlArticle(raw, maxChars);
      return extracted.text.length >= 120 ? extracted : null;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onParentAbort);
  }
}

export async function fetchSourceContents(urls, settings, signal, fetcher = fetch, options = {}) {
  const resolveHost = options.resolveHost !== undefined
    ? options.resolveHost
    : (fetcher === fetch ? host => dnsLookup(host, { all: true }) : null);
  const results = new Map();
  const outcomes = await Promise.allSettled(
    urls.map(async url => [url, await fetchOnePage(url, settings, signal, fetcher, resolveHost)])
  );
  signal?.throwIfAborted();
  for (const outcome of outcomes) {
    if (outcome.status === 'fulfilled' && outcome.value[1]) {
      results.set(outcome.value[0], outcome.value[1]);
    }
  }
  return results;
}
