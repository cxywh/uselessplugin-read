// Synchronous bridge used by the QuickJS worker: spawn net-worker, block the script
// worker on Atomics.wait, then read the JSON result from shared memory.
import { Worker } from 'node:worker_threads';

const CAPACITY = 12 * 1024 * 1024;

export function blockingHttpSync(request, network, remainingMs) {
  const sab = new SharedArrayBuffer(8 + CAPACITY);
  const ctrl = new Int32Array(sab, 0, 2);
  const timeout = Math.max(1200, Math.min(Number(remainingMs) || 20000, Number(network?.requestTimeoutMs || 20000) + 4000));
  let worker;
  try {
    worker = new Worker(new URL('./net-worker.js', import.meta.url), {
      workerData: { sab, capacity: CAPACITY, request, network },
      execArgv: [],
    });
  } catch (error) {
    return { ok: false, error: { code: 'NETWORK', message: `无法启动脚本网络线程：${error?.message || error}` } };
  }
  worker.on('error', () => {});
  const waited = Atomics.wait(ctrl, 0, 0, timeout);
  if (waited === 'timed-out') {
    try { worker.terminate().catch(() => {}); } catch { /* ignore */ }
    return { ok: false, error: { code: 'TIMEOUT', message: `脚本网络请求超时（${timeout}ms）` } };
  }
  try { worker.terminate().catch(() => {}); } catch { /* ignore */ }
  const length = Atomics.load(ctrl, 1);
  if (!Number.isFinite(length) || length <= 0 || length > CAPACITY) {
    return { ok: false, error: { code: 'INTERNAL', message: '脚本网络线程没有返回有效结果' } };
  }
  try {
    const text = Buffer.from(new Uint8Array(sab, 8, length)).toString('utf8');
    return JSON.parse(text);
  } catch (error) {
    return { ok: false, error: { code: 'INTERNAL', message: `解析脚本网络结果失败：${error?.message || error}` } };
  }
}
