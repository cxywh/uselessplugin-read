// Host-side launcher for the isolated Legado JS worker.
import { Worker } from 'node:worker_threads';
import { ErrorCode, ReadingError } from '../errors.js';

/**
 * Evaluate Legado-compatible JavaScript in an isolated worker thread.
 * The worker is terminated after completion or timeout, so no state survives between runs.
 */
export async function runLegadoJs(options = {}) {
  const timeoutMs = Math.max(1000, Math.min(Number(options.timeoutMs) || 6000, 20000));
  const workerData = {
    code: String(options.code || ''),
    input: options.input === undefined ? null : options.input,
    baseUrl: options.baseUrl || '',
    env: options.env || {},
    source: options.source || {},
    jar: Array.isArray(options.jar) ? options.jar : [],
    vars: options.vars && typeof options.vars === 'object' ? options.vars : {},
    storage: options.storage && typeof options.storage === 'object' ? options.storage : { cache: {}, store: {} },
    network: {
      allowPrivateHosts: Boolean(options.network?.allowPrivateHosts),
      requestTimeoutMs: Math.max(1000, Math.min(Number(options.network?.requestTimeoutMs) || 20000, 20000)),
      maxBytes: Number(options.network?.maxBytes) || 8 * 1024 * 1024,
    },
    sourceId: options.sourceId || '',
    timeoutMs,
    memoryLimitMb: Math.max(4, Math.min(Number(options.memoryLimitMb) || 32, 128)),
  };

  return await new Promise((resolve, reject) => {
    let settled = false;
    let worker;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try { worker?.terminate().catch(() => {}); } catch { /* ignore */ }
      finish(reject, new ReadingError(ErrorCode.SCRIPT_TIMEOUT, `Legado 脚本执行超时（${timeoutMs}ms）`));
    }, timeoutMs + 2000);
    try {
      worker = new Worker(new URL('./js-worker.js', import.meta.url), { workerData, execArgv: [] });
    } catch (error) {
      clearTimeout(timer);
      reject(new ReadingError(ErrorCode.SCRIPT_ERROR, `无法启动 Legado 脚本线程：${error?.message || error}`));
      return;
    }
    worker.once('message', (message) => {
      try { worker.terminate().catch(() => {}); } catch { /* ignore */ }
      if (message?.ok) finish(resolve, message.value || {});
      else {
        const err = message?.error || {};
        const code = err.code && /^[A-Z_]+$/.test(err.code) ? err.code : ErrorCode.SCRIPT_ERROR;
        finish(reject, new ReadingError(code, err.message || 'Legado 脚本执行失败'));
      }
    });
    worker.once('error', (error) => {
      finish(reject, new ReadingError(ErrorCode.SCRIPT_ERROR, `Legado 脚本线程异常：${error?.message || error}`));
    });
    worker.once('exit', (code) => {
      if (!settled) finish(reject, new ReadingError(ErrorCode.SCRIPT_ERROR, `Legado 脚本线程提前退出（退出码 ${code}）`));
    });
  });
}
