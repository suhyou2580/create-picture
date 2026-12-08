/**
 * provider: sd-cli —— 本地 stable-diffusion.cpp 命令行（`sd-cli.exe`）。
 *
 * 这是默认 provider，也是性能最好的一条路：进程内直接采样，不经过任何 HTTP 层。
 * 与 `START-WEBUI.bat` 那个 Gradio 网页端**共用同一个后端**（网页端只是 UI 壳），
 * 所以网页端关着也能画。
 *
 * 三条硬规矩（都是实测踩出来的）：
 * 1) **串行**。一次采样要吃掉 5~11 GB 权重，两个进程同时跑必 OOM。进程内用 Promise 链排队，
 *    跨进程用 data/generate.lock（MCP 进程和 CLI 可能同时被调），僵死锁按超时回收。
 * 2) **提示词走文件不走 argv**。Windows 上 C++ 程序的 main() 拿到的是 ANSI 代码页，
 *    中文提示词经 argv 会变 GBK 字节，模型侧按 UTF-8 解就是乱码。--prompt-file 是 UTF-8 直读。
 * 3) **产物必须校验**。sd-cli 可能 0 退出码但没写文件（显存不足时常见），不校验就会
 *    把一次"什么都没生成"当成功报出去。
 *
 * 另外 `--mmap` 是性能命门（见 config.js 的注释）：同一台机器，不开 15 分钟、开了秒级。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { DATA_DIR, ensureDataDir } from '../paths.js';
import { resolveDimensions } from '../sizes.js';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomSeed() {
  return Math.floor(Math.random() * 2147483000) + 1;
}

export function lockFile(dataDir = DATA_DIR) {
  return path.join(dataDir, 'generate.lock');
}

function tmpDir() {
  const dir = path.join(ensureDataDir(), 'tmp');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function readLock(file) {
  try {
    let text = fs.readFileSync(file, 'utf8');
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM = 进程存在但无权限（Windows 上少见）；ESRCH = 已退出
    return error?.code === 'EPERM';
  }
}

/** 当前锁状态（给 status 工具用；不抢锁）。 */
export function currentLock(cfg) {
  const file = lockFile();
  const info = readLock(file);
  if (!info) return { busy: false };
  const staleAfter = Number(cfg?.limits?.timeoutMs ?? 1200000) + 120000;
  const stale = !pidAlive(Number(info.pid)) || Date.now() - Number(info.startedAt ?? 0) > staleAfter;
  return {
    busy: !stale,
    stale,
    pid: info.pid ?? null,
    startedAt: info.startedAt ? new Date(info.startedAt).toISOString() : null,
    waitedMs: info.startedAt ? Date.now() - info.startedAt : null,
    prompt: typeof info.prompt === 'string' ? info.prompt.slice(0, 120) : null,
  };
}

async function acquireLock(cfg, meta) {
  const file = lockFile();
  ensureDataDir();
  const deadline = Date.now() + cfg.limits.queueWaitMs;
  let waited = 0;
  for (;;) {
    try {
      fs.writeFileSync(file, JSON.stringify({ ...meta, pid: process.pid, startedAt: Date.now() }), { encoding: 'utf8', flag: 'wx' });
      return { waitedMs: waited, release() { try { fs.unlinkSync(file); } catch { /* 可能已被回收 */ } } };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const info = readLock(file);
      const staleAfter = cfg.limits.timeoutMs + 120000;
      const stale = !info || !pidAlive(Number(info.pid)) || Date.now() - Number(info.startedAt ?? 0) > staleAfter;
      if (stale) {
        try { fs.unlinkSync(file); } catch { /* 别人抢先回收了 */ }
        continue;
      }
      if (Date.now() > deadline) {
        const err = new Error(`画图排队超时：已有任务在生成（pid ${info.pid}，已跑 ${Math.round((Date.now() - Number(info.startedAt ?? 0)) / 1000)} 秒）。等它结束再试，或调大 limits.queueWaitMs。`);
        err.code = 'QUEUE_BUSY';
        err.lock = info;
        throw err;
      }
      await sleep(1500);
      waited += 1500;
    }
  }
}

