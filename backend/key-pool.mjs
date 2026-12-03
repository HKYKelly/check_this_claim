import { maxKeySlots, nvidiaCompletion } from './nvidia.mjs';

// One scheduler is shared by all checks served by this process.
export function createKeyPool(fetcher = fetch) {
  const busy = new Set();
  const unavailable = new Map();
  const queue = [];
  let nextSlot = 1, cooldownUntil = 0, timer;

  function drain() {
    clearTimeout(timer);
    if (!queue.length) return;
    const now = Date.now();
    for (const [key, failure] of unavailable) {
      if (failure.until <= now) unavailable.delete(key);
    }
    const delay = cooldownUntil - now;
    if (delay > 0) {
      timer = setTimeout(drain, Math.min(delay, 2147483647));
      return;
    }
    let wakeAt = Infinity;
    for (let i = 0; i < queue.length;) {
      const item = queue[i];
      const usable = item.keys.filter(slot => !unavailable.has(slot.key));
      const free = usable.filter(slot => !busy.has(slot.key));
      const chosen = free.find(slot => slot.slot >= nextSlot) || free[0];
      if (usable.length && (!chosen || busy.size >= maxKeySlots)) { i++; continue; }
      if (!usable.length) {
        const cooldowns = item.keys.map(slot => unavailable.get(slot.key)).filter(failure => failure.error.keyLimited);
        if (cooldowns.length) {
          wakeAt = Math.min(wakeAt, ...cooldowns.map(failure => failure.until));
          i++;
          continue;
        }
      }
      queue.splice(i, 1);
      item.signal?.removeEventListener('abort', item.cancel);
      if (!chosen) {
        item.reject(unavailable.get(item.keys[0].key).error);
        continue;
      }
      busy.add(chosen.key);
      nextSlot = chosen.slot % maxKeySlots + 1;
      item.resolve(chosen);
    }
    if (Number.isFinite(wakeAt)) timer = setTimeout(drain, Math.min(wakeAt - now, 2147483647));
  }

  function acquire(keys, signal) {
    signal?.throwIfAborted();
    return new Promise((resolve, reject) => {
      const item = { keys, signal, resolve, reject };
      item.cancel = () => {
        queue.splice(queue.indexOf(item), 1);
        reject(signal.reason);
        drain();
      };
      signal?.addEventListener('abort', item.cancel, { once: true });
      queue.push(item);
      drain();
    });
  }

  return (keys, signal) => async request => {
    let candidates = keys, rateRetried = false, transientRetried = false;
    for (;;) {
      const { key, slot } = await acquire(candidates, signal);
      const label = '密钥 ' + slot;
      let dispatchSignal = signal;
      try {
        signal?.throwIfAborted();
        request.onDispatch?.(label + ' 已分配');
        if (request.timeoutMs) {
          const timeout = AbortSignal.timeout(request.timeoutMs);
          dispatchSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
        }
        return await nvidiaCompletion(key, dispatchSignal, fetcher)(request);
      } catch (error) {
        signal?.throwIfAborted();
        const status = error.upstreamStatus;
        if (status === 429) {
          const delay = error.retryAfterMs ?? 30000;
          if (error.keyLimited) {
            unavailable.set(key, { until: Date.now() + delay, error });
            request.onDispatch?.(label + ' 达到单密钥限额（429），冷却 ' + Math.ceil(delay / 1000) + ' 秒。' +
              (rateRetried ? '本次调用已重试。' : '当前任务等待可用密钥接手。'), rateRetried ? 'error' : 'warn');
            if (rateRetried) throw error;
            rateRetried = true;
            continue;
          }
          cooldownUntil = Math.max(cooldownUntil, Date.now() + delay);
          request.onDispatch?.(label + ' 受限（429），调度器等待 ' + Math.ceil(delay / 1000) + ' 秒。' +
            (rateRetried ? '本次调用已重试。' : '随后重试一次。'), rateRetried ? 'error' : 'warn');
          if (rateRetried) throw error;
          rateRetried = true;
          continue;
        }
        const authFailure = status === 401 || status === 403;
        const timedOut = dispatchSignal?.reason?.name === 'TimeoutError';
        const transient = timedOut || error instanceof TypeError || status === 408 || status >= 500;
        if (authFailure) unavailable.set(key, { until: Date.now() + 60000, error });
        candidates = candidates.filter(slot => slot.key !== key && (!unavailable.has(slot.key) || unavailable.get(slot.key).error.keyLimited));
        const retry = candidates.length > 0 && (authFailure || (transient && !transientRetried));
        const reason = status ? '返回状态码 ' + status : timedOut ? '调用超时' : '调用失败';
        request.onDispatch?.(label + ' ' + reason + (retry ? '，当前任务转交其他可用密钥。' : '。'), retry ? 'warn' : 'error');
        if (!retry) throw timedOut ? dispatchSignal.reason : error;
        if (transient) transientRetried = true;
      } finally {
        busy.delete(key);
        drain();
      }
    }
  };
}
