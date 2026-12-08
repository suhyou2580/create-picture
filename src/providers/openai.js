/**
 * provider: openai —— OpenAI 兼容的 images API（`POST {baseUrl}/images/generations`）。
 *
 * 官方 OpenAI、以及几乎所有"OpenAI 兼容"的图像网关（one-api / new-api / 自建代理）都是这个形状，
 * 所以它同时也是"接云端模型"的通用出口。
 *
 * 注意两个模型差异，都已在代码里处理：
 * - `gpt-image-*` 只接受固定几档尺寸，且**不接受 response_format**（默认就返回 b64_json）；
 * - `dall-e-*` 接受 response_format=url|b64_json，尺寸档不同。
 * 配置里 size 留空时按比例自动映射；response_format 留空就不传。
 */
import fs from 'node:fs';

import { resolveDimensions } from '../sizes.js';
import { uniqueOutputPath } from './sd-cli.js';

const SIZE_SETS = {
  'gpt-image': ['1024x1024', '1536x1024', '1024x1536', 'auto'],
  'dall-e-3': ['1024x1024', '1792x1024', '1024x1792'],
  'dall-e-2': ['256x256', '512x512', '1024x1024'],
};

function sizeSetFor(model) {
  const m = String(model || '').toLowerCase();
  if (m.startsWith('dall-e-3')) return SIZE_SETS['dall-e-3'];
  if (m.startsWith('dall-e-2')) return SIZE_SETS['dall-e-2'];
  if (m.startsWith('gpt-image')) return SIZE_SETS['gpt-image'];
  return null;
}

/** 按比例挑最接近的支持尺寸（纯函数，单测直接断言）。 */
export function mapSizeForModel(model, dim) {
  const set = sizeSetFor(model);
  if (!set) return null;
  const numeric = set.filter((s) => s !== 'auto');
  const targetRatio = dim.width / dim.height;
  let best = numeric[0];
  let bestDelta = Infinity;
  for (const candidate of numeric) {
    const [w, h] = candidate.split('x').map(Number);
    const delta = Math.abs(w / h - targetRatio);
    if (delta < bestDelta) { bestDelta = delta; best = candidate; }
  }
  return best;
}

export function buildRequestBody(cfg, job) {
  const body = {
    model: cfg.model || 'gpt-image-1',
    prompt: job.prompt,
    n: 1,
  };
  if (job.size) body.size = job.size;
  if (cfg.quality && cfg.quality !== 'default') body.quality = cfg.quality;
  if (cfg.responseFormat) body.response_format = cfg.responseFormat;
  return body;
}

function resolveApiKey(cfg, env) {
  if (cfg.apiKey) return String(cfg.apiKey);
  const key = cfg.apiKeyEnv ? env?.[cfg.apiKeyEnv] : 'OPENAI_API_KEY';
  return key ? String(key) : '';
}

export async function probe(cfg, env = process.env) {
  if (!cfg.baseUrl) return { reachable: false, error: '未配置 baseUrl' };
  if (!resolveApiKey(cfg, env)) {
    return { reachable: false, error: `缺少 API key（配置 apiKey 或设置环境变量 ${cfg.apiKeyEnv || 'OPENAI_API_KEY'}）` };
  }
  return { reachable: true, baseUrl: cfg.baseUrl, model: cfg.model, note: '未发探测请求（省额度）；真正生成时才知道端点是否可用' };
}

export async function generate(cfg, input = {}, env = process.env) {
  const startedAt = Date.now();
  const prompt = String(input.prompt ?? '').trim();
  if (!prompt) {
    const err = new Error('prompt 不能为空');
    err.code = 'MISSING_PROMPT';
    throw err;
  }
  const baseUrl = String(cfg.baseUrl || '').replace(/\/+$/, '');
  if (!baseUrl) {
    const err = new Error('openai provider 缺少 baseUrl（例如 https://api.openai.com/v1）');
    err.code = 'ENV_MISSING';
    throw err;
  }
  const apiKey = resolveApiKey(cfg, env);
  if (!apiKey) {
    const err = new Error(`缺少 API key：配置 providers.openai.apiKey，或设置环境变量 ${cfg.apiKeyEnv || 'OPENAI_API_KEY'}`);
    err.code = 'NO_API_KEY';
    throw err;
  }

  const dim = resolveDimensions({
    size: input.size ?? cfg.defaults.size,
    ratio: input.ratio ?? cfg.defaults.ratio,
    width: input.width,
    height: input.height,
    minSide: cfg.limits.minSide,
    maxSide: cfg.limits.maxSide,
  });
  const size = cfg.size || mapSizeForModel(cfg.model, dim) || `${dim.width}x${dim.height}`;

  const body = buildRequestBody(cfg, { prompt, size });
  const timeoutMs = clampTimeout(cfg.timeoutMs ?? cfg.limits.timeoutMs);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let json;
  try {
    const res = await fetch(`${baseUrl}/images/generations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      return {
        ok: false,
        provider: 'openai',
        error: `HTTP ${res.status}：${text.slice(0, 400)}`,
        elapsedMs: Date.now() - startedAt,
        prompt,
        ...dim,
      };
    }
    try { json = JSON.parse(text); } catch {
      return { ok: false, provider: 'openai', error: `返回不是 JSON：${text.slice(0, 300)}`, elapsedMs: Date.now() - startedAt, prompt, ...dim };
    }
  } catch (error) {
    const message = error?.name === 'AbortError'
      ? `请求超时（${timeoutMs} ms）`
      : `连不上 ${baseUrl}：${error?.message ?? error}`;
    return { ok: false, provider: 'openai', error: message, elapsedMs: Date.now() - startedAt, prompt, ...dim };
  } finally {
    clearTimeout(timer);
  }

  const item = Array.isArray(json?.data) ? json.data[0] : null;
  if (!item) {
    return { ok: false, provider: 'openai', error: '返回里没有 data[0]', raw: JSON.stringify(json).slice(0, 600), elapsedMs: Date.now() - startedAt, prompt, ...dim };
  }

  let buffer = null;
  if (item.b64_json) {
    buffer = Buffer.from(String(item.b64_json), 'base64');
  } else if (item.url) {
    try {
      const imgRes = await fetch(item.url);
      if (!imgRes.ok) throw new Error(`HTTP ${imgRes.status}`);
      buffer = Buffer.from(await imgRes.arrayBuffer());
    } catch (error) {
      return { ok: false, provider: 'openai', error: `下载返回图片失败：${error?.message ?? error}`, url: item.url, elapsedMs: Date.now() - startedAt, prompt, ...dim };
    }
  }
  if (!buffer || buffer.length < 1024) {
    return { ok: false, provider: 'openai', error: '返回的图片数据为空', elapsedMs: Date.now() - startedAt, prompt, ...dim };
  }

  const file = uniqueOutputPath(cfg.outputDir, 'openai_image');
  fs.writeFileSync(file, buffer);

  return {
    ok: true,
    provider: 'openai',
    file,
    bytes: buffer.length,
    width: dim.width,
    height: dim.height,
    size: dim.size,
    ratio: dim.ratio,
    steps: null,
    cfgScale: null,
    seed: null,
    prompt,
    negative: '',
    initImage: null,
    model: cfg.model,
    apiSize: size,
    revisedPrompt: item.revised_prompt ?? null,
    elapsedMs: Date.now() - startedAt,
    queuedMs: 0,
    createdAt: new Date().toISOString(),
    notes: dim.notes,
  };
}

function clampTimeout(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 300000;
  return Math.min(7200000, Math.max(10000, Math.round(n)));
}
