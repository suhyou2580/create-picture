/**
 * 配置加载：默认值 → config.json 覆盖 → 环境变量覆盖。
 *
 * 设计要点：
 * - 默认值直接指向本机既有安装（D:\ImageAITurboU），拷到别的机器只改 config.json 一处；
 * - 所有数值都做范围裁剪，模型传错参数不会把机器拖死（1024 步、4096 以上尺寸都在这里被拍平）；
 * - 不做"自动探测 GPU"，探测失败会让工具的启动路径变成不确定；后端名来自 config，错了在 doctor 里如实报。
 */
import fs from 'node:fs';
import path from 'node:path';

import { CONFIG_FILE, PLUGIN_ROOT } from './paths.js';

export const DEFAULT_CONFIG = {
  enabled: true,
  // ImageAITurboU 根目录（app.py / stable-diffusion / models / output 都在它下面）
  imageAiRoot: 'D:\\ImageAITurboU',
  // 生成结果落盘目录；留空 = <imageAiRoot>\\output（与网页端同一个目录，用户能找到）
  outputDir: '',
  // sd-cli 相对根目录的路径
  cliRelative: 'stable-diffusion\\sd-cli.exe',
  // 采样后端；cuda0 = 第一块 NVIDIA 卡。留空/省略走 auto-fit（sd-cli 自己按显存算分配）
  backend: 'cuda0',
  // **必须开**：实测同一台机器上，不开 mmap 时 gguf 走逐 tensor 的同步随机读，
  // 10.8 GB 权重要 ~15 分钟才加载完（4~11 MB/s）；开 --mmap 后 diffusion 模型
  // 0.2 秒完成、整体从「十几分钟」掉到「一分钟级」。关掉它等于把工具废掉。
  mmap: true,
  // 3 GB 显存以下的机器才需要开：它会把参数留在 CPU、每一步重新搬权重去 GPU，
  // 在 8 GB 卡上反而比 auto-fit 慢一个数量级（实测 4 步要十几分钟）。
  offloadToCpu: true,
  defaults: {
    size: '1K', // 1K / 2K / 4K
    ratio: '1:1',
    steps: 8, // 本机口径（用户指定）：8 步、CFG 1、开 CPU 卸载
    cfgScale: 1,
    randomizeSeed: true,
  },
  limits: {
    minSide: 256,
    maxSide: 4096,
    minSteps: 1,
    maxSteps: 8,
    minCfg: 1,
    maxCfg: 5,
    maxPromptChars: 1500,
    maxCacheEntries: 2000,
    // 单张生成的硬超时（首次冷启动要加载 5.3 GB 的 LLM，留足）
    timeoutMs: 20 * 60 * 1000,
    // 另一张还在画时，最多排队等这么久
    queueWaitMs: 15 * 60 * 1000,
    maxLogChars: 4000,
  },
  webui: {
    // 网页端（app.py / gradio）默认监听 127.0.0.1:7860；只用来做可达性展示
    enabled: true,
    url: 'http://127.0.0.1:7860',
    probeTimeoutMs: 2500,
  },
  qq: {
    // 发图走 SnowLuma 的 OneBot HTTP 接口；配置从桥接的 config.json 读（同源，不重复填 token）
    enabled: true,
    bridgeConfigFile: 'D:\\qq-bridge\\config.json',
    httpUrl: '',
    accessToken: '',
    allowGroups: [],
    allowPrivate: [],
    maxSendBytes: 8 * 1024 * 1024,
    captionGapMs: 700,
    requestTimeoutMs: 60000,
  },
};

function isPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function deepMerge(base, patch) {
  if (!isPlainObject(patch)) return base;
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(out[key])) out[key] = deepMerge(out[key], value);
    else out[key] = value;
  }
  return out;
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function clampNum(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** 读 config.json（缺失/坏 JSON 都不抛：退回默认值并在 warnings 里说明）。 */
export function readConfigFile(file = CONFIG_FILE) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return { config: JSON.parse(text), warnings: [] };
  } catch (error) {
    if (error?.code === 'ENOENT') return { config: {}, warnings: [] };
    return { config: {}, warnings: [`config.json 读取失败，已使用默认配置：${error?.message ?? error}`] };
  }
}

