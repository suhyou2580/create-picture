/**
 * delivery 注册表：按 cfg.deliveries 路由投递。
 *
 * 契约：每个实现导出 `sendImage(dc, payload)` → { ok, via, ... }、
 *       `probe(dc)` → { reachable, ... }。dc 是该 delivery 自己的配置块。
 */
import * as qqOneBot from './qq-onebot.js';
import * as webhook from './webhook.js';
import * as local from './local.js';

const IMPL = {
  'qq-onebot': qqOneBot,
  webhook,
  local,
};

export function deliveryTypes() {
  return Object.keys(IMPL);
}

export function resolveDelivery(cfg, name) {
  const id = String(name ?? '').trim() || cfg.deliveryName || cfg.delivery;
  const dc = cfg.deliveries?.[id];
  if (!dc) {
    const err = new Error(`没有名为 "${id}" 的 delivery（可用：${Object.keys(cfg.deliveries ?? {}).join(' / ')}）`);
    err.code = 'UNKNOWN_DELIVERY';
    throw err;
  }
  const impl = IMPL[dc.type];
  if (!impl) {
    const err = new Error(`不支持的 delivery type "${dc.type}"（可选：${Object.keys(IMPL).join(' / ')}）`);
    err.code = 'UNKNOWN_DELIVERY_TYPE';
    throw err;
  }
  return { id, type: dc.type, config: dc, impl };
}

/**
 * 投递一张图。
 * @param {object} cfg loadConfig() 结果
 * @param {{ target?: string, file: string, caption?: string, replyToMessageId?: number, atUserId?: number, meta?: object }} payload
 * @param {string} [name] 临时指定 delivery（如 "local" / "webhook"）
 */
export async function deliverImage(cfg, payload = {}, name) {
  const resolved = resolveDelivery(cfg, name);
  if (resolved.type === 'qq-onebot' && !payload.target) {
    const err = new Error('qq-onebot 需要 target（如 group:705836702 / private:2077884862）。只想拿本地路径就把 delivery 换成 local。');
    err.code = 'MISSING_TARGET';
    throw err;
  }
  const result = await resolved.impl.sendImage(resolved.config, payload);
  return { ...result, delivery: resolved.id, deliveryType: resolved.type };
}

/** 所有 delivery 的健康摘要（不真的发消息）。 */
export async function describeDeliveries(cfg) {
  const out = [];
  for (const [id, dc] of Object.entries(cfg.deliveries ?? {})) {
    const impl = IMPL[dc.type];
    const entry = { id, type: dc.type, active: id === (cfg.deliveryName || cfg.delivery) };
    try {
      entry.ok = Boolean((await impl.probe(dc))?.reachable);
      entry.probe = await impl.probe(dc);
    } catch (error) {
      entry.ok = false;
      entry.error = String(error?.message ?? error);
    }
    out.push(entry);
  }
  return out;
}
