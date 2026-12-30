// Rule-evaluation worker used by the QuickJS compatibility helpers
// (java.getString / getStringList / getElements). It runs the normal rules.js
// pipeline asynchronously and returns one JSON response through shared memory.
import { parentPort, workerData } from 'node:worker_threads';
import { evalString, selectElements, selectStrings } from './rules.js';

const { sab, capacity, request, context } = workerData || {};
const ctrl = new Int32Array(sab, 0, 2);
const data = new Uint8Array(sab, 8, capacity);

function respond(response) {
  let packed = Buffer.from(JSON.stringify(response), 'utf8');
  if (packed.length > capacity) {
    packed = Buffer.from(JSON.stringify({ ok: false, error: { code: 'SCRIPT_UNSUPPORTED', message: '规则求值结果超过大小上限' } }), 'utf8');
  }
  data.set(packed);
  Atomics.store(ctrl, 1, packed.length);
  Atomics.store(ctrl, 0, 1);
  Atomics.notify(ctrl, 0);
}

async function main() {
  const options = {
    baseUrl: request?.baseUrl || '',
    env: { ...(context?.env || {}), ...(request?.env || {}) },
    network: context?.network || {},
    source: context?.source || {},
    sourceId: context?.sourceId || '',
    timeoutMs: Math.max(1000, Math.min(Number(context?.timeoutMs) || 6000, 20000)),
  };
  const input = request?.input === undefined ? null : request.input;
  const rule = String(request?.rule ?? '');
  switch (request?.op) {
    case 'eval':
      return await evalString(input, rule, options);
    case 'strings':
      return await selectStrings(input, rule, options);
    case 'elements':
      return await selectElements(input, rule, options);
    default:
      throw new Error(`未知的规则操作：${request?.op}`);
  }
}

main().then(
  (value) => respond({ ok: true, value: value === undefined ? null : value }),
  (error) => {
    const code = error?.code && /^[A-Z_]+$/.test(error.code) ? error.code : 'SCRIPT_ERROR';
    respond({ ok: false, error: { code, message: String(error?.message || error || 'Legado 规则求值失败') } });
  },
).catch(() => {
  try { respond({ ok: false, error: { code: 'SCRIPT_ERROR', message: 'Legado 规则求值线程异常' } }); } catch { /* ignore */ }
});
