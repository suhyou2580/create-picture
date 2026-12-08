/**
 * provider: sd-server —— stable-diffusion.cpp 的常驻 HTTP 服务，或任何 A1111 兼容端点。
 *
 * 适用场景：模型只加载一次、之后每张只需采样（不用每次重新读 10 GB 权重）。
 * 起服务的命令示例（与 sd-cli 同一套权重，端口 1234）：
 *
 *   sd-server.exe --diffusion-model ... --llm ... --llm_vision ... --vae ... ^
 *     --listen-ip 127.0.0.1 --listen-port 1234 --mmap
 *
 * 端点：POST {baseUrl}/sdapi/v1/txt2img（有 init_image 时走 /sdapi/v1/img2img）
 * 返回：{ images: [base64...] }，图片会落盘到 outputDir，与 sd-cli 的产物走同一套下游（记录/发送）。
 */
import fs from 'node:fs';
import path from 'node:path';

import { resolveDimensions } from '../sizes.js';
import { uniqueOutputPath } from './sd-cli.js';

function randomSeed() {
  return Math.floor(Math.random() * 2147483000) + 1;
}

export function buildTxt2imgBody(cfg, job) {
  const body = {
    prompt: job.prompt,
    negative_prompt: job.negative || '',
    width: job.width,
    height: job.height,
    steps: job.steps,
    cfg_scale: job.cfgScale,
    seed: job.seed,
    batch_size: 1,
    n_iter: 1,
  };
  if (job.initImage) {
    body.init_images = [fs.readFileSync(job.initImage).toString('base64')];
    body.denoising_strength = job.denoisingStrength ?? 0.6;
  }
  if (cfg.model) body.override_settings = { sd_model_checkpoint: cfg.model };
  return body;
}

async function postJson(url, body, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* 非 JSON（服务端 502 之类） */ }
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}：${text.slice(0, 300)}`);
      err.code = 'HTTP_ERROR';
      throw err;
    }
    return json ?? { raw: text.slice(0, 500) };
  } catch (error) {
    if (error?.name === 'AbortError') {
      const err = new Error(`请求超时（${timeoutMs} ms）：${url}`);
      err.code = 'TIMEOUT';
      throw err;
    }
    if (error?.code === 'HTTP_ERROR') throw error;
    const err = new Error(`连不上 ${url}：${error?.message ?? error}`);
    err.code = 'UNREACHABLE';
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** 服务是否可达（GET /sdapi/v1/options 或根路径）。 */
export async function probe(cfg) {
  const url = String(cfg.baseUrl || '').replace(/\/+$/, '');
  if (!url) return { reachable: false, error: '未配置 baseUrl' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3000);
  try {
    const res = await fetch(`${url}/sdapi/v1/options`, { signal: controller.signal });
    return { reachable: res.ok, status: res.status, url };
  } catch (error) {
    return { reachable: false, url, error: String(error?.message ?? error) };
  } finally {
    clearTimeout(timer);
  }
}

export async function generate(cfg, input = {}) {
  const startedAt = Date.now();
  const prompt = String(input.prompt ?? '').trim();
  if (!prompt) {
    const err = new Error('prompt 不能为空');
    err.code = 'MISSING_PROMPT';
    throw err;
  }
  const baseUrl = String(cfg.baseUrl || '').replace(/\/+$/, '');
  if (!baseUrl) {
    const err = new Error('sd-server provider 缺少 baseUrl（例如 http://127.0.0.1:1234）');
    err.code = 'ENV_MISSING';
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
  const steps = Math.min(cfg.limits.maxSteps, Math.max(cfg.limits.minSteps, Math.round(Number(input.steps ?? cfg.defaults.steps) || cfg.defaults.steps)));
  const cfgScale = Math.min(cfg.limits.maxCfg, Math.max(cfg.limits.minCfg, Number(input.cfgScale ?? cfg.defaults.cfgScale) || cfg.defaults.cfgScale));
  const seed = Number.isFinite(Number(input.seed)) ? Math.trunc(Number(input.seed)) : (cfg.defaults.randomizeSeed ? randomSeed() : 42);

  let initImage = null;
  if (input.initImage) {
    initImage = path.resolve(String(input.initImage));
    if (!fs.existsSync(initImage)) {
      const err = new Error(`参考图不存在：${initImage}`);
      err.code = 'INIT_IMAGE_MISSING';
      throw err;
    }
  }

  const endpoint = initImage ? '/sdapi/v1/img2img' : '/sdapi/v1/txt2img';
  const body = buildTxt2imgBody(cfg, {
    prompt, negative: input.negative, width: dim.width, height: dim.height,
    steps, cfgScale, seed, initImage,
  });

  let json;
  try {
    json = await postJson(`${baseUrl}${endpoint}`, body, cfg.timeoutMs ?? cfg.limits.timeoutMs);
  } catch (error) {
    return {
      ok: false,
      provider: 'sd-server',
      error: String(error?.message ?? error),
      elapsedMs: Date.now() - startedAt,
      prompt,
      ...dim,
    };
  }

  const images = Array.isArray(json?.images) ? json.images : [];
  if (!images.length) {
    return {
      ok: false,
      provider: 'sd-server',
      error: '服务端没有返回图片（images 为空）',
      raw: JSON.stringify(json).slice(0, 800),
      elapsedMs: Date.now() - startedAt,
      prompt,
      ...dim,
    };
  }

  const b64 = String(images[0]).replace(/^data:image\/\w+;base64,/, '');
  const buffer = Buffer.from(b64, 'base64');
  const file = uniqueOutputPath(cfg.outputDir, 'sdserver_image');
  fs.writeFileSync(file, buffer);

  return {
    ok: true,
    provider: 'sd-server',
    file,
    bytes: buffer.length,
    width: dim.width,
    height: dim.height,
    size: dim.size,
    ratio: dim.ratio,
    steps,
    cfgScale,
    seed,
    prompt,
    negative: input.negative ?? '',
    initImage,
    elapsedMs: Date.now() - startedAt,
    queuedMs: 0,
    createdAt: new Date().toISOString(),
    notes: dim.notes,
    endpoint,
  };
}
