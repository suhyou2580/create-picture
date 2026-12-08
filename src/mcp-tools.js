/**
 * MCP 工具层：picture_generate / picture_send / picture_list / picture_status。
 *
 * 挂到既有的 `snowluma-host` MCP server 上（不是新开 server）：
 * QQ 会话有执行期工具白名单（见 qq-bridge/plugins/qq-agent-presets/qq-tool-restrict.mjs），
 * 只放行 mcp__snowluma__ / mcp__snowluma-host__ / mcp__pc-browser__ / mcp__web-search-safe__
 * 这几个命名空间，新开 serverName 会被拒。所以本插件按 video-understanding 的同一套做法
 * 追加注册（scripts/integrate-bridge.mjs 打补丁，注释包围，可整段撤）。
 *
 * 工具描述是"agent 学会用它"的唯一入口——写清楚：什么时候用、参数默认值、
 * 单张多久、失败怎么读、发图走哪个工具。别指望它记得住 README。
 */
import fs from 'node:fs';
import path from 'node:path';

import { loadConfig } from './config.js';
import { generate, modelStatus, currentLock, probeWebui } from './engine.js';
import { resolveDimensions, describeDimensions } from './sizes.js';
import { appendRecord, listRecords, findRecord, prune } from './gallery.js';
import { sendImage, probeGateway } from './qq-send.js';

function ok(payload, extraContent = []) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }, ...extraContent],
  };
}

function fail(code, message, extra = {}) {
  return {
    content: [{ type: 'text', text: JSON.stringify({ ok: false, error: code, message, ...extra }, null, 2) }],
    isError: true,
  };
}

function readImageContent(file) {
  try {
    const buf = fs.readFileSync(file);
    return { type: 'image', data: buf.toString('base64'), mimeType: 'image/png' };
  } catch {
    return null;
  }
}

