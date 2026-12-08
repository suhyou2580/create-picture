/**
 * MCP 工具层：picture_generate / picture_send / picture_list / picture_status。
 *
 * 与 agent 无关：这是标准 MCP server 工具，任何 MCP 客户端都能接
 * （DSH / Claude Desktop / Cursor / Cline / 自己写的 host）。
 * 两种接法见 README：
 *   ① 独立 server：`node bin/create-picture-mcp.mjs`（serverName 自定义）
 *   ② 挂到既有 server 上：`registerPictureTools(server, { z })`（QQ 桥接走这条，
 *      因为 QQ 会话有执行期工具白名单，只放行既有命名空间）
 *
 * 与模型无关：provider 由配置决定（sd-cli / sd-server / openai 兼容），
 * 每次调用还能用 `provider` 参数临时切换。
 */
import fs from 'node:fs';
import path from 'node:path';

import { loadConfig, PROVIDER_TYPES, DELIVERY_TYPES } from './config.js';
import { generateImage, describeProviders } from './providers/index.js';
import { deliverImage, describeDeliveries } from './deliver/index.js';
import { resolveDimensions, describeDimensions } from './sizes.js';
import { appendRecord, listRecords, findRecord, prune } from './gallery.js';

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
    const ext = path.extname(file).toLowerCase();
    const mimeType = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : 'image/png';
    return { type: 'image', data: buf.toString('base64'), mimeType };
  } catch {
    return null;
  }
}

const TARGET_DESC = '投递目标。qq-onebot 里是会话标识 group:<群号> / private:<QQ号>；webhook 里会作为 target 字段原样带上；local 忽略。';

