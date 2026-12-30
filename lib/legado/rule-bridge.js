// Synchronous bridge used by js-worker.js: spawn the rule worker, block the
// QuickJS worker on Atomics.wait, then read the JSON result from shared memory.
import { Worker } from 'node:worker_threads';

const CAPACITY = 8 * 1024 * 1024;

export function blockingRuleSync(request, context = {}, remainingMs = 5000) {
  const sab = new SharedArrayBuffer(8 + CAPACITY);
  const ctrl = new Int32Array(sab, 0, 2);
  const timeout = Math.max(300, Math.min(Number(remainingMs) || 5000, 20000));
  let worker;
  try {
    worker = new Worker(new URL('./rule-worker.js', import.meta.url), {
      workerData: { sab, capacity: CAPACITY, request, context },
      execArgv: [],
    });
  } catch (error) {
    return { ok: false, error: { code: 'SCRIPT_ERROR', message: `无法启动规则求值线程：${error?.message || error}` } };
  }
  worker.on('error', () => {});
  let waited;
  try {
    waited = Atomics.wait(ctrl, 0, 0, timeout);
  } catch (error) {
    try { worker.terminate().catch(() => {}); } catch { /* ignore */ }
    return { ok: false, error: { code: 'SCRIPT_ERROR', message: `等待规则求值失败：${error?.message || error}` } };
  }
  try { worker.terminate().catch(() => {}); } catch { /* ignore */ }
  if (waited === 'timed-out') {
    return { ok: false, error: { code: 'SCRIPT_TIMEOUT', message: `Legado 规则求值超时（${timeout}ms）` } };
  }
  const length = Atomics.load(ctrl, 1);
  if (!Number.isFinite(length) || length <= 0 || length > CAPACITY) {
    return { ok: false, error: { code: 'SCRIPT_ERROR', message: '规则求值线程没有返回有效结果' } };
  }
  try {
    return JSON.parse(Buffer.from(new Uint8Array(sab, 8, length)).toString('utf8'));
  } catch (error) {
    return { ok: false, error: { code: 'SCRIPT_ERROR', message: `解析规则求值结果失败：${error?.message || error}` } };
  }
}