export const pictureToolSpecs = [
  {
    name: 'picture_generate',
    description:
      '用本机绘画模型画一张图（ImageAITurboU 里的 Qwen-Image-2.1-Turbo-Uncensored，通过 stable-diffusion.cpp 跑；与网页端同一个后端，网页端没开也能画）。'
      + 'prompt 中文英文都行，直接描述画面：主体 + 动作 + 场景 + 光线 + 风格，越具体越好（"雨夜便利店门口的橘猫，霓虹反光，电影感"）。'
      + '默认 1024×1024、8 步、CFG 1、开 CPU 卸载——这是本机定好的默认档，直接按默认画就行，别自己改步数（8 步以内够用；调更大只是变慢）。'
      + '默认比例 1:1；要别的比例传 ratio（16:9 / 9:16 / 4:3 / 3:4 / 3:2 / 2:3 / 21:9），要精确像素传 width/height（256~4096，自动按 64 对齐）。'
      + '单张约 90 秒（1024×1024 / 8 步实测；连续画第二张更快，权重走内存映射不用重新读盘），同一时间只能画一张：正在画的时候再调会排队等，别连续重复提交。'
      + '改图/参考图：把本地图片绝对路径传给 init_image 走参考图模式。'
      + '要直接把图发进当前 QQ 会话，把会话 key 传给 send_to（就是 qq_send_message 用的那个 key，如 group:705836702）——省一次工具调用。'
      + 'see=true 会把生成的图一并返回给你看（多花 token，只有需要判断画面质量/描述画面时才用，否则不用）。'
      + '返回里有 file（绝对路径）、seed、elapsed_seconds；失败时看 error/message，环境类失败先调 picture_status。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '画面描述（必填）。中文可直接写；越具体越好，别只写一两个词。' },
        negative: { type: 'string', description: '负向提示词（可选）：不想出现的元素，如 "文字, 水印, 变形的手"' },
        size: { type: 'string', enum: ['1K', '2K', '4K'], description: '尺寸档，默认 1K（=1024 底边）。2K/4K 显著更慢更吃显存，一般用不到。' },
        ratio: { type: 'string', enum: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9', '9:21'], description: '画面比例，默认 1:1。竖图用 9:16，横图 16:9，宽银幕 21:9。' },
        width: { type: 'number', description: '指定宽度（像素，256~4096）。给了它就按它算，会覆盖 size+ratio 推导。' },
        height: { type: 'number', description: '指定高度（像素，256~4096）。' },
        steps: { type: 'number', description: '采样步数，默认 8（本机口径），上限 8。除非用户明确要求，不要改。' },
        cfg_scale: { type: 'number', description: 'CFG Scale，默认 1（范围 1~5）。Turbo 模型保持 1~2；调高会更"听话"但容易过曝。' },
        seed: { type: 'number', description: '随机种子（整数）。想复现/微调上一张就传上次返回的 seed；不传则随机。' },
        init_image: { type: 'string', description: '参考图/待编辑图片的本地绝对路径（可选）。给了就走参考图模式。' },
        send_to: { type: 'string', description: '发图目标会话 key（可选），如 group:705836702 / private:2077884862。给了就直接发进 QQ。' },
        caption: { type: 'string', description: '发图时先发的一句话（可选，仅 send_to 时有用）。' },
        reply_to_message_id: { type: 'number', description: '引用哪条消息（可选，配合 send_to）。' },
        at_user_id: { type: 'number', description: '要 @ 的群友 QQ 号（可选，配合 send_to）。' },
        see: { type: 'boolean', description: 'true = 把图片内容返回给你看（多花 token）。默认 false。' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'picture_send',
    description:
      '把一张已经生成好的图片发到 QQ 会话（发图这件事有独立工具，因为 qq_send_message 只发文字）。'
      + 'file 传 picture_generate 返回的 file 绝对路径，或只写文件名（如 qwen_image_20261208_214500.png），或写 "last" 表示最近生成的那张。'
      + 'key 是当前会话 key（group:<群号> / private:<QQ号>），必须在 bot 白名单里。'
      + 'caption 会先作为一条独立文字消息发出（真人习惯：先说一句，再甩图），可省略。'
      + '要引用某条消息传 reply_to_message_id；要 @ 人传 at_user_id。'
      + '图片超过 8 MB 会失败——重画时把尺寸降到 1024×1024。',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '图片路径 / 文件名 / "last"（最近生成的一张）' },
        key: { type: 'string', description: '会话 key，如 group:705836702 或 private:2077884862' },
        caption: { type: 'string', description: '图前那句话（可选）' },
        reply_to_message_id: { type: 'number', description: '引用消息 id（可选）' },
        at_user_id: { type: 'number', description: '@ 的群友 QQ 号（可选）' },
      },
      required: ['file', 'key'],
    },
  },
  {
    name: 'picture_list',
    description:
      '查看最近生成过的图片记录：时间、文件名/路径、尺寸、提示词、seed。'
      + '用途：用户说"再发一次刚才那张""把上一张改一下"时，先查这里拿准确路径和 seed，不要凭记忆编文件名。',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: '返回几条，默认 8，上限 50' },
      },
    },
  },
  {
    name: 'picture_status',
    description:
      '画图环境自检：sd-cli、四个模型权重、输出目录、采样后端、当前是否有任务在画（排队情况）、网页端是否在跑、QQ 发图通道（网关 + 白名单）。'
      + '画图报错、怀疑模型文件被动过、或者不知道能不能发图时先跑它——它给的是实测结果，不是猜的。',
    inputSchema: {
      type: 'object',
      properties: {
        deep: { type: 'boolean', description: 'true = 额外探测 QQ 网关在线状态（默认 true）' },
      },
    },
  },
];

function resolvePictureFile(cfg, ref) {
  const text = String(ref ?? '').trim();
  if (!text) return null;
  if (text.toLowerCase() === 'last') {
    const last = listRecords({ limit: 1 })[0];
    return last?.file && fs.existsSync(last.file) ? last.file : null;
  }
  const direct = text.includes('\\') || text.includes('/') ? text : null;
  if (direct && fs.existsSync(direct)) return direct;
  const inOutput = text.includes('\\') || text.includes('/') ? null : path.join(cfg.outputDir, text);
  if (inOutput && fs.existsSync(inOutput)) return inOutput;
  const record = findRecord(text);
  if (record?.file && fs.existsSync(record.file)) return record.file;
  return null;
}

