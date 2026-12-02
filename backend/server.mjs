import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { checkClaim, levels, PipelineError } from './pipeline.mjs';
import { loadKey, model, nvidiaCompletion, RequestError } from './nvidia.mjs';
import { searchWeb, fetchSourceContents } from './search.mjs';
import { createMonitor } from './monitor.mjs';

const port = 8765;

function parseContext(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  let pageUrl = null;
  if (typeof raw.pageUrl === 'string' && raw.pageUrl.trim() && raw.pageUrl.length <= 2048) {
    try {
      const parsed = new URL(raw.pageUrl.trim());
      if (['http:', 'https:'].includes(parsed.protocol) && !parsed.username && !parsed.password) {
        parsed.hash = '';
        pageUrl = parsed.href;
      }
    } catch { /* ignore invalid pageUrl */ }
  }
  const pageTitle = typeof raw.pageTitle === 'string' && raw.pageTitle.trim()
    ? raw.pageTitle.trim().slice(0, 300) : null;
  const surroundingText = typeof raw.surroundingText === 'string' && raw.surroundingText.trim()
    ? raw.surroundingText.trim().slice(0, 1500) : null;
  if (!pageUrl && !pageTitle && !surroundingText) return null;
  return { pageUrl, pageTitle, surroundingText };
}

async function readClaim(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 65536) throw new RequestError(413, '提交内容过长。');
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw new RequestError(400, '请求格式有误，请重新提交所选内容。'); }
  const claim = typeof data?.claim === 'string' ? data.claim.trim() : '';
  if (!claim || claim.length > 4000) throw new RequestError(400, '请选择一条不超过四千字的说法。');
  const level = data.level === undefined ? 'mild' : data.level;
  if (typeof level !== 'string' || !Object.hasOwn(levels, level)) throw new RequestError(400, '请选择有效的核查强度。');
  const context = parseContext(data.context);
  return { claim, level, context };
}

export function createServer(analyze) {
  const monitor = createMonitor();
  return http.createServer(async (req, res) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 600000);
    let trace;
    res.on('close', () => {
      controller.abort();
      if (!res.writableFinished) trace?.finish('cancelled', { message: '请求方已断开连接。' });
    });
    function send(status, data) {
      if (res.destroyed) return;
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(data));
    }
    function event(type, fields) {
      if (!res.destroyed) res.write(JSON.stringify({ type, ...fields }) + '\n');
    }
    try {
      const origin = req.headers.origin;
      if (req.headers.host !== '127.0.0.1:' + port) throw new RequestError(403, '仅允许本机访问。');
      if (await monitor.serve(req, res)) return;
      if (origin && !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) {
        throw new RequestError(403, '仅接受来自本地扩展的请求。');
      }
      if (req.url !== '/api/check') throw new RequestError(404, '请求地址无效。');
      if (req.method !== 'POST') throw new RequestError(405, '请求方式有误。');
      if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') {
        throw new RequestError(415, '请使用正确的数据格式提交所选内容。');
      }
      const { claim, level, context } = await readClaim(req);
      if (res.destroyed) return;
      trace = monitor.begin(claim, level, model, context);
      const stream = req.headers.accept === 'application/x-ndjson';
      if (stream) {
        res.writeHead(200, { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store' });
        res.flushHeaders();
      }
      const onProgress = stream ? progress => event('progress', progress) : undefined;
      const result = await analyze(claim, controller.signal, { level, context, onProgress, onTrace: trace.record });
      res.once('finish', () => trace.finish('completed', result));
      if (stream) {
        event('result', { result });
        res.end();
      } else send(200, result);
    } catch (error) {
      const failure = controller.signal.aborted
        ? new RequestError(504, '核查超时，请稍后重试或降低核查强度。')
        : error instanceof RequestError
          ? error
          : error instanceof PipelineError
            ? new RequestError(502, '核查流程输出校验失败：' + error.message)
            : new RequestError(502, '核查未能完成，请检查后台网络连接或服务状态后重试。');
      trace?.finish('failed', { message: failure.message });
      if (res.headersSent) {
        event('error', { error: failure.message });
        res.end();
      } else send(failure.status, { error: failure.message });
    } finally {
      clearTimeout(timer);
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const server = createServer(async (claim, signal, options) => checkClaim(claim, {
      complete: nvidiaCompletion(await loadKey(), signal),
      search: (queries, settings) => searchWeb(queries, settings, signal),
      fetchContent: (urls, settings) => fetchSourceContents(urls, settings, signal),
    }, options));
    server.on('error', error => { console.error('后台启动失败', error.code); process.exitCode = 1; });
    server.listen(port, '127.0.0.1', () => console.log('事实核查后台已启动，端口为 ' + port));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
