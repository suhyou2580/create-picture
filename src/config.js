/**
 * 配置加载：默认值 → config.json → 环境变量。**与 agent、与绘图后端解耦**。
 *
 * 三个正交概念（改任何一个都不用动代码）：
 *   - provider：图从哪来（sd-cli 本地二进制 / sd-server A1111 兼容 HTTP / openai 兼容 images API）
 *   - delivery：图发到哪（qq-onebot / webhook / local 只落盘）
 *   - 其余：尺寸、步数、超时、队列
 *
 * 默认值是"本机现在这套"（sd-cli + ImageAITurboU + QQ OneBot），所以老配置不用改；
 * 换机器/换模型只改 config.json 里的 providers/deliveries，再切 provider / delivery 两个名字。
 *
 * 兼容设计：loadConfig 会把**当前 provider** 的字段镜像到 cfg 顶层（cliPath/modelsDir/backend/
 * mmap/offloadToCpu/outputDir…）。provider 实现只认这些字段，不必关心自己在 cfg.providers 里叫什么。
 */
import fs from 'node:fs';
import path from 'node:path';

import { CONFIG_FILE, PLUGIN_ROOT } from './paths.js';

export const PROVIDER_TYPES = ['sd-cli', 'sd-server', 'openai'];
export const DELIVERY_TYPES = ['qq-onebot', 'webhook', 'local'];

// 全局产物目录的基准：applyProviderView 需要一个"不随 provider 抖动"的值（sd-cli 会把它改成
// <imageAiRoot>/output，其它 provider 用这里的全局值）。
const VIEW_ROOT = { outputDir: '' };

export const DEFAULT_CONFIG = {
  enabled: true,

  // ── 图从哪来 ────────────────────────────────────────────────────────────
  provider: 'sd-cli',
  providers: {
    // 本地 stable-diffusion.cpp 命令行（最快；一次进程一张图）
    'sd-cli': {
      type: 'sd-cli',
      imageAiRoot: 'D:\\ImageAITurboU',
      outputDir: '', // 空 = <imageAiRoot>/output
      cliRelative: 'stable-diffusion\\sd-cli.exe',
      backend: 'cuda0',
      // **必须开**：不开 mmap 时 gguf 走逐 tensor 同步随机读，10.8 GB 权重要 ~15 分钟
      // （4~11 MB/s）；开了 diffusion 4007 MB 的 200 个 tensor 0.2 秒就位。
      mmap: true,
      // CPU 卸载：参数留 CPU、每步搬去 GPU。8 GB 卡上配合 mmap 才能稳（实测 8 步 91 秒）。
      offloadToCpu: true,
      webuiUrl: 'http://127.0.0.1:7860', // 顺带探测网页端是否在跑（只做展示）
      models: {}, // 覆盖下面的默认权重文件名
    },
    // stable-diffusion.cpp 的常驻 HTTP 服务 / 任何 A1111 兼容端点（模型只加载一次）
    'sd-server': {
      type: 'sd-server',
      baseUrl: 'http://127.0.0.1:1234',
      model: '',
      timeoutMs: 1200000,
    },
    // OpenAI 兼容的 images API（官方 / 任何兼容网关：/v1/images/generations）
    openai: {
      type: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: '',
      apiKeyEnv: 'OPENAI_API_KEY',
      model: 'gpt-image-1',
      size: '', // 空 = 按比例自动映射到该模型支持的尺寸
      quality: 'auto',
      responseFormat: '', // 空 = 用模型默认（gpt-image-1 不要传 response_format）
      timeoutMs: 300000,
    },
  },

  // ── 图发到哪 ────────────────────────────────────────────────────────────
  delivery: 'qq-onebot',
  deliveries: {
    // QQ（SnowLuma / OneBot v11 HTTP）：网关地址与 token 从桥接配置同源读取
    'qq-onebot': {
      type: 'qq-onebot',
      bridgeConfigFile: 'D:\\qq-bridge\\config.json',
      httpUrl: '',
      accessToken: '',
      allowGroups: [], // 空 = 用 bridgeConfigFile 里的 allow.groups
      allowPrivate: [],
      maxSendBytes: 8388608,
      captionGapMs: 700,
      requestTimeoutMs: 60000,
    },
    // 任意 HTTP 端点：POST JSON（含 base64 图与元数据），自己去接自己的 agent/机器人都行
    webhook: {
      type: 'webhook',
      url: '',
      token: '',
      tokenEnv: 'PICTURE_WEBHOOK_TOKEN',
      timeoutMs: 60000,
      includeBase64: true,
    },
    // 只落盘：把路径交给调用方自己处理（最通用的"不绑定 agent"模式）
    local: { type: 'local' },
  },

  // ── 生成参数的默认档 ────────────────────────────────────────────────────
  defaults: {
    size: '1K', // 1K / 2K / 4K
    ratio: '1:1',
    steps: 8,
    // 实测（同 seed / 1024×1024 / 8 步）：CFG 1 画面发软、墨镜与毛发糊；1.5 结构与细节都最好；
    // 2.0 起偏插画扁平。CFG>1 要跑 uncond 分支，速度约慢 60%（78s → 126s），值得。
    cfgScale: 1.5,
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
    timeoutMs: 20 * 60 * 1000,
    queueWaitMs: 15 * 60 * 1000,
    maxLogChars: 4000,
  },

  // 非 sd-cli provider 的产物目录（空 = <插件根>/outputs）
  outputDir: '',

  gallery: {
    maxEntries: 2000,
  },
};

function isPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

export function deepMerge(base, patch) {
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

/** 默认权重文件名（相对 models 目录）：与官方 Turbo 量化包一致，换模型只改 config。 */
export function defaultModelFiles() {
  return {
    diffusion: 'Qwen-Image-2.1-Turbo-AD-Q4_K.gguf',
    llm: 'Qwen-Image-2.1-Turbo-Abliterated-Uncensored-AD-Q4_K.gguf',
    llmVision: 'mmproj-Qwen-Image-2.1-Turbo-Abliterated-Uncensored-BF16.gguf',
    vae: 'qwen_image_2.1_vae_bf16.safetensors',
  };
}

export function loadConfig(options = {}) {
  const warnings = [];
  const fileResult = readConfigFile(options.configFile ?? CONFIG_FILE);
  warnings.push(...fileResult.warnings);

  let merged = deepMerge(DEFAULT_CONFIG, options.override ?? {});
  merged = deepMerge(merged, fileResult.config);

  // 环境变量最后覆盖（临时换机器/换后端，不必改文件）
  const env = options.env ?? process.env;
  if (env.PICTURE_PROVIDER) merged.provider = env.PICTURE_PROVIDER;
  if (env.PICTURE_DELIVERY) merged.delivery = env.PICTURE_DELIVERY;
  if (env.PICTURE_IMAGE_ROOT) {
    merged.providers['sd-cli'] = { ...(merged.providers['sd-cli'] ?? {}), imageAiRoot: env.PICTURE_IMAGE_ROOT };
  }
  if (env.PICTURE_OUTPUT_DIR) merged.outputDir = env.PICTURE_OUTPUT_DIR;
  if (env.PICTURE_BACKEND) {
    merged.providers['sd-cli'] = { ...(merged.providers['sd-cli'] ?? {}), backend: env.PICTURE_BACKEND };
  }
  if (env.PICTURE_DISABLED === '1') merged.enabled = false;

  const cfg = validateConfig(merged);
  cfg.warnings = [...warnings, ...(cfg.warnings ?? [])];
  return cfg;
}

export function validateConfig(raw) {
  const cfg = deepMerge(DEFAULT_CONFIG, raw ?? {});
  const warnings = [];

  cfg.enabled = cfg.enabled !== false;

  // ── provider 表 ──
  const providers = {};
  for (const [id, value] of Object.entries(cfg.providers ?? {})) {
    if (!isPlainObject(value)) continue;
    const type = String(value.type ?? '').trim();
    if (!PROVIDER_TYPES.includes(type)) {
      warnings.push(`provider "${id}" 的 type="${type}" 不支持（可选：${PROVIDER_TYPES.join(' / ')}），已忽略`);
      continue;
    }
    providers[id] = { ...value, id, type };
  }
  if (!Object.keys(providers).length) {
    warnings.push('没有任何可用 provider，已回落到默认 sd-cli 配置');
    providers['sd-cli'] = { ...DEFAULT_CONFIG.providers['sd-cli'], id: 'sd-cli', type: 'sd-cli' };
  }
  cfg.providers = providers;
  if (!providers[cfg.provider]) {
    const fallback = Object.keys(providers)[0];
    warnings.push(`provider "${cfg.provider}" 不存在，已改用 "${fallback}"`);
    cfg.provider = fallback;
  }

  // ── delivery 表 ──
  const deliveries = {};
  for (const [id, value] of Object.entries(cfg.deliveries ?? {})) {
    if (!isPlainObject(value)) continue;
    const type = String(value.type ?? '').trim();
    if (!DELIVERY_TYPES.includes(type)) {
      warnings.push(`delivery "${id}" 的 type="${type}" 不支持（可选：${DELIVERY_TYPES.join(' / ')}），已忽略`);
      continue;
    }
    deliveries[id] = { ...value, id, type };
  }
  if (!Object.keys(deliveries).length) {
    deliveries.local = { ...DEFAULT_CONFIG.deliveries.local, id: 'local', type: 'local' };
  }
  cfg.deliveries = deliveries;
  if (!deliveries[cfg.delivery]) {
    const fallback = deliveries.local ? 'local' : Object.keys(deliveries)[0];
    warnings.push(`delivery "${cfg.delivery}" 不存在，已改用 "${fallback}"`);
    cfg.delivery = fallback;
  }

  // ── 默认档与限制 ──
  cfg.defaults.size = ['1K', '2K', '4K'].includes(String(cfg.defaults.size)) ? String(cfg.defaults.size) : '1K';
  cfg.defaults.ratio = String(cfg.defaults.ratio || '1:1');
  cfg.limits.minSide = clampInt(cfg.limits.minSide, 64, 2048, 256);
  cfg.limits.maxSide = clampInt(cfg.limits.maxSide, 512, 4096, 4096);
  cfg.limits.minSteps = clampInt(cfg.limits.minSteps, 1, 8, 1);
  cfg.limits.maxSteps = clampInt(cfg.limits.maxSteps, 1, 8, 8);
  cfg.limits.minCfg = clampNum(cfg.limits.minCfg, 0.5, 5, 1);
  cfg.limits.maxCfg = clampNum(cfg.limits.maxCfg, 1, 20, 5);
  cfg.limits.maxPromptChars = clampInt(cfg.limits.maxPromptChars, 100, 8000, 1500);
  cfg.limits.timeoutMs = clampInt(cfg.limits.timeoutMs, 30000, 7200000, 1200000);
  cfg.limits.queueWaitMs = clampInt(cfg.limits.queueWaitMs, 5000, 7200000, 900000);
  cfg.limits.maxLogChars = clampInt(cfg.limits.maxLogChars, 500, 20000, 4000);
  cfg.defaults.steps = clampInt(cfg.defaults.steps, cfg.limits.minSteps, cfg.limits.maxSteps, 8);
  cfg.defaults.cfgScale = clampNum(cfg.defaults.cfgScale, cfg.limits.minCfg, cfg.limits.maxCfg, 1);
  cfg.defaults.randomizeSeed = cfg.defaults.randomizeSeed !== false;

  cfg.gallery = cfg.gallery ?? {};
  cfg.gallery.maxEntries = clampInt(cfg.gallery.maxEntries, 50, 100000, 2000);

  cfg.pluginRoot = PLUGIN_ROOT;
  cfg.warnings = warnings;
  cfg.providerName = cfg.provider;
  cfg.deliveryName = cfg.delivery;
  // 全局产物目录（非 sd-cli provider 用它；sd-cli 默认仍落在 <imageAiRoot>/output）
  VIEW_ROOT.outputDir = path.resolve(
    cfg.outputDir && String(cfg.outputDir).trim()
      ? String(cfg.outputDir)
      : path.join(PLUGIN_ROOT, 'outputs'),
  );
  cfg.globalOutputDir = VIEW_ROOT.outputDir;

  // 顶层镜像 + 输出目录（provider 视图片见 buildProviderView）
  applyProviderView(cfg, cfg.providers[cfg.provider]);
  return cfg;
}

/** provider 的字段镜像到 cfg 顶层（sd-cli 会覆盖输出目录与模型路径，其它只换通用字段）。 */
function applyProviderView(cfg, provider) {
  const p = provider ?? {};
  const globalOutputDir = cfg.globalOutputDir || VIEW_ROOT.outputDir || path.join(PLUGIN_ROOT, 'outputs');
  cfg.activeProvider = p;
  cfg.providerType = p.type ?? 'sd-cli';
  cfg.outputDir = globalOutputDir;

  if (p.type === 'sd-cli') {
    cfg.imageAiRoot = path.resolve(String(p.imageAiRoot || DEFAULT_CONFIG.providers['sd-cli'].imageAiRoot));
    cfg.outputDir = path.resolve(
      p.outputDir && String(p.outputDir).trim()
        ? String(p.outputDir)
        : path.join(cfg.imageAiRoot, 'output'),
    );
    cfg.cliPath = path.resolve(path.join(cfg.imageAiRoot, String(p.cliRelative || DEFAULT_CONFIG.providers['sd-cli'].cliRelative)));
    cfg.modelsDir = path.resolve(path.join(cfg.imageAiRoot, 'models'));
    cfg.backend = String(p.backend || 'cuda0').trim() || 'cuda0';
    cfg.mmap = p.mmap !== false;
    cfg.offloadToCpu = p.offloadToCpu !== false;
    cfg.models = { ...defaultModelFiles(), ...(isPlainObject(p.models) ? p.models : {}) };
    cfg.webuiUrl = String(p.webuiUrl ?? DEFAULT_CONFIG.providers['sd-cli'].webuiUrl ?? '').trim();
    cfg.webuiProbeTimeoutMs = 2500;
  } else if (p.type === 'sd-server') {
    cfg.baseUrl = String(p.baseUrl ?? '').trim();
    cfg.model = String(p.model ?? '').trim();
    cfg.timeoutMs = clampInt(p.timeoutMs, 10000, 7200000, cfg.limits.timeoutMs);
  } else if (p.type === 'openai') {
    cfg.baseUrl = String(p.baseUrl ?? '').trim();
    cfg.model = String(p.model ?? '').trim();
    cfg.size = String(p.size ?? '').trim();
    cfg.quality = String(p.quality ?? '').trim();
    cfg.responseFormat = String(p.responseFormat ?? '').trim();
    cfg.timeoutMs = clampInt(p.timeoutMs, 10000, 7200000, 300000);
  }
  return cfg;
}

/**
 * 任意 provider 的视图（picture_generate 的 provider 参数用）。
 * 返回一个"像 cfg 一样"的对象：provider 实现从里面读 outputDir/defaults/limits/…
 */
export function buildProviderView(cfg, providerId) {
  const id = String(providerId ?? '').trim();
  const provider = cfg.providers?.[id];
  if (!provider) {
    const err = new Error(`没有名为 "${id}" 的 provider（可用：${Object.keys(cfg.providers ?? {}).join(' / ')}）`);
    err.code = 'UNKNOWN_PROVIDER';
    throw err;
  }
  if (provider.type === cfg.providerType) return { ...cfg, providerName: id, activeProvider: provider };

  const view = { ...cfg, providerName: id, activeProvider: provider, providerType: provider.type };
  applyProviderView(view, provider);
  view.providerName = id;
  return view;
}
