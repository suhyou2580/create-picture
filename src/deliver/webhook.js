/**
 * delivery: webhook —— 把图 POST 给任意 HTTP 端点。
 *
 * 这是"不绑定任何 agent"的那条路：你自己的机器人、n8n、自建服务、甚至另一个 MCP server
 * 只要能收 JSON 就行。请求体：
 *
 *   { event: "picture", file: "qwen_image_...png", path: "D:\\...\\x.png",
 *     bytes, mime, caption, target, base64?: "<图片 base64>", meta: {...} }
 *
 * 需要鉴权就配 token / tokenEnv（默认 `Authorization: Bearer <token>`）。
 */
import fs from 'node:fs';
import path from 'node:path';

const IMAGE_MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };

export function buildPayload(dc, payload = {}) {
  const abs = path.resolve(String(payload.file ?? ''));
  const stat = fs.statSync(abs);
  const ext = path.extname(abs).toLowerCase();
  const body = {
    event: 'picture',
    file: path.basename(abs),
    path: abs,
    bytes: stat.size,
    mime: IMAGE_MIME[ext] ?? 'application/octet-stream',
    caption: payload.caption ?? null,
    target: payload.target ?? null,
    meta: payload.meta ?? null,
    delivered_at: new Date().toISOString(),
  };
  if (dc.includeBase64 !== false) body.base64 = fs.readFileSync(abs).toString('base64');
  return body;
}

export async function sendImage(dc, payload = {}) {
  if (!dc.url) {
    const err = new Error('webhook delivery 缺少 url');
    err.code = 'NO_URL';
    throw err;
  }
  let body;
  try {
    body = buildPayload(dc, payload);
  } catch (error) {
    const err = new Error(`图片不可读：${error?.message ?? error}`);
    err.code = 'FILE_INVALID';
    throw err;
  }

  const token = dc.token || (dc.tokenEnv ? process.env[dc.tokenEnv] : '') || '';
  const timeoutMs = Number(dc.timeoutMs ?? 60000);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(dc.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`webhook 返回 HTTP ${res.status}：${text.slice(0, 300)}`);
      err.code = 'WEBHOOK_HTTP';
      throw err;
    }
    return {
      ok: true,
      via: 'webhook',
      url: dc.url,
      status: res.status,
      file: body.path,
      bytes: body.bytes,
      response: text.slice(0, 300),
    };
  } catch (error) {
    if (error?.name === 'AbortError') {
      const err = new Error(`webhook 超时（${timeoutMs} ms）：${dc.url}`);
      err.code = 'WEBHOOK_TIMEOUT';
      throw err;
    }
    if (error?.code === 'WEBHOOK_HTTP') throw error;
    const err = new Error(`连不上 webhook ${dc.url}：${error?.message ?? error}`);
    err.code = 'WEBHOOK_UNREACHABLE';
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function probe(dc = {}) {
  if (!dc.url) return { reachable: false, error: '未配置 url' };
  return { reachable: true, url: dc.url, note: '未发探测请求（避免往你的端点灌垃圾流量）' };
}
