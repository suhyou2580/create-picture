/**
 * provider 注册表：把 `cfg.providers` 里的配置路由到具体实现。
 *
 * 契约：每个实现导出 `generate(view, input)`，返回统一记录：
 *   { ok, provider, file, bytes, width, height, steps, cfgScale, seed, prompt,
 *     negative, elapsedMs, queuedMs, createdAt, notes, error? }
 * 下游（记录、发图、MCP 响应）只认这个形状，所以新增后端只要实现同一份契约。
 */
import * as sdCli from './sd-cli.js';
import * as sdServer from './sd-server.js';
import * as openai from './openai.js';
import { buildProviderView } from '../config.js';

const IMPL = {
  'sd-cli': sdCli,
  'sd-server': sdServer,
  openai,
};

export function providerTypes() {
  return Object.keys(IMPL);
}

/** 取某个 provider 的实现（不存在就抛，带可读候选列表）。 */
export function getProviderImpl(type) {
  const impl = IMPL[type];
  if (!impl) {
    const err = new Error(`不支持的 provider type "${type}"（可选：${Object.keys(IMPL).join(' / ')}）`);
    err.code = 'UNKNOWN_PROVIDER_TYPE';
    throw err;
  }
  return impl;
}

/**
 * 生成一张图。providerId 为空则用配置里的默认 provider。
 * @param {object} cfg loadConfig() 的结果
 * @param {object} input {prompt, negative, size, ratio, width, height, steps, cfgScale, seed, initImage}
 * @param {string} [providerId] 临时覆盖 provider（如 "openai"）
 */
export async function generateImage(cfg, input = {}, providerId) {
  const wanted = String(providerId ?? '').trim();
  const view = wanted && wanted !== cfg.providerName ? buildProviderView(cfg, wanted) : cfg;
  const impl = getProviderImpl(view.providerType);
  const record = await impl.generate(view, input);
  if (record && record.provider == null) record.provider = view.providerName;
  return record;
}

/** 逐个 provider 的健康视图（不生成，只探测）。 */
export async function describeProviders(cfg, env = process.env) {
  const out = [];
  for (const [id, p] of Object.entries(cfg.providers ?? {})) {
    const impl = IMPL[p.type];
    const view = buildProviderView(cfg, id);
    const entry = { id, type: p.type, active: id === cfg.providerName };
    try {
      if (p.type === 'sd-cli') {
        const status = sdCli.modelStatus(view);
        entry.ok = status.cli.exists && status.missing.length === 0;
        entry.missing = status.missing;
        entry.cli = status.cli.path;
        entry.models_dir = status.modelsDir;
        entry.models = status.models.map((m) => ({ role: m.role, name: m.name, exists: m.exists, mb: Math.round(m.bytes / 1048576) }));
        entry.backend = view.backend;
        entry.mmap = view.mmap !== false;
        entry.offload_to_cpu = view.offloadToCpu !== false;
        entry.busy = sdCli.currentLock(view);
      } else if (p.type === 'sd-server') {
        const probe = await impl.probe(view);
        entry.ok = Boolean(probe.reachable);
        entry.base_url = view.baseUrl ?? null;
        entry.probe = probe;
      } else if (p.type === 'openai') {
        const probe = await impl.probe(view, env);
        entry.ok = Boolean(probe.reachable);
        entry.base_url = view.baseUrl ?? null;
        entry.model = view.model ?? null;
        entry.probe = probe;
      }
    } catch (error) {
      entry.ok = false;
      entry.error = String(error?.message ?? error);
    }
    out.push(entry);
  }
  return out;
}
