// DSH host half of uselessplugin-reading.
// One ReadingService is shared by the browser panel (same-origin JSON routes)
// and the Agent tools, so both see the exact same library, sources and caches.

import os from 'node:os';
import path from 'node:path';
import { ReadingService } from './service.js';
import { registerRoutes } from './api.js';
import { READING_PROMPT, toolDefinitions } from './tools.js';

export const name = 'uselessplugin-reading';

const LOG_PREFIX = '[uselessplugin-reading]';

function resolveDataDir(config) {
  if (config && typeof config.dataDir === 'string' && config.dataDir.trim()) {
    return path.resolve(config.dataDir.trim());
  }
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(dshHome, 'plugins-data', 'uselessplugin-reading');
}

function optionalService(host, key) {
  try {
    if (host && typeof host.get === 'function') {
      const value = host.get(key);
      if (value) return value;
    }
  } catch { /* optional service not exposed on this context */ }
  try { return host && host[key] ? host[key] : null; } catch { return null; }
}

export function apply(ctx, config = {}) {
  const dataDir = resolveDataDir(config);
  // ReadingService creates its own DesktopBridgeClient. The client only reads
  // the discovery file written by DSH Desktop's injected reading bridge, so the
  // plugin stays fully functional when that file is absent.
  const service = new ReadingService({ dataDir });
  let closed = false;

  // Start loading persisted state immediately so the first panel request is fast.
  service.init().catch((error) => {
    console.error(`${LOG_PREFIX} 初始化阅读数据失败:`, error?.message || error);
  });

  ctx.effect(() => {
    return () => {
      closed = true;
      Promise.resolve(service.close()).catch(() => {});
    };
  }, 'uselessplugin-reading/service');

  ctx.inject(['webServer'], (host) => {
    host.effect(() => {
      const dispose = registerRoutes(host.webServer, service);
      return () => { try { dispose(); } catch { /* ignore */ } };
    }, 'uselessplugin-reading/routes');
  });

  ctx.inject(['tools'], (toolCtx) => {
    toolCtx.effect(() => {
      const disposers = [];
      for (const definition of toolDefinitions(service)) {
        try {
          const off = toolCtx.tools.register(definition);
          if (typeof off === 'function') disposers.push(off);
          else if (off && typeof off.dispose === 'function') disposers.push(() => off.dispose());
        } catch (error) {
          console.error(`${LOG_PREFIX} 注册工具失败 ${definition?.name}:`, error?.message || error);
        }
      }
      return () => {
        for (const off of disposers.splice(0)) {
          try { off(); } catch { /* ignore */ }
        }
      };
    }, 'uselessplugin-reading/tools');
  });

  ctx.inject(['systemPrompt'], (promptCtx) => {
    promptCtx.effect(() => {
      let off = null;
      try {
        const order = typeof promptCtx.systemPrompt.getSectionOrder === 'function'
          ? promptCtx.systemPrompt.getSectionOrder('TOOLS_SDK')
          : 900;
        off = promptCtx.systemPrompt.section({
          name: 'uselessplugin-reading:external-content',
          order,
          text: READING_PROMPT,
        });
      } catch (error) {
        console.error(`${LOG_PREFIX} 注册系统提示失败:`, error?.message || error);
      }
      return () => { try { if (typeof off === 'function') off(); } catch { /* ignore */ } };
    }, 'uselessplugin-reading/prompt');
  });

  // The reading assistant is intentionally isolated: it borrows DSH's model
  // transport (llm + the user's default model) but none of DSH's tools,
  // workspace, sessions, or MCP connections. Its only capabilities are the
  // reading_* tools implemented in lib/ai.js.
  ctx.inject(['llm'], (llmCtx) => {
    llmCtx.effect(() => {
      const llm = llmCtx.llm || optionalService(llmCtx, 'llm');
      const agentDefaultModel = optionalService(llmCtx, 'agentDefaultModel') || optionalService(ctx, 'agentDefaultModel');
      service.setAiRuntime(llm ? { llm, agentDefaultModel } : null);
      return () => service.setAiRuntime(null);
    }, 'uselessplugin-reading/ai');
  });

  try {
    if (typeof ctx.emit === 'function') ctx.emit('uselessplugin-reading/service-ready', service);
  } catch { /* optional integration */ }
}

export default { name, apply };