export function loadConfig(options = {}) {
  const warnings = [];
  const fileResult = readConfigFile(options.configFile ?? CONFIG_FILE);
  warnings.push(...fileResult.warnings);

  let merged = deepMerge(DEFAULT_CONFIG, options.override ?? {});
  merged = deepMerge(merged, fileResult.config);

  // 环境变量最后覆盖（便于临时换机器/换目录，不改文件）
  const env = options.env ?? process.env;
  if (env.PICTURE_IMAGE_ROOT) merged.imageAiRoot = env.PICTURE_IMAGE_ROOT;
  if (env.PICTURE_OUTPUT_DIR) merged.outputDir = env.PICTURE_OUTPUT_DIR;
  if (env.PICTURE_BACKEND) merged.backend = env.PICTURE_BACKEND;
  if (env.PICTURE_DISABLED === '1') merged.enabled = false;
  if (env.PICTURE_QQ_DISABLED === '1') merged.qq.enabled = false;

  const cfg = validateConfig(merged);
  cfg.warnings = warnings;
  return cfg;
}

export function validateConfig(raw) {
  const cfg = deepMerge(DEFAULT_CONFIG, raw ?? {});
  const roots = [];
  const pushRoot = (p) => {
    if (typeof p === 'string' && p.trim()) roots.push(path.resolve(p.trim()));
  };
  pushRoot(cfg.imageAiRoot);

  cfg.imageAiRoot = roots[0] ?? DEFAULT_CONFIG.imageAiRoot;
  cfg.outputDir = path.resolve(cfg.outputDir && String(cfg.outputDir).trim() ? String(cfg.outputDir) : path.join(cfg.imageAiRoot, 'output'));
  cfg.cliPath = path.resolve(path.join(cfg.imageAiRoot, String(cfg.cliRelative || DEFAULT_CONFIG.cliRelative)));
  cfg.modelsDir = path.resolve(path.join(cfg.imageAiRoot, 'models'));
  cfg.pluginRoot = PLUGIN_ROOT;

  cfg.enabled = cfg.enabled !== false;
  cfg.offloadToCpu = cfg.offloadToCpu !== false;
  cfg.backend = String(cfg.backend || DEFAULT_CONFIG.backend).trim() || DEFAULT_CONFIG.backend;

  cfg.defaults.size = ['1K', '2K', '4K'].includes(String(cfg.defaults.size)) ? String(cfg.defaults.size) : '1K';
  cfg.defaults.ratio = String(cfg.defaults.ratio || '1:1');
  cfg.defaults.steps = clampInt(cfg.defaults.steps, 1, 8, 4);
  cfg.defaults.cfgScale = clampNum(cfg.defaults.cfgScale, 1, 5, 1);
  cfg.defaults.randomizeSeed = cfg.defaults.randomizeSeed !== false;

  cfg.limits.minSide = clampInt(cfg.limits.minSide, 64, 2048, 256);
  cfg.limits.maxSide = clampInt(cfg.limits.maxSide, 512, 4096, 4096);
  cfg.limits.minSteps = clampInt(cfg.limits.minSteps, 1, 8, 1);
  cfg.limits.maxSteps = clampInt(cfg.limits.maxSteps, 1, 8, 8);
  cfg.limits.maxPromptChars = clampInt(cfg.limits.maxPromptChars, 100, 8000, 1500);
  cfg.limits.timeoutMs = clampInt(cfg.limits.timeoutMs, 30000, 7200000, 1200000);
  cfg.limits.queueWaitMs = clampInt(cfg.limits.queueWaitMs, 5000, 7200000, 900000);
  cfg.limits.maxLogChars = clampInt(cfg.limits.maxLogChars, 500, 20000, 4000);

  cfg.webui.enabled = cfg.webui.enabled !== false;
  cfg.webui.url = String(cfg.webui.url || DEFAULT_CONFIG.webui.url).replace(/\/+$/, '');
  cfg.webui.probeTimeoutMs = clampInt(cfg.webui.probeTimeoutMs, 300, 15000, 2500);

  cfg.qq.enabled = cfg.qq.enabled !== false;
  cfg.qq.maxSendBytes = clampInt(cfg.qq.maxSendBytes, 64 * 1024, 64 * 1024 * 1024, 8 * 1024 * 1024);
  cfg.qq.captionGapMs = clampInt(cfg.qq.captionGapMs, 0, 5000, 700);
  cfg.qq.requestTimeoutMs = clampInt(cfg.qq.requestTimeoutMs, 5000, 300000, 60000);
  return cfg;
}

/** 模型文件名（相对 models 目录）：与 app.py 完全一致，改一处即可。 */
export function modelFiles() {
  return {
    diffusion: 'Qwen-Image-2.1-Turbo-AD-Q4_K.gguf',
    llm: 'Qwen-Image-2.1-Turbo-Abliterated-Uncensored-AD-Q4_K.gguf',
    llmVision: 'mmproj-Qwen-Image-2.1-Turbo-Abliterated-Uncensored-BF16.gguf',
    vae: 'qwen_image_2.1_vae_bf16.safetensors',
  };
}
