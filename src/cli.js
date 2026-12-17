#!/usr/bin/env node
/**
 * 命令行入口（给人和给脚本用；agent 走 MCP 工具，不走这里）。
 *
 * 例：
 *   node src/cli.js --status
 *   node src/cli.js --prompt "雨夜便利店门口的橘猫，霓虹反光" --ratio 16:9
 *   node src/cli.js --prompt "..." --provider openai --size 1K
 *   node src/cli.js --prompt "..." --target group:705836702 --caption "画好了"
 *   node src/cli.js --list
 *   node src/cli.js --send-only last --target private:2077884862 --delivery qq-onebot
 */
import path from 'node:path';
import fs from 'node:fs';

import { loadConfig } from './config.js';
import { generateImage, describeProviders } from './providers/index.js';
import { deliverImage, describeDeliveries } from './deliver/index.js';
import { listRecords, appendRecord, findRecord } from './gallery.js';
import { resolveDimensions, describeDimensions } from './sizes.js';

function parseArgs(argv) {
  const out = { _: [] };
  const takesValue = new Set([
    'prompt', 'negative', 'ratio', 'size', 'width', 'height', 'steps', 'cfg', 'seed', 'init',
    'target', 'send-to', 'delivery', 'provider', 'caption', 'list', 'reply-to-message-id',
    'at-user-id', 'file', 'send-only',
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) { out._.push(token); continue; }
    const key = token.slice(2);
    if (takesValue.has(key)) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else { out[key] = next; i += 1; }
    } else {
      out[key] = true;
    }
  }
  return out;
}

function usage() {
  return [
    'create picture —— 通用画图工具（provider × delivery）',
    '',
    '用法：',
    '  node src/cli.js --prompt "画面描述" [选项]',
    '  node src/cli.js --status                       环境与 provider/delivery 自检',
    '  node src/cli.js --list [N]                     最近生成记录',
    '  node src/cli.js --send-only <file|last> --target <target>',
    '',
    '选项：',
    '  --prompt <text>        画面描述（必填，中文英文都行）',
    '  --negative <text>      负向提示词',
    '  --ratio <r>            1:1 | 16:9 | 9:16 | 4:3 | 3:4 | 3:2 | 2:3 | 21:9 | 9:21',
    '  --size <s>             1K | 2K | 4K（默认 1K）',
    '  --width/--height <n>   精确像素（256~4096，自动 64 对齐）',
    '  --steps <n>            采样步数（默认 8，上限 8）',
    '  --cfg <n>              CFG Scale（默认 1）',
    '  --seed <n>             随机种子（复现上一张用）',
    '  --init <path>          参考图绝对路径（编辑模式）',
    '  --provider <id>        临时换后端：sd-cli | sd-server | openai（或 config 里自定义的 id）',
    '  --target <target>      画完直接投递（qq-onebot: group:<群号> / private:<QQ号>）',
    '  --delivery <id>        临时换投递通道：qq-onebot | webhook | local',
    '  --caption <text>       投递前那句话',
    '  --json                 只输出 JSON（给脚本用）',
  ].join('\n');
}