export const pictureToolSpecs = [
  {
    name: 'picture_generate',
    description:
      '画一张图。默认 provider 是本机 stable-diffusion.cpp（sd-cli，Qwen-Image 系列权重），也可以按配置切到 sd-server（A1111 兼容 HTTP）或 openai 兼容 images API；想临时换后端传 provider。'
      + 'prompt 中文英文都行，直接描述画面：主体 + 动作 + 场景 + 光线 + 风格，越具体越好（"雨夜便利店门口的橘猫，霓虹反光，电影感"）。'
      + '默认 1024×1024、8 步、CFG 1.5、比例 1:1（本机默认档）——1024×1024 / 8 步 / CFG 1.5 实测约 126 秒，画面最稳。'
      + '要别的比例传 ratio（16:9 / 9:16 / 4:3 / 3:4 / 3:2 / 2:3 / 21:9），要精确像素传 width/height（256~4096，自动 64 对齐）。'
      + 'sd-cli 后端同一时间只能画一张，正在画时再调会排队等，别连续重复提交。'
      + '改图/参考图：把本地图片绝对路径传给 init_image（sd-cli 走 -r，sd-server 走 img2img）。'
      + '要直接把图投递出去：传 target（qq-onebot 用 group:xxx / private:xxx；也接受旧名 send_to）——省一次工具调用；只想要本地文件就别传。'
      + 'see=true 会把生成的图一并返回给你看（多花 token，只在你需要判断画面时才用）。'
      + '返回里有 file（绝对路径）、provider、seed、elapsed_seconds；失败时看 error/message，环境类失败先调 picture_status。',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '画面描述（必填）。中文可直接写；越具体越好，别只写一两个词。' },
        negative: { type: 'string', description: '负向提示词（可选）：不想出现的元素，如 "文字, 水印, 变形的手"' },
        size: { type: 'string', enum: ['1K', '2K', '4K'], description: '尺寸档，默认 1K（=1024 底边）。2K/4K 显著更慢更吃显存。' },
        ratio: { type: 'string', enum: ['1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9', '9:21'], description: '画面比例，默认 1:1。' },
        width: { type: 'number', description: '指定宽度（256~4096），给了就覆盖 size+ratio 推导。' },
        height: { type: 'number', description: '指定高度（256~4096）。' },
        steps: { type: 'number', description: '采样步数，默认 8（本机口径），上限 8。除非用户明确要求，不要改。' },
        cfg_scale: { type: 'number', description: 'CFG Scale，默认 1.5（范围 1~5）。1 画面发软、2 起偏插画扁平；1.5 最平衡，但比 1 慢约 60%。' },
        seed: { type: 'number', description: '随机种子。想复现/微调上一张就传上次返回的 seed；不传则随机。' },
        init_image: { type: 'string', description: '参考图/待编辑图片的本地绝对路径（可选）。' },
        provider: { type: 'string', enum: PROVIDER_TYPES, description: '临时覆盖 provider（默认用配置里的那个）。' },
        target: { type: 'string', description: `画完直接投递给谁（可选）。${TARGET_DESC}` },
        send_to: { type: 'string', description: 'target 的旧名（QQ 场景常用），两者等价。' },
        delivery: { type: 'string', enum: DELIVERY_TYPES, description: '临时覆盖投递通道（默认用配置里的那个）。' },
        caption: { type: 'string', description: '投递时先发的一句话（可选）。' },
        reply_to_message_id: { type: 'number', description: '引用哪条消息（可选，qq-onebot 用）。' },
        at_user_id: { type: 'number', description: '要 @ 的群友 QQ 号（可选，qq-onebot 用）。' },
        see: { type: 'boolean', description: 'true = 把图片内容返回给你看（多花 token）。默认 false。' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'picture_send',
    description:
      '把一张已经生成好的图片投递出去（发图是独立工具，因为纯文本发送工具发不了图）。'
      + 'file 传 picture_generate 返回的 file 绝对路径，或只写文件名，或 "last" 表示最近生成的那张。'
      + 'target 是投递目标：qq-onebot 用 group:<群号> / private:<QQ号>（必须在白名单里），webhook 会作为字段带上，local 忽略。'
      + 'caption 会先作为一条独立文字发出（真人习惯：先说一句，再甩图）。'
      + '要引用消息传 reply_to_message_id，要 @ 人传 at_user_id。图片超过配置上限（默认 8 MB）会失败——把尺寸降到 1024×1024 重画。',
    inputSchema: {
      type: 'object',
      properties: {
        file: { type: 'string', description: '图片路径 / 文件名 / "last"（最近生成的一张）' },
        target: { type: 'string', description: TARGET_DESC },
        key: { type: 'string', description: 'target 的旧名（QQ 场景常用），两者等价。' },
        delivery: { type: 'string', enum: DELIVERY_TYPES, description: '临时覆盖投递通道。' },
        caption: { type: 'string', description: '图前那句话（可选）' },
        reply_to_message_id: { type: 'number', description: '引用消息 id（可选）' },
        at_user_id: { type: 'number', description: '@ 的群友 QQ 号（可选）' },
      },
      required: ['file'],
    },
  },
  {
    name: 'picture_list',
    description:
      '查看最近生成过的图片记录：时间、文件名/路径、尺寸、provider、提示词、seed。'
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
      '画图环境自检：所有 provider 的健康状态（sd-cli 的模型文件/后端/是否在画、sd-server 是否可达、openai 是否配好 key）、所有 delivery 的状态（QQ 网关 + 白名单 / webhook 地址 / local）、默认尺寸与输出目录。'
      + '画图报错、怀疑模型文件被动过、或者不知道能不能发图时先跑它——给的是实测结果，不是猜的。',
    inputSchema: {
      type: 'object',
      properties: {
        deep: { type: 'boolean', description: 'true = 额外探测各 delivery（如 QQ 网关在线状态），默认 true' },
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
  if (fs.existsSync(text)) return text;
  if (!text.includes('\\') && !text.includes('/')) {
    const inOutput = path.join(cfg.outputDir, text);
    if (fs.existsSync(inOutput)) return inOutput;
  }
  const record = findRecord(text);
  if (record?.file && fs.existsSync(record.file)) return record.file;
  return null;
}

function formatGeneratePayload(cfg, result) {
  return {
    ok: true,
    file: result.file,
    file_name: result.file.split(/[\\/]/).pop(),
    provider: result.provider ?? cfg.providerName,
    size: `${result.width}×${result.height}`,
    ratio: result.ratio,
    seed: result.seed ?? null,
    steps: result.steps ?? null,
    cfg_scale: result.cfgScale ?? null,
    elapsed_seconds: Number((result.elapsedMs / 1000).toFixed(1)),
    queued_seconds: Number(((result.queuedMs ?? 0) / 1000).toFixed(1)),
    prompt: result.prompt,
    negative: result.negative || null,
    init_image: result.initImage ?? null,
    notes: result.notes ?? [],
    output_dir: cfg.outputDir,
    hint: '要投递就调 picture_send（file 传上面 file 或 file_name）；只要文件就不用管。',
  };
}

async function handleGenerate(cfg, args) {
  const started = Date.now();
  const result = await generateImage(cfg, {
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
  }, args.provider);

  if (!result.ok) {
    return fail(result.timedOut ? 'timeout' : 'generate_failed', result.error ?? '画图失败', {
      provider: result.provider ?? cfg.providerName,
      exit_code: result.exitCode ?? null,
      log: result.log,
      hint: '先 picture_status 看环境；显存不足就把 width/height 降到 1024 以内，或把 ratio 改回 1:1 再来。',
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
    provider: result.provider ?? cfg.providerName,
    prompt: result.prompt,
    negative: result.negative ?? '',
    initImage: result.initImage ?? null,
    elapsedMs: result.elapsedMs,
    source: 'mcp',
  });
  prune(undefined, cfg.gallery?.maxEntries ?? 2000);

  const payload = formatGeneratePayload(cfg, result);
  const content = [];

  const target = args.target ?? args.send_to;
  if (target) {
    try {
      const sent = await deliverImage(cfg, {
        target,
        file: result.file,
        caption: args.caption,
        replyToMessageId: args.reply_to_message_id,
        atUserId: args.at_user_id,
        meta: { prompt: result.prompt, seed: result.seed, provider: result.provider },
      }, args.delivery);
      payload.delivered = sent;
    } catch (error) {
      payload.delivered = { ok: false, error: error?.code ?? 'deliver_failed', message: String(error?.message ?? error) };
      payload.hint = '图画好了但没投递成功：图仍在本地（file 字段），可稍后用 picture_send 重发，或把 delivery 换成 local/webhook。';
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
        const sent = await deliverImage(cfg, {
          target: a.target ?? a.key,
          file,
          caption: a.caption,
          replyToMessageId: a.reply_to_message_id,
          atUserId: a.at_user_id,
        }, a.delivery);
        return ok({ ok: true, ...sent, hint: '已经投递出去了，不用再发一遍。' });
      } catch (error) {
        return fail(error?.code ?? 'deliver_failed', String(error?.message ?? error));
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
          provider: r.provider ?? null,
          size: r.width && r.height ? `${r.width}×${r.height}` : null,
          ratio: r.ratio ?? null,
          seed: r.seed ?? null,
          prompt: r.prompt ?? null,
          exists: r.file ? fs.existsSync(r.file) : false,
        })),
      });
    }

    case 'picture_status': {
      const providers = await describeProviders(cfg);
      const deliveries = a.deep === false ? [] : await describeDeliveries(cfg);
      const activeProvider = providers.find((p) => p.active) ?? null;
      const defaults = resolveDimensions({
        size: cfg.defaults.size,
        ratio: cfg.defaults.ratio,
        minSide: cfg.limits.minSide,
        maxSide: cfg.limits.maxSide,
      });
      return ok({
        ok: Boolean(activeProvider?.ok),
        plugin_root: cfg.pluginRoot,
        provider: cfg.providerName,
        provider_type: cfg.providerType,
        delivery: cfg.deliveryName,
        delivery_type: cfg.deliveries?.[cfg.deliveryName]?.type ?? null,
        providers,
        deliveries,
        defaults: {
          ...cfg.defaults,
          resolution: describeDimensions(defaults),
        },
        limits: {
          max_side: cfg.limits.maxSide,
          max_steps: cfg.limits.maxSteps,
          timeout_ms: cfg.limits.timeoutMs,
          queue_wait_ms: cfg.limits.queueWaitMs,
        },
        output_dir: cfg.outputDir,
        warnings: cfg.warnings ?? [],
        hint: activeProvider?.ok
          ? 'provider 可用，可以直接 picture_generate。'
          : '当前 provider 不健康（看 providers[i].missing / probe），先修环境或换 provider。',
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
  return { registered, failed, config: { provider: cfg.providerName, delivery: cfg.deliveryName, warnings: cfg.warnings } };
}

export { invokePictureTool };