function formatGeneratePayload(cfg, result) {
  return {
    ok: true,
    file: result.file,
    file_name: result.file.split(/[\\/]/).pop(),
    size: `${result.width}×${result.height}`,
    ratio: result.ratio,
    seed: result.seed,
    steps: result.steps,
    cfg_scale: result.cfgScale,
    elapsed_seconds: Number((result.elapsedMs / 1000).toFixed(1)),
    queued_seconds: Number(((result.queuedMs ?? 0) / 1000).toFixed(1)),
    prompt: result.prompt,
    negative: result.negative || null,
    init_image: result.initImage,
    notes: result.notes ?? [],
    output_dir: cfg.outputDir,
    hint: '要发进 QQ 就调 picture_send（file 传上面 file 或 file_name）。',
  };
}

async function handleGenerate(cfg, args) {
  const started = Date.now();
  const result = await generate(cfg, {
    prompt: args.prompt,
    negative: args.negative,
    size: args.size,
    ratio: args.ratio,
    width: args.width,
    height: args.height,
    steps: args.steps,
    cfgScale: args.cfg_scale,
    seed: args.seed,
    initImage: args.init_image,
  });

  if (!result.ok) {
    return fail(result.timedOut ? 'timeout' : 'generate_failed', result.error ?? '画图失败', {
      exit_code: result.exitCode,
      log: result.log,
      hint: '先 picture_status 看环境；显存不足可以把 width/height 降到 1024 以内，或把 ratio 改回 1:1 再来。',
    });
  }

  appendRecord({
    ts: Date.now(),
    file: result.file,
    bytes: result.bytes,
    width: result.width,
    height: result.height,
    ratio: result.ratio,
    steps: result.steps,
    cfgScale: result.cfgScale,
    seed: result.seed,
    prompt: result.prompt,
    negative: result.negative ?? '',
    initImage: result.initImage ?? null,
    elapsedMs: result.elapsedMs,
    source: 'mcp',
  });
  prune(undefined, cfg.limits.maxCacheEntries);

  const payload = formatGeneratePayload(cfg, result);
  const content = [];

  if (args.send_to) {
    try {
      const sent = await sendImage(cfg, {
        key: args.send_to,
        file: result.file,
        caption: args.caption,
        replyToMessageId: args.reply_to_message_id,
        atUserId: args.at_user_id,
      });
      payload.sent = { ok: true, kind: sent.kind, id: sent.id, message_id: sent.messageId };
    } catch (error) {
      payload.sent = { ok: false, error: error?.code ?? 'send_failed', message: String(error?.message ?? error) };
      payload.hint = '图画好了但没发出去：图片仍在本地（file 字段），可稍后用 picture_send 重发。';
    }
  }

  if (args.see === true) {
    const image = readImageContent(result.file);
    if (image) content.push(image);
  }

  return ok({ ...payload, total_seconds: Number(((Date.now() - started) / 1000).toFixed(1)) }, content);
}

function buildZodShape(spec, z) {
  const shape = {};
  const required = new Set(spec.inputSchema.required ?? []);
  for (const [key, field] of Object.entries(spec.inputSchema.properties ?? {})) {
    let schema;
    if (field.enum) schema = z.enum(field.enum);
    else if (field.type === 'number' || field.type === 'integer') schema = z.number();
    else if (field.type === 'boolean') schema = z.boolean();
    else if (field.type === 'array') schema = z.array(field.items?.type === 'object' ? z.record(z.any()) : z.string());
    else schema = z.string();
    if (field.description) schema = schema.describe(field.description);
    shape[key] = required.has(key) ? schema : schema.optional();
  }
  return shape;
}