export function modelStatus(cfg) {
  const names = cfg.models ?? {};
  const cliExists = fs.existsSync(cfg.cliPath);
  const models = Object.entries(names).map(([role, name]) => {
    const file = path.join(cfg.modelsDir, name);
    let exists = false;
    let bytes = 0;
    try {
      const stat = fs.statSync(file);
      exists = stat.isFile();
      bytes = stat.size;
    } catch { /* 缺失 */ }
    return { role, name, file, exists, bytes };
  });
  return {
    cli: { path: cfg.cliPath, exists: cliExists },
    modelsDir: cfg.modelsDir,
    outputDir: cfg.outputDir,
    models,
    missing: [
      ...(cliExists ? [] : [cfg.cliPath]),
      ...models.filter((m) => !m.exists).map((m) => m.file),
    ],
  };
}

/** 校验产物：存在、非零、PNG 魔数。 */
function inspectOutput(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size < 1024) return { ok: false, reason: `输出文件异常（${stat.size} 字节）` };
    const fd = fs.openSync(file, 'r');
    let head;
    try {
      head = Buffer.alloc(8);
      fs.readSync(fd, head, 0, 8, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (!head.equals(PNG_MAGIC)) return { ok: false, reason: '输出不是 PNG（魔数不匹配）' };
    return { ok: true, bytes: stat.size };
  } catch (error) {
    return { ok: false, reason: `输出文件不存在：${error?.message ?? error}` };
  }
}

export function buildArgs(cfg, job) {
  const names = cfg.models ?? {};
  const args = [
    cfg.cliPath,
    '--diffusion-model', names.diffusion,
    '--llm', names.llm,
    '--llm_vision', names.llmVision,
    '--vae', names.vae,
    '--backend', cfg.backend,
    '--steps', String(job.steps),
    '--cfg-scale', String(job.cfgScale),
    '--width', String(job.width),
    '--height', String(job.height),
    '--seed', String(job.seed),
    '--prompt-file', job.promptFile,
    '--output', job.outputFile,
  ];
  if (job.negativeFile) args.push('--negative-prompt-file', job.negativeFile);
  if (job.initImage) args.push('-r', job.initImage);
  // --mmap 是本 provider 的性能命门：不开时 gguf 逐 tensor 同步随机读，10.8 GB 权重
  // 要 15 分钟（4~11 MB/s）；开了 diffusion 4007 MB 的 200 个 tensor 0.2 秒就位。
  if (cfg.mmap !== false) args.push('--mmap');
  if (cfg.offloadToCpu) args.push('--offload-to-cpu');
  return args;
}

function timestampName(prefix = 'qwen_image') {
  const d = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `${prefix}_${stamp}`;
}

export function uniqueOutputPath(outputDir, prefix = 'qwen_image') {
  fs.mkdirSync(outputDir, { recursive: true });
  const stem = timestampName(prefix);
  let candidate = path.join(outputDir, `${stem}.png`);
  let i = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(outputDir, `${stem}_${i}.png`);
    i += 1;
  }
  return candidate;
}

/**
 * 出一张图。
 * @param {object} cfg  已校验配置（loadConfig 的结果；sd-cli 用到的字段已镜像到顶层）
 * @param {{ prompt: string, negative?: string, size?: string, ratio?: string,
 *           width?: number, height?: number, steps?: number, cfgScale?: number,
 *           seed?: number, initImage?: string, tag?: string }} input
 */
