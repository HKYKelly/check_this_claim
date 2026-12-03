import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { checkClaim, levels } from './pipeline.mjs';
import { diagnosticError, loadKeys, model, RequestError } from './nvidia.mjs';
import { createKeyPool } from './key-pool.mjs';
import { createSearchSession } from './search.mjs';
import { createMonitor } from './monitor.mjs';

const port = 8765;
async function readClaim(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 32768) throw new RequestError(413, '所选文字过长。');
    chunks.push(chunk);
  }
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw new RequestError(400, '请求格式有误，请重新提交所选内容。'); }
  const claim = typeof data?.claim === 'string' ? data.claim.trim() : '';
  if (!claim || claim.length > 4000) throw new RequestError(400, '请选择一条不超过四千字的说法。');
  const level = data.level === undefined ? 'mild' : data.level;
  if (typeof level !== 'string' || !Object.hasOwn(levels, level)) throw new RequestError(400, '请选择有效的核查强度。');
  let context;
  if (data.context != null) {
    if (typeof data.context !== 'object' || Array.isArray(data.context)) throw new RequestError(400, '选区上下文格式有误。');
    const fields = {};
    for (const [field, limit] of [['title', 160], ['before', 600], ['after', 600]]) {
      const value = data.context[field];
      if (value == null) continue;
      if (typeof value !== 'string' || value.length > limit) throw new RequestError(400, '选区上下文字段无效或过长。');
      if (value.trim()) fields[field] = value.trim();
    }
    if (Object.keys(fields).length) context = fields;
  }
  return { claim, level, context };
}

export function createServer(analyze) {
  const monitor = createMonitor();
  return http.createServer(async (req, res) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 600000);
    let trace, heartbeat;
    let currentStage = '接收请求';
    let stageId = 'input', lastActivity = Date.now(), lastReminder = 0;
    const stageNames = { rephrase:'补全说法', search:'并行检索', gather:'合并重复项', validate:'验证相关性', filter:'选取证据', judge:'证据判定' };
    res.on('close', () => {
      controller.abort();
      if (!res.writableFinished) trace?.finish('cancelled', { message: currentStage + '期间客户端断开连接，本次核查已取消。' });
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
      const onTrace = (stage, kind, data) => {
        stageId = stage;
        currentStage = stageNames[stage] || stage;
        lastActivity = Date.now();
        trace.record(stage, kind, data);
      };
      const onDiagnostic = (stage, data) => {
        if (controller.signal.aborted) return;
        lastActivity = Date.now();
        trace.record(stage, 'log', data);
        if (stream) event('detail', { stage, ...data });
      };
      heartbeat = setInterval(() => {
        if (controller.signal.aborted) return;
        if (stream) event('heartbeat', {});
        const now = Date.now();
        if (now - Math.max(lastActivity, lastReminder) < 24000) return;
        lastReminder = now;
        const data = { message: currentStage + '仍在运行，距上次进展 ' + Math.floor((now - lastActivity) / 1000) + ' 秒。' };
        trace.record(stageId, 'log', data);
        if (stream) event('detail', { stage: stageId, ...data });
      }, 12000);
      const result = await analyze(claim, controller.signal, { level, context, signal: controller.signal, onProgress, onTrace, onDiagnostic });
      res.once('finish', () => trace.finish('completed', result));
      if (stream) {
        event('result', { result });
        res.end();
      } else send(200, result);
    } catch (error) {
      const failure = controller.signal.aborted ? new RequestError(504, '核查超时，请稍后重试或降低核查强度。')
        : error instanceof RequestError ? error : new RequestError(502, '核查未能完成，请检查后台网络连接后重试。');
      trace?.finish('failed', { message: currentStage + '：' + (controller.signal.aborted ? failure.message : diagnosticError(error)) });
      if (res.headersSent) {
        event('error', { error: failure.message });
        res.end();
      } else send(failure.status, { error: failure.message });
    } finally {
      clearTimeout(timer);
      clearInterval(heartbeat);
      controller.abort();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const completion = createKeyPool();
    const server = createServer(async (claim, signal, options) => checkClaim(claim, {
      complete: completion(await loadKeys(), signal),
      ...createSearchSession(signal, fetch, options.onDiagnostic),
    }, options));
    server.on('error', error => { console.error('后台启动失败', error.code); process.exitCode = 1; });
    server.listen(port, '127.0.0.1', () => console.log('事实核查后台已启动，端口为 ' + port));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