async function statusReport(cfg) {
  const providers = await describeProviders(cfg);
  const deliveries = await describeDeliveries(cfg);
  return {
    ok: Boolean(providers.find((p) => p.active)?.ok),
    plugin_root: cfg.pluginRoot,
    provider: cfg.providerName,
    delivery: cfg.deliveryName,
    providers,
    deliveries,
    defaults: {
      ...cfg.defaults,
      resolution: describeDimensions(resolveDimensions({
        size: cfg.defaults.size,
        ratio: cfg.defaults.ratio,
        minSide: cfg.limits.minSide,
        maxSide: cfg.limits.maxSide,
      })),
    },
    limits: cfg.limits,
    output_dir: cfg.outputDir,
    warnings: cfg.warnings ?? [],
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cfg = loadConfig();

  if (args.version || args.v) {
    let v = '0.0.0';
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(cfg.pluginRoot, 'package.json'), 'utf8'));
      v = pkg.version ?? v;
    } catch { /* 读不到就用兜底版本号 */ }
    console.log(`create-picture-mcp ${v}  (${cfg.providerName} / ${cfg.deliveryName})`);
    return 0;
  }

  if (args.help || args.h) { console.log(usage()); return 0; }

  if (args.status || args.doctor) {
    const report = await statusReport(cfg);
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  }

  if (args.list !== undefined) {
    const limit = Math.min(50, Math.max(1, Number(args.list === true ? 10 : args.list) || 10));
    const records = listRecords({ limit });
    for (const r of records) {
      const name = String(r.file ?? '').split(/[\\/]/).pop();
      console.log(`${new Date(r.ts ?? Date.now()).toLocaleString('zh-CN', { hour12: false })}  ${name}  ${r.width ?? '?'}×${r.height ?? '?'}  ${r.provider ?? '?'}  seed=${r.seed ?? '?'}  ${r.prompt ?? ''}`);
    }
    if (!records.length) console.log('（还没有生成记录）');
    return 0;
  }

  if (args['send-only']) {
    const ref = args['send-only'] === true ? args.file : args['send-only'];
    const record = ref === 'last' ? listRecords({ limit: 1 })[0] : findRecord(String(ref ?? ''));
    const file = ref === 'last'
      ? record?.file
      : (record?.file ?? path.resolve(String(ref)));
    if (!file) { console.error('找不到图片：' + ref); return 1; }
    const target = args.target ?? args['send-to'];
    if (!target || target === true) { console.error('缺少 --target <target>'); return 1; }
    const sent = await deliverImage(cfg, {
      target: String(target),
      file,
      caption: typeof args.caption === 'string' ? args.caption : undefined,
      replyToMessageId: args['reply-to-message-id'],
      atUserId: args['at-user-id'],
    }, typeof args.delivery === 'string' ? args.delivery : undefined);
    console.log(JSON.stringify(sent, null, 2));
    return 0;
  }

  if (!args.prompt || args.prompt === true) {
    console.error(usage());
    return 2;
  }

  const result = await generateImage(cfg, {
    prompt: String(args.prompt),
    negative: typeof args.negative === 'string' ? args.negative : undefined,
    ratio: typeof args.ratio === 'string' ? args.ratio : undefined,
    size: typeof args.size === 'string' ? args.size : undefined,
    width: args.width !== undefined ? Number(args.width) : undefined,
    height: args.height !== undefined ? Number(args.height) : undefined,
    steps: args.steps !== undefined ? Number(args.steps) : undefined,
    cfgScale: args.cfg !== undefined ? Number(args.cfg) : undefined,
    seed: args.seed !== undefined ? Number(args.seed) : undefined,
    initImage: typeof args.init === 'string' ? args.init : undefined,
  }, typeof args.provider === 'string' ? args.provider : undefined);

  if (!result.ok) {
    console.error(JSON.stringify({ ok: false, provider: result.provider, error: result.error, exit_code: result.exitCode, log: result.log }, null, 2));
    return 1;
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
    provider: result.provider,
    prompt: result.prompt,
    negative: result.negative ?? '',
    initImage: result.initImage ?? null,
    elapsedMs: result.elapsedMs,
    source: 'cli',
  });

  const payload = {
    ok: true,
    file: result.file,
    provider: result.provider,
    width: result.width,
    height: result.height,
    ratio: result.ratio,
    seed: result.seed,
    steps: result.steps,
    cfg_scale: result.cfgScale,
    elapsed_seconds: Number((result.elapsedMs / 1000).toFixed(1)),
    prompt: result.prompt,
    notes: result.notes ?? [],
  };

  const target = args.target ?? args['send-to'];
  if (target && target !== true) {
    try {
      payload.delivered = await deliverImage(cfg, {
        target: String(target),
        file: result.file,
        caption: typeof args.caption === 'string' ? args.caption : undefined,
        replyToMessageId: args['reply-to-message-id'],
        atUserId: args['at-user-id'],
      }, typeof args.delivery === 'string' ? args.delivery : undefined);
    } catch (error) {
      payload.delivered = { ok: false, message: String(error?.message ?? error) };
    }
  }

  console.log(args.json ? JSON.stringify(payload) : JSON.stringify(payload, null, 2));
  return 0;
}

main().then((code) => { process.exitCode = code; }).catch((error) => {
  console.error(String(error?.stack ?? error));
  process.exitCode = 1;
});