async function invokePictureTool(toolName, args, cfg) {
  const a = args ?? {};
  switch (toolName) {
    case 'picture_generate':
      return handleGenerate(cfg, a);

    case 'picture_send': {
      const file = resolvePictureFile(cfg, a.file);
      if (!file) {
        return fail('file_not_found', `找不到图片：${a.file}。用 picture_list 看有哪些图，或传绝对路径。`, { output_dir: cfg.outputDir });
      }
      try {
        const sent = await sendImage(cfg, {
          key: a.key,
          file,
          caption: a.caption,
          replyToMessageId: a.reply_to_message_id,
          atUserId: a.at_user_id,
        });
        return ok({ ok: true, ...sent, hint: '已经发进会话了，不用再发一遍。' });
      } catch (error) {
        return fail(error?.code ?? 'send_failed', String(error?.message ?? error));
      }
    }

    case 'picture_list': {
      const limit = Math.min(50, Math.max(1, Math.round(Number(a.limit ?? 8) || 8)));
      const records = listRecords({ limit });
      return ok({
        ok: true,
        count: records.length,
        output_dir: cfg.outputDir,
        pictures: records.map((r) => ({
          time: new Date(r.ts ?? Date.parse(r.createdAt ?? Date.now())).toLocaleString('zh-CN', { hour12: false }),
          file_name: String(r.file ?? '').split(/[\\/]/).pop(),
          file: r.file,
          size: r.width && r.height ? `${r.width}×${r.height}` : null,
          ratio: r.ratio ?? null,
          seed: r.seed ?? null,
          prompt: r.prompt ?? null,
          exists: r.file ? fs.existsSync(r.file) : false,
        })),
      });
    }

    case 'picture_status': {
      const status = modelStatus(cfg);
      const lock = currentLock(cfg);
      const webui = await probeWebui(cfg);
      const gateway = a.deep === false ? { skipped: true } : await probeGateway(cfg);
      return ok({
        ok: status.missing.length === 0 && status.cli.exists,
        plugin: { root: cfg.pluginRoot, backend: cfg.backend, offload_to_cpu: cfg.offloadToCpu },
        cli: status.cli,
        models_dir: status.modelsDir,
        models: status.models.map((m) => ({ role: m.role, name: m.name, exists: m.exists, mb: Math.round(m.bytes / 1048576) })),
        missing: status.missing,
        output_dir: cfg.outputDir,
        defaults: {
          ...cfg.defaults,
          resolution: describeDimensions(resolveDimensions({ size: cfg.defaults.size, ratio: cfg.defaults.ratio, minSide: cfg.limits.minSide, maxSide: cfg.limits.maxSide })),
        },
        busy: lock,
        webui: webui.enabled ? { url: webui.url, reachable: webui.reachable, status: webui.status ?? null } : { enabled: false },
        qq_send: gateway,
        hint: status.missing.length ? '缺文件就别画了：先补齐模型/CLI（见 README 的安装目录约定）。' : '环境齐全，可以直接 picture_generate。',
      });
    }

    default:
      return fail('unknown_tool', `未知工具：${toolName}`);
  }
}

/**
 * 注册到宿主的 MCP server。
 * @param {object} server McpServer（需有 .tool(name, description, shape, handler)）
 * @param {{ z: object, prefix?: string, config?: object }} options
 */
export function registerPictureTools(server, options = {}) {
  const { z, prefix = '', config } = options;
  if (!z) throw new Error('registerPictureTools 需要宿主传入 zod（options.z）');
  const cfg = loadConfig({ override: config ?? {} });
  const registered = [];
  const failed = [];
  for (const spec of pictureToolSpecs) {
    const toolName = `${prefix}${spec.name}`;
    try {
      server.tool(toolName, spec.description, buildZodShape(spec, z), async (args) => invokePictureTool(spec.name, args, cfg));
      registered.push(toolName);
    } catch (error) {
      failed.push({ name: toolName, message: String(error?.message ?? error) });
    }
  }
  return { registered, failed };
}

export { invokePictureTool };