export async function generate(cfg, input = {}, hooks = {}) {
  const startedAt = Date.now();
  const prompt = String(input.prompt ?? '').trim();
  if (!prompt) {
    const err = new Error('prompt 不能为空：至少要写清楚画什么（主体 + 场景）');
    err.code = 'MISSING_PROMPT';
    throw err;
  }
  if (prompt.length > cfg.limits.maxPromptChars) {
    const err = new Error(`prompt 太长（${prompt.length} 字，上限 ${cfg.limits.maxPromptChars}）。精简主体/风格描述，别堆形容词。`);
    err.code = 'PROMPT_TOO_LONG';
    throw err;
  }

  const status = modelStatus(cfg);
  if (status.missing.length > 0) {
    const err = new Error('画图环境不完整，缺少：\n' + status.missing.join('\n'));
    err.code = 'ENV_MISSING';
    err.missing = status.missing;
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

  const outputFile = uniqueOutputPath(cfg.outputDir, input.tag ? `qwen_${String(input.tag).replace(/[^\w-]+/g, '')}` : 'qwen_image');
  const work = tmpDir();
  const stamp = `${Date.now()}_${process.pid}`;
  const promptFile = path.join(work, `prompt_${stamp}.txt`);
  const negativeFile = input.negative && String(input.negative).trim() ? path.join(work, `negative_${stamp}.txt`) : null;
  // UTF-8 无 BOM：sd-cli 按字节喂 tokenizer，BOM 会被当成正文
  fs.writeFileSync(promptFile, prompt, 'utf8');
  if (negativeFile) fs.writeFileSync(negativeFile, String(input.negative).trim(), 'utf8');

  const lock = await acquireLock(cfg, { prompt, output: outputFile });
  let child = null;
  let timedOut = false;
  try {
    const args = buildArgs(cfg, {
      steps, cfgScale, width: dim.width, height: dim.height, seed,
      promptFile, negativeFile, initImage, outputFile,
    });
    const result = await new Promise((resolve) => {
      const chunks = [];
      const push = (buf) => {
        chunks.push(buf);
        // 只留尾部，长时间生成的日志不能无限增长
        const total = chunks.reduce((n, c) => n + c.length, 0);
        if (total > 200_000) chunks.splice(0, chunks.length - 20);
      };
      child = spawn(args[0], args.slice(1), { cwd: cfg.modelsDir, windowsHide: true });
      child.stdout.on('data', push);
      child.stderr.on('data', push);
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      }, cfg.limits.timeoutMs);
      child.on('error', (error) => {
        clearTimeout(timer);
        resolve({ code: -1, log: `spawn 失败：${error?.message ?? error}` });
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ code, log: Buffer.concat(chunks).toString('utf8') });
      });
    });

    const logTail = result.log.slice(-cfg.limits.maxLogChars);
    const inspected = inspectOutput(outputFile);
    const elapsedMs = Date.now() - startedAt;
    const record = {
      ok: inspected.ok && !timedOut && result.code === 0,
      provider: cfg.providerName ?? 'sd-cli',
      file: outputFile,
      bytes: inspected.bytes ?? 0,
      width: dim.width,
      height: dim.height,
      size: dim.size,
      ratio: dim.ratio,
      steps,
      cfgScale,
      seed,
      prompt,
      negative: negativeFile ? String(input.negative).trim() : '',
      initImage,
      backend: cfg.backend,
      offloadToCpu: cfg.offloadToCpu,
      mmap: cfg.mmap !== false,
      elapsedMs,
      queuedMs: lock.waitedMs,
      exitCode: result.code,
      timedOut,
      createdAt: new Date().toISOString(),
      notes: dim.notes,
    };
    if (!record.ok) {
      record.error = timedOut
        ? `生成超时（>${Math.round(cfg.limits.timeoutMs / 1000)} 秒），进程已被结束`
        : (inspected.ok ? `生成进程退出码 ${result.code}，产物已写出但可能不完整` : inspected.reason);
      record.log = logTail;
      if (fs.existsSync(outputFile) && !inspected.ok) {
        try { fs.unlinkSync(outputFile); } catch { /* 留着也无害 */ }
      }
      return record;
    }
    record.log = logTail.slice(-1500);
    return record;
  } finally {
    try { fs.unlinkSync(promptFile); } catch { /* 已删 */ }
    if (negativeFile) { try { fs.unlinkSync(negativeFile); } catch { /* 已删 */ } }
    lock.release();
    if (child && !child.killed) {
      // 常规路径下 close 已经发生过；这里只兜底杀掉残留（例如上层 await 被中断）
      try { child.kill(); } catch { /* 已退出 */ }
    }
    hooks.onEnd?.(Date.now() - startedAt);
  }
}

/** 附带探测：本地 Gradio 网页端是否在跑（只做展示，不影响生成）。 */
export async function probeWebui(cfg) {
  const url = cfg.webuiUrl;
  if (!url) return { enabled: false, reachable: false };
  const timeoutMs = cfg.webuiProbeTimeoutMs ?? 2500;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(String(url).replace(/\/+$/, '') + '/', { signal: controller.signal });
    return { enabled: true, reachable: res.ok, status: res.status, url };
  } catch (error) {
    return { enabled: true, reachable: false, url, error: String(error?.message ?? error) };
  } finally {
    clearTimeout(timer);
  }
}
