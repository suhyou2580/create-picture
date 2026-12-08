/**
 * 把图发进 QQ：直接走 SnowLuma 的 OneBot HTTP 接口（与桥接发文字/表情同一个网关）。
 *
 * 为什么不经过桥接的工具层：桥接没有"发任意图片"的工具（只有收藏表情），
 * 而发图这件事必须落到会话上。这里自己发，但把桥接的**安全口径**照抄了一遍：
 * - 网关地址与 accessToken 从 D:\qq-bridge\config.json 读（同一份配置，不重复填）；
 * - 目标会话必须在 allow.groups / allow.private 白名单里，与 QQ 工具同一套名单；
 * - base64:// 段（与桥接发收藏表情完全一致的形态），不走 file:// 让网关去读本机路径。
 */
import fs from 'node:fs';
import path from 'node:path';

const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readJson(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** 网关地址 / token / 白名单：先看 create picture 自己的 config，再回落到桥接配置。 */
export function resolveTransport(cfg) {
  const bridge = cfg.qq.bridgeConfigFile ? readJson(cfg.qq.bridgeConfigFile) : null;
  const snowluma = bridge?.snowluma ?? {};
  const httpUrl = String(cfg.qq.httpUrl || snowluma.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const accessToken = String(cfg.qq.accessToken || snowluma.accessToken || '');
  const rawAllow = bridge?.allow ?? {};
  const allowGroups = (cfg.qq.allowGroups?.length ? cfg.qq.allowGroups : rawAllow.groups ?? []).map((x) => String(x).trim()).filter(Boolean);
  const allowPrivate = (cfg.qq.allowPrivate?.length ? cfg.qq.allowPrivate : rawAllow.private ?? []).map((x) => String(x).trim()).filter(Boolean);
  return {
    httpUrl,
    accessToken,
    allowGroups,
    allowPrivate,
    bridgeConfigFile: cfg.qq.bridgeConfigFile,
    bridgeFound: Boolean(bridge),
  };
}

/** "group:705836702" / "private:2077884862" → { kind, id }。 */
export function parseSessionKey(key) {
  const text = String(key ?? '').trim();
  const m = /^(group|private)[:_-]?(\d{4,12})$/i.exec(text);
  if (!m) {
    const err = new Error(`会话 key 格式不对：${JSON.stringify(key)}。应为 group:<群号> 或 private:<QQ号>（与 qq_send_message 的 key 一致）`);
    err.code = 'BAD_KEY';
    throw err;
  }
  return { kind: m[1].toLowerCase(), id: m[2] };
}

export function assertAllowed(cfg, session) {
  const t = resolveTransport(cfg);
  if (session.kind === 'group') {
    if (!t.allowGroups.includes(session.id)) {
      const err = new Error(`群 ${session.id} 不在 bot 白名单（config.json allow.groups）里，不发送`);
      err.code = 'NOT_ALLOWED';
      throw err;
    }
  } else if (!t.allowPrivate.includes(session.id)) {
    const err = new Error(`QQ ${session.id} 不在 bot 白名单（config.json allow.private）里，不发送`);
    err.code = 'NOT_ALLOWED';
    throw err;
  }
  return t;
}

async function callOneBot(cfg, action, payload) {
  const t = resolveTransport(cfg);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.qq.requestTimeoutMs);
  try {
    const res = await fetch(`${t.httpUrl}/${action}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(t.accessToken ? { authorization: `Bearer ${t.accessToken}` } : {}),
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { /* 非 JSON（网关 502 之类） */ }
    if (!res.ok) {
      const err = new Error(`网关 ${action} 返回 HTTP ${res.status}：${text.slice(0, 300)}`);
      err.code = 'GATEWAY_HTTP';
      throw err;
    }
    if (body && body.status && body.status !== 'ok') {
      const err = new Error(`网关 ${action} 失败：${body.wording ?? body.message ?? JSON.stringify(body).slice(0, 300)}（retcode ${body.retcode}）`);
      err.code = 'GATEWAY_FAIL';
      throw err;
    }
    return body;
  } catch (error) {
    if (error?.name === 'AbortError') {
      const err = new Error(`网关 ${action} 超时（${cfg.qq.requestTimeoutMs} ms）`);
      err.code = 'GATEWAY_TIMEOUT';
      throw err;
    }
    if (error?.code === 'GATEWAY_HTTP' || error?.code === 'GATEWAY_FAIL') throw error;
    const err = new Error(`连不上 SnowLuma 网关 ${t.httpUrl}：${error?.message ?? error}。请确认 SnowLuma 正在运行（本工具不代启）。`);
    err.code = 'GATEWAY_UNREACHABLE';
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function messagePayload(session, segments) {
  return session.kind === 'group'
    ? { group_id: Number(session.id), message: segments }
    : { user_id: Number(session.id), message: segments };
}

function sendAction(session) {
  return session.kind === 'group' ? 'send_group_msg' : 'send_private_msg';
}

/** 发一条纯文本（用于图前那句话）。 */
export async function sendText(cfg, { key, text }) {
  const session = parseSessionKey(key);
  assertAllowed(cfg, session);
  const body = await callOneBot(cfg, sendAction(session), messagePayload(session, [{ type: 'text', data: { text: String(text) } }]));
  return { ok: true, kind: session.kind, id: session.id, messageId: body?.data?.message_id ?? null };
}

/** 发一张本地图片（可选引用 / @ / 前面带一句话）。 */
export async function sendImage(cfg, { key, file, caption, replyToMessageId, atUserId }) {
  if (!cfg.qq.enabled) {
    const err = new Error('发图已禁用（config.qq.enabled = false）');
    err.code = 'QQ_DISABLED';
    throw err;
  }
  const session = parseSessionKey(key);
  const transport = assertAllowed(cfg, session);

  const abs = path.resolve(String(file ?? ''));
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    const err = new Error(`图片不存在：${abs}`);
    err.code = 'FILE_MISSING';
    throw err;
  }
  if (!stat.isFile() || stat.size < 1024) {
    const err = new Error(`不是有效图片文件：${abs}`);
    err.code = 'FILE_INVALID';
    throw err;
  }
  if (stat.size > cfg.qq.maxSendBytes) {
    const err = new Error(`图片 ${(stat.size / 1048576).toFixed(1)} MB，超过发送上限 ${(cfg.qq.maxSendBytes / 1048576).toFixed(1)} MB。请用更小的尺寸重画（如 1024×1024）。`);
    err.code = 'FILE_TOO_LARGE';
    throw err;
  }
  const ext = path.extname(abs).toLowerCase();
  const mime = IMAGE_MIME[ext] ?? 'image/png';
  if (!IMAGE_MIME[ext]) {
    const err = new Error(`不支持的图片格式 ${ext}（只发 png / jpg / webp）`);
    err.code = 'FILE_TYPE';
    throw err;
  }

  // 真人习惯：先说话，再甩图。两条消息，间隔一小段时间。
  let captionMessageId = null;
  if (caption && String(caption).trim()) {
    const textRes = await sendText(cfg, { key, text: String(caption).trim() });
    captionMessageId = textRes.messageId;
    if (cfg.qq.captionGapMs) await sleep(cfg.qq.captionGapMs);
  }

  const segments = [];
  if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
    const rid = String(replyToMessageId).trim();
    if (!/^-?[1-9]\d*$/.test(rid)) {
      const err = new Error('replyToMessageId 必须是非零整数（QQ 消息 id 可能是负数）');
      err.code = 'BAD_REPLY_ID';
      throw err;
    }
    segments.push({ type: 'reply', data: { id: rid } });
  }
  if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
    const at = String(atUserId).trim();
    if (!/^\d+$/.test(at)) {
      const err = new Error('atUserId 必须是正整数 QQ 号');
      err.code = 'BAD_AT_ID';
      throw err;
    }
    segments.push({ type: 'at', data: { qq: at } });
  }
  segments.push({ type: 'image', data: { file: 'base64://' + fs.readFileSync(abs).toString('base64') } });

  const body = await callOneBot(cfg, sendAction(session), messagePayload(session, segments));
  return {
    ok: true,
    kind: session.kind,
    id: session.id,
    messageId: body?.data?.message_id ?? null,
    captionMessageId,
    file: abs,
    bytes: stat.size,
    mime,
    gateway: transport.httpUrl,
  };
}

/** 网关存活 + 白名单摘要（status 工具用）。 */
export async function probeGateway(cfg, timeoutMs = 5000) {
  const t = resolveTransport(cfg);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${t.httpUrl}/get_login_info`, {
      headers: t.accessToken ? { authorization: `Bearer ${t.accessToken}` } : {},
      signal: controller.signal,
    });
    if (!res.ok) return { reachable: false, httpStatus: res.status, gateway: t.httpUrl };
    const body = await res.json().catch(() => null);
    return {
      reachable: true,
      online: body?.retcode === 0,
      user_id: body?.data?.user_id ?? null,
      nickname: body?.data?.nickname ?? null,
      gateway: t.httpUrl,
      bridgeFound: t.bridgeFound,
      allowGroups: t.allowGroups,
      allowPrivate: t.allowPrivate,
    };
  } catch (error) {
    return {
      reachable: false,
      gateway: t.httpUrl,
      bridgeFound: t.bridgeFound,
      error: String(error?.message ?? error),
      hint: 'SnowLuma 网关不可达。请确认它正在运行；本工具不会代你启动。',
    };
  } finally {
    clearTimeout(timer);
  }
}
