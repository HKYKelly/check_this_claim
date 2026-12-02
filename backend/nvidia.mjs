import { readFile } from 'node:fs/promises';

export const model = process.env.NVIDIA_MODEL || 'nvidia/nemotron-3.5-super-vl-120b-a12b';

function resolveTemperature(override) {
  if (typeof override === 'number' && Number.isFinite(override) && override >= 0 && override <= 2) return override;
  const raw = process.env.NVIDIA_TEMPERATURE;
  if (raw !== undefined && raw.trim() !== '') {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 2) return parsed;
  }
  return 0.1;
}

export class RequestError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export async function loadKey() {
  const fromEnv = process.env.NVIDIA_API_KEY?.trim();
  if (fromEnv) return fromEnv;
  const file = await readFile(new URL('../Check-Agent-API-key-Nvidia.txt', import.meta.url), 'utf8').catch(() => '');
  const key = file.trim();
  if (!key || /\s/.test(key)) throw new RequestError(503, '请在本地配置英伟达推理密钥。');
  return key;
}

export function nvidiaCompletion(key, signal, fetcher = fetch, options = {}) {
  const temperature = resolveTemperature(options.temperature);
  return async ({ name, instructions, data, schema, effort }) => {
    const response = await fetcher('https://integrate.api.nvidia.com/v1/chat/completions', {
      method: 'POST', redirect: 'error', signal,
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        model,
        stream: false,
        temperature,
        reasoning_effort: effort,
        max_tokens: { none: 4096, low: 8192, high: 16384 }[effort],
        messages: [{ role: 'system', content: instructions }, { role: 'user', content: JSON.stringify(data) }],
        response_format: { type: 'json_schema', json_schema: { name, strict: true, schema } },
      }),
    });
    if (response.status !== 200) {
      const messages = {
        400: '模型请求参数异常，请重试或调整核查强度。',
        401: '英伟达推理密钥未通过认证，请更新本地密钥后重试。',
        403: '当前英伟达账户没有此模型的使用权限。',
        404: '找不到所配置的英伟达模型。',
        410: '所配置的英伟达模型已停止服务。',
        422: '模型拒绝处理当前请求格式，请重试。',
        429: '英伟达请求受限或额度不足，请稍后重试。',
      };
      throw new RequestError(response.status === 429 ? 429 : 502,
        messages[response.status] || '英伟达模型服务未能完成请求，请稍后重试。');
    }
    const payload = await response.json().catch(() => null);
    const choice = payload?.choices?.[0];
    if (choice?.finish_reason !== 'stop' || typeof choice.message?.content !== 'string') {
      throw new RequestError(502, '模型未完整返回结果，请重试。');
    }
    try {
      return JSON.parse(choice.message.content);
    } catch {
      throw new RequestError(502, '模型返回内容不是合法的结构化结果，请重试。');
    }
  };
}
