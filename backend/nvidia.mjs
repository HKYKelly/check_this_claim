import { readFile } from 'node:fs/promises';

export const maxKeySlots = 8;
export const model = process.env.NVIDIA_MODEL || 'nvidia/nemotron-3.5-super-vl-120b-a12b';
export class RequestError extends Error {
  constructor(status, message, upstreamStatus) { super(message); this.status = status; this.upstreamStatus = upstreamStatus; }
}

export class OutputLimitError extends RequestError {
  constructor() { super(502, '模型达到输出长度限制。'); }
}

export function diagnosticError(error) {
  if (error instanceof RequestError) return error.message + (error.upstreamStatus ? '（上游状态码 ' + error.upstreamStatus + '）' : '');
  if (error instanceof SyntaxError) return '上游返回的数据无法解析。';
  if (error?.name === 'AbortError') return '调用已取消。';
  if (error?.name === 'TimeoutError') return '调用已超时。';
  const code = error?.cause?.code;
  return typeof code === 'string' && /^[A-Z_0-9]{1,40}$/.test(code) ? '连接错误 ' + code : '上游连接或数据处理失败。';
}

export async function loadKeys(directory = new URL('../', import.meta.url), firstKey = process.env.NVIDIA_API_KEY) {
  const slots = await Promise.all(Array.from({ length: maxKeySlots }, async (_, index) => {
    const suffix = index === 0 ? '' : String(index + 1);
    let key = index === 0 ? firstKey?.trim() : '';
    if (!key) {
      try { key = (await readFile(new URL('Check-Agent-API-key-Nvidia' + suffix + '.txt', directory), 'utf8')).trim(); }
      catch (error) {
        if (error.code === 'ENOENT') return null;
        throw new RequestError(503, '无法读取英伟达密钥 ' + (index + 1) + '。');
      }
    }
    if (!key) return null;
    if (/\s/.test(key)) throw new RequestError(503, '英伟达密钥 ' + (index + 1) + ' 的文件格式有误。');
    return { slot: index + 1, key };
  }));
  const unique = new Map();
  for (const slot of slots) if (slot && !unique.has(slot.key)) unique.set(slot.key, slot);
  if (!unique.size) throw new RequestError(503, '请在本地配置英伟达推理密钥。');
  return [...unique.values()];
}

export function nvidiaCompletion(key, signal, fetcher = fetch) {
  return async ({ name, instructions, data, schema, effort }) => {
    const response = await fetcher('https://integrate.api.nvidia.com/v1/chat/completions', {
      method: 'POST', redirect: 'error', signal,
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        model, stream: false, reasoning_effort: effort, max_tokens: { none: 4096, low: 8192, high: 16384 }[effort],
        messages: [{ role: 'system', content: instructions }, { role: 'user', content: JSON.stringify(data) }],
        response_format: { type: 'json_schema', json_schema: { name, strict: true, schema } },
      }),
    });
    if (response.status !== 200) {
      const messages = {
        401: '英伟达推理密钥未通过认证，请更新本地密钥后重试。',
        403: '当前英伟达账户没有此模型的使用权限。',
        404: '找不到所配置的英伟达模型。',
        410: '所配置的英伟达模型已停止服务。',
        429: '英伟达请求受限或额度不足，请稍后重试。',
      };
      const error = new RequestError(response.status === 429 ? 429 : 502,
        messages[response.status] || '英伟达模型服务未能完成请求，请稍后重试。', response.status);
      if (response.status === 429) {
        const value = response.headers.get('retry-after')?.trim();
        const delay = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
        error.retryAfterMs = Number.isFinite(delay) ? Math.max(0, delay) : 30000;
        // Apply a per-credential cooldown only when the upstream explicitly identifies that scope.
        const detail = await response.json().catch(() => null);
        const scope = response.headers.get('x-ratelimit-scope') || detail?.error?.scope;
        error.keyLimited = ['key', 'api_key', 'api-key'].includes(String(scope).toLowerCase());
      } else await response.body?.cancel();
      throw error;
    }
    const choice = (await response.json()).choices?.[0];
    if (choice?.finish_reason !== 'stop' || typeof choice.message?.content !== 'string') {
      if (choice?.finish_reason === 'length') throw new OutputLimitError();
      const reason = choice?.finish_reason === 'content_filter' ? '服务端过滤了输出' : '';
      throw new RequestError(502, '模型未完整返回结果' + (reason ? '（' + reason + '）' : '') + '，请重试。');
    }
    return JSON.parse(choice.message.content);
  };
}
