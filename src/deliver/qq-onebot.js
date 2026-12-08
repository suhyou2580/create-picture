/**
 * delivery: qq-onebot —— 把图发进 QQ（SnowLuma / OneBot v11 HTTP）。
 *
 * 目标是 agent 侧的会话标识：`group:<群号>` 或 `private:<QQ号>`（与 qq_send_message 的 key 同形）。
 * 安全口径照抄桥接：
 * - 网关地址与 accessToken 从桥接的 config.json 读（同一份，不重复填）；
 * - 目标必须在 allow.groups / allow.private 白名单里，否则拒发；
 * - base64:// 图段（与桥接发收藏表情同一形态），不让网关去读本机路径。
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

/** 网关地址 / token / 白名单：先看 delivery 配置，再回落到桥接配置。 */
export function resolveTransport(dc = {}) {
  const bridge = dc.bridgeConfigFile ? readJson(dc.bridgeConfigFile) : null;
  const snowluma = bridge?.snowluma ?? {};
  const httpUrl = String(dc.httpUrl || snowluma.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
  const accessToken = String(dc.accessToken || snowluma.accessToken || '');
  const rawAllow = bridge?.allow ?? {};
  const allowGroups = (dc.allowGroups?.length ? dc.allowGroups : rawAllow.groups ?? []).map((x) => String(x).trim()).filter(Boolean);
  const allowPrivate = (dc.allowPrivate?.length ? dc.allowPrivate : rawAllow.private ?? []).map((x) => String(x).trim()).filter(Boolean);
  return {
    httpUrl,
    accessToken,
    allowGroups,
    allowPrivate,
    bridgeConfigFile: dc.bridgeConfigFile ?? null,
    bridgeFound: Boolean(bridge),
  };
}

/** "group:705836702" / "private:2077884862" → { kind, id }。 */
export function parseSessionKey(target) {
  const text = String(target ?? '').trim();
  const m = /^(group|private)[:_-]?(\d{4,12})$/i.exec(text);
  if (!m) {
    const err = new Error(`会话标识格式不对：${JSON.stringify(target)}。应为 group:<群号> 或 private:<QQ号>`);
    err.code = 'BAD_TARGET';
    throw err;
  }
  return { kind: m[1].toLowerCase(), id: m[2] };
}

export function assertAllowed(dc, session) {
  const t = resolveTransport(dc);
  if (session.kind === 'group') {
    if (!t.allowGroups.includes(session.id)) {
      const err = new Error(`群 ${session.id} 不在白名单（allow.groups）里，不发送`);
      err.code = 'NOT_ALLOWED';
      throw err;
    }
  } else if (!t.allowPrivate.includes(session.id)) {
    const err = new Error(`QQ ${session.id} 不在白名单（allow.private）里，不发送`);
    err.code = 'NOT_ALLOWED';
    throw err;
  }
  return t;
}

async function callOneBot(dc, action, payload) {
  const t = resolveTransport(dc);
  const timeoutMs = Number(dc.requestTimeoutMs ?? 60000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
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
    try { body = JSON.parse(text); } catch { /* 网关 502 之类 */ }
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
      const err = new Error(`网关 ${action} 超时（${timeoutMs} ms）`);
      err.code = 'GATEWAY_TIMEOUT';
      throw err;
    }
    if (error?.code === 'GATEWAY_HTTP' || error?.code === 'GATEWAY_FAIL') throw error;
    const err = new Error(`连不上 OneBot 网关 ${t.httpUrl}：${error?.message ?? error}`);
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

async function sendText(dc, { target, text }) {
  const session = parseSessionKey(target);
  assertAllowed(dc, session);
  const body = await callOneBot(dc, sendAction(session), messagePayload(session, [{ type: 'text', data: { text: String(text) } }]));
  return { ok: true, kind: session.kind, id: session.id, messageId: body?.data?.message_id ?? null };
}

/**
 * 发一张本地图片（可选引用 / @ / 前面带一句话）。
 * @param {object} dc delivery 配置（cfg.deliveries['qq-onebot']）
 * @param {{ target: string, file: string, caption?: string, replyToMessageId?: number, atUserId?: number }} payload
 */
export async function sendImage(dc, payload = {}) {
  const { target, file, caption, replyToMessageId, atUserId } = payload;
  const session = parseSessionKey(target);
  const transport = assertAllowed(dc, session);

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
  const maxBytes = Number(dc.maxSendBytes ?? 8 * 1024 * 1024);
  if (stat.size > maxBytes) {
    const err = new Error(`图片 ${(stat.size / 1048576).toFixed(1)} MB，超过发送上限 ${(maxBytes / 1048576).toFixed(1)} MB。用更小的尺寸重画（如 1024×1024）。`);
    err.code = 'FILE_TOO_LARGE';
    throw err;
  }
  const ext = path.extname(abs).toLowerCase();
  const mime = IMAGE_MIME[ext];
  if (!mime) {
    const err = new Error(`不支持的图片格式 ${ext}（只发 png / jpg / webp）`);
    err.code = 'FILE_TYPE';
    throw err;
  }

  // 真人习惯：先说话，再甩图。两条消息，间隔一小段时间。
  let captionMessageId = null;
  if (caption && String(caption).trim()) {
    const textRes = await sendText(dc, { target, text: String(caption).trim() });
    captionMessageId = textRes.messageId;
    const gap = Number(dc.captionGapMs ?? 700);
    if (gap) await sleep(gap);
  }

  const segments = [];
  if (replyToMessageId !== undefined && replyToMessageId !== null && String(replyToMessageId).trim() !== '') {
    const rid = String(replyToMessageId).trim();
    if (!/^-?[1-9]\d*$/.test(rid)) {
      const err = new Error('reply_to_message_id 必须是非零整数（QQ 消息 id 可能是负数）');
      err.code = 'BAD_REPLY_ID';
      throw err;
    }
    segments.push({ type: 'reply', data: { id: rid } });
  }
  if (atUserId !== undefined && atUserId !== null && String(atUserId).trim() !== '') {
    const at = String(atUserId).trim();
    if (!/^\d+$/.test(at)) {
      const err = new Error('at_user_id 必须是正整数 QQ 号');
      err.code = 'BAD_AT_ID';
      throw err;
    }
    segments.push({ type: 'at', data: { qq: at } });
  }
  segments.push({ type: 'image', data: { file: 'base64://' + fs.readFileSync(abs).toString('base64') } });

  const body = await callOneBot(dc, sendAction(session), messagePayload(session, segments));
  return {
    ok: true,
    via: 'qq-onebot',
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
export async function probe(dc = {}, timeoutMs = 5000) {
  const t = resolveTransport(dc);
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
      hint: 'OneBot 网关不可达。请确认它正在运行；本工具不会代你启动。',
    };
  } finally {
    clearTimeout(timer);
  }
}
