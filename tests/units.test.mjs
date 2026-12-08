import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveDimensions, align64, RATIOS } from '../src/sizes.js';
import { loadConfig, validateConfig, buildProviderView } from '../src/config.js';
import { buildArgs, modelStatus } from '../src/providers/sd-cli.js';
import { buildTxt2imgBody } from '../src/providers/sd-server.js';
import { mapSizeForModel, buildRequestBody } from '../src/providers/openai.js';
import { resolveDelivery } from '../src/deliver/index.js';
import { buildPayload } from '../src/deliver/webhook.js';
import { parseSessionKey, assertAllowed } from '../src/deliver/qq-onebot.js';
import { appendRecord, listRecords, findRecord, prune } from '../src/gallery.js';

// ── 尺寸 ────────────────────────────────────────────────────────────────
test('尺寸：1:1 / 1K = 1024×1024', () => {
  const d = resolveDimensions({ size: '1K', ratio: '1:1' });
  assert.equal(d.width, 1024);
  assert.equal(d.height, 1024);
  assert.equal(d.ratio, '1:1');
});

test('尺寸：比例按底边推导并 64 对齐', () => {
  const wide = resolveDimensions({ size: '1K', ratio: '16:9' });
  assert.equal(wide.width, 1024);
  assert.equal(wide.height, 576);
  const tall = resolveDimensions({ size: '1K', ratio: '9:16' });
  assert.equal(tall.width, 576);
  assert.equal(tall.height, 1024);
  const cine = resolveDimensions({ size: '1K', ratio: '21:9' });
  assert.equal(cine.width, 1024);
  assert.equal(cine.height % 64, 0);
});

test('尺寸：2K 档', () => {
  const d = resolveDimensions({ size: '2K', ratio: '1:1' });
  assert.equal(d.width, 2048);
  assert.equal(d.height, 2048);
});

test('尺寸：显式宽高会对齐 64 并给出提示', () => {
  const d = resolveDimensions({ width: 1280, height: 720 });
  assert.equal(d.width, 1280);
  assert.equal(d.height, 704);
  assert.equal(d.ratio, '自定义宽高');
  assert.ok(d.notes.some((n) => n.includes('64 对齐')));
});

test('尺寸：超出范围被夹到 [256, 4096]', () => {
  const d = resolveDimensions({ width: 8000, height: 100 });
  assert.equal(d.width, 4096);
  assert.equal(d.height, 256);
});

test('尺寸：未知比例回落 1:1 并留 note', () => {
  const d = resolveDimensions({ size: '1K', ratio: '5:4' });
  assert.equal(d.ratio, '1:1');
  assert.ok(d.notes.some((n) => n.includes('未知比例')));
});

test('align64 边界', () => {
  assert.equal(align64(1024), 1024);
  assert.equal(align64(700), 704);
  assert.equal(align64(10), 64);
  assert.equal(Object.keys(RATIOS).length >= 8, true);
});

// ── 配置：默认口径与通用化 ────────────────────────────────────────────────
test('配置：默认 provider/delivery 就是本机现有这套', () => {
  const cfg = loadConfig({ env: {} });
  assert.equal(cfg.providerName, 'sd-cli');
  assert.equal(cfg.deliveryName, 'qq-onebot');
  assert.equal(cfg.providerType, 'sd-cli');
  assert.equal(cfg.defaults.steps, 8);
  assert.equal(cfg.defaults.ratio, '1:1');
  assert.equal(cfg.defaults.cfgScale, 1.5, 'CFG 1 画面发软，默认应是 1.5');
  assert.equal(cfg.mmap, true);
  assert.equal(cfg.offloadToCpu, true);
  assert.equal(cfg.backend, 'cuda0');
  assert.ok(cfg.outputDir.includes('output'));
  assert.ok(cfg.cliPath.includes('sd-cli.exe'));
  assert.ok(cfg.modelsDir.includes('models'));
  assert.equal(Object.keys(cfg.models).length, 4);
});

test('配置：范围裁剪与深合并', () => {
  const cfg = validateConfig({ defaults: { steps: 999 }, limits: { timeoutMs: 1, maxSide: 999999 } });
  assert.equal(cfg.defaults.steps, 8);
  assert.equal(cfg.limits.timeoutMs, 30000);
  assert.equal(cfg.limits.maxSide, 4096);
});

test('配置：环境变量可切换 provider 与根目录', () => {
  const root = path.join(os.tmpdir(), 'pic-env-root');
  const cfg = loadConfig({ env: { PICTURE_PROVIDER: 'openai', PICTURE_IMAGE_ROOT: root, PICTURE_BACKEND: 'cpu' } });
  assert.equal(cfg.providerName, 'openai');
  assert.equal(cfg.providerType, 'openai');
  // provider 配置里是原样写入的 env 值；镜像到顶层的路径会被 resolve
  assert.equal(cfg.providers['sd-cli'].imageAiRoot, root);
  assert.equal(cfg.providers['sd-cli'].backend, 'cpu');
  const back = buildProviderView(cfg, 'sd-cli');
  assert.equal(back.imageAiRoot, path.resolve(root));
  assert.equal(back.backend, 'cpu');
});

test('配置：未知 provider 回落并留 warning', () => {
  const cfg = validateConfig({ provider: 'nope' });
  assert.notEqual(cfg.providerName, 'nope');
  assert.ok(cfg.providers[cfg.providerName]);
  assert.ok(cfg.warnings.some((w) => w.includes('nope')));
});

test('配置：未知 delivery 回落到 local', () => {
  const cfg = validateConfig({ delivery: 'carrier-pigeon' });
  assert.equal(cfg.deliveryName, 'local');
  assert.ok(cfg.warnings.some((w) => w.includes('carrier-pigeon')));
});

test('配置：provider type 不支持时被忽略', () => {
  const cfg = validateConfig({ providers: { weird: { type: 'midjourney' } } });
  assert.equal(cfg.providers.weird, undefined);
  assert.ok(cfg.warnings.some((w) => w.includes('midjourney')));
});

test('配置：buildProviderView 切到非 sd-cli provider 用全局输出目录', () => {
  const shared = path.join(os.tmpdir(), 'pic-shared-out');
  const cfg = validateConfig({ outputDir: shared });
  const view = buildProviderView(cfg, 'openai');
  assert.equal(view.providerType, 'openai');
  assert.equal(view.providerName, 'openai');
  assert.equal(view.outputDir, path.resolve(shared));
  assert.equal(view.baseUrl, 'https://api.openai.com/v1');
  // 原 cfg 不应被污染
  assert.equal(cfg.providerType, 'sd-cli');
  assert.throws(() => buildProviderView(cfg, 'nope'), /没有名为/);
});

// ── provider: sd-cli ───────────────────────────────────────────────────
test('sd-cli argv：提示词走 --prompt-file，带 --mmap 与 --offload-to-cpu', () => {
  const cfg = validateConfig({});
  const args = buildArgs(cfg, {
    steps: 8, cfgScale: 1, width: 1024, height: 1024, seed: 7,
    promptFile: 'C:\\tmp\\p.txt', negativeFile: 'C:\\tmp\\n.txt',
    initImage: 'C:\\tmp\\ref.png', outputFile: 'C:\\tmp\\out.png',
  });
  assert.ok(args.includes('--prompt-file'));
  assert.ok(!args.includes('--prompt'));
  assert.ok(args.includes('--negative-prompt-file'));
  assert.ok(args.includes('-r'));
  assert.ok(args.includes('--offload-to-cpu'));
  assert.ok(args.includes('--mmap'), 'mmap 是性能命门，必须默认带上');
  assert.equal(args[args.indexOf('--steps') + 1], '8');
  assert.equal(args[args.indexOf('--seed') + 1], '7');
});

test('sd-cli argv：mmap=false 时不带 --mmap（只在排障时关）', () => {
  const cfg = validateConfig({ providers: { 'sd-cli': { type: 'sd-cli', mmap: false } } });
  const args = buildArgs(cfg, { steps: 8, cfgScale: 1, width: 1024, height: 1024, seed: 1, promptFile: 'p', outputFile: 'o' });
  assert.ok(!args.includes('--mmap'));
});

test('sd-cli：缺目录时把缺失文件全列出来', () => {
  const nope = path.join(os.tmpdir(), 'pic-definitely-not-here');
  const cfg = validateConfig({ providers: { 'sd-cli': { type: 'sd-cli', imageAiRoot: nope } } });
  const status = modelStatus(cfg);
  assert.equal(status.cli.exists, false);
  assert.ok(status.missing.length >= 5);
});

test('sd-cli：默认权重文件名可被 config 覆盖', () => {
  const cfg = validateConfig({
    providers: { 'sd-cli': { type: 'sd-cli', models: { diffusion: 'my-model.gguf' } } },
  });
  assert.equal(cfg.models.diffusion, 'my-model.gguf');
  assert.ok(cfg.models.llm.endsWith('.gguf'));
});

// ── provider: sd-server ────────────────────────────────────────────────
test('sd-server：txt2img 请求体字段', () => {
  const body = buildTxt2imgBody({}, { prompt: 'cat', negative: 'blur', width: 1024, height: 1024, steps: 8, cfgScale: 1, seed: 42 });
  assert.equal(body.prompt, 'cat');
  assert.equal(body.negative_prompt, 'blur');
  assert.equal(body.width, 1024);
  assert.equal(body.steps, 8);
  assert.equal(body.seed, 42);
  assert.equal(body.batch_size, 1);
  assert.equal(body.init_images, undefined);
});

test('sd-server：有 init_image 时走 img2img 请求体', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pic-sdsrv-'));
  const ref = path.join(dir, 'ref.png');
  fs.writeFileSync(ref, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  const body = buildTxt2imgBody({}, { prompt: 'edit', width: 512, height: 512, steps: 4, cfgScale: 1, seed: 1, initImage: ref });
  assert.equal(body.init_images.length, 1);
  assert.ok(body.denoising_strength > 0);
});

// ── provider: openai ───────────────────────────────────────────────────
test('openai：尺寸映射（1:1 / 横 / 竖）', () => {
  assert.equal(mapSizeForModel('gpt-image-1', { width: 1024, height: 1024 }), '1024x1024');
  assert.equal(mapSizeForModel('gpt-image-1', { width: 1216, height: 704 }), '1536x1024');
  assert.equal(mapSizeForModel('gpt-image-1', { width: 576, height: 1024 }), '1024x1536');
  assert.equal(mapSizeForModel('dall-e-3', { width: 1024, height: 576 }), '1792x1024');
  assert.equal(mapSizeForModel('some-local-model', { width: 1024, height: 1024 }), null);
});

test('openai：请求体按配置决定 size / quality / response_format', () => {
  const body = buildRequestBody({ model: 'gpt-image-1', quality: 'auto', responseFormat: '' }, { prompt: 'x', size: '1024x1024' });
  assert.equal(body.model, 'gpt-image-1');
  assert.equal(body.size, '1024x1024');
  assert.equal(body.n, 1);
  assert.equal(body.response_format, undefined, 'gpt-image 系列不传 response_format');

  const withFormat = buildRequestBody({ model: 'dall-e-3', quality: 'default', responseFormat: 'b64_json' }, { prompt: 'y', size: '1792x1024' });
  assert.equal(withFormat.response_format, 'b64_json');
  assert.equal(withFormat.quality, undefined);
});

// ── delivery ───────────────────────────────────────────────────────────
test('delivery：注册表能解析 local / qq-onebot / webhook，未知就抛', () => {
  const cfg = validateConfig({});
  assert.equal(resolveDelivery(cfg, 'local').type, 'local');
  assert.equal(resolveDelivery(cfg, 'qq-onebot').type, 'qq-onebot');
  assert.equal(resolveDelivery(cfg, 'webhook').type, 'webhook');
  assert.equal(resolveDelivery(cfg, undefined).id, cfg.deliveryName);
  assert.throws(() => resolveDelivery(cfg, 'pigeon'), /没有名为/);
});

test('delivery:webhook 请求体：base64 可关、mime 正确', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pic-wh-'));
  const file = path.join(dir, 'a.png');
  fs.writeFileSync(file, Buffer.alloc(2048, 1));
  const withB64 = buildPayload({ includeBase64: true }, { file, caption: 'hi', target: 'room-1', meta: { seed: 1 } });
  assert.equal(withB64.event, 'picture');
  assert.equal(withB64.file, 'a.png');
  assert.equal(withB64.mime, 'image/png');
  assert.equal(withB64.caption, 'hi');
  assert.equal(withB64.target, 'room-1');
  assert.ok(withB64.base64.length > 100);

  const noB64 = buildPayload({ includeBase64: false }, { file });
  assert.equal(noB64.base64, undefined);
});

test('delivery:qq 会话标识解析与白名单', () => {
  assert.deepEqual(parseSessionKey('group:705836702'), { kind: 'group', id: '705836702' });
  assert.deepEqual(parseSessionKey('private:2077884862'), { kind: 'private', id: '2077884862' });
  assert.deepEqual(parseSessionKey('group_1124064910'), { kind: 'group', id: '1124064910' });
  assert.throws(() => parseSessionKey('705836702'), /格式不对/);

  const dc = { allowGroups: ['705836702'], allowPrivate: ['2077884862'], httpUrl: 'http://127.0.0.1:3000' };
  assert.ok(assertAllowed(dc, { kind: 'group', id: '705836702' }));
  assert.throws(() => assertAllowed(dc, { kind: 'group', id: '999' }), /不在白名单/);
  assert.throws(() => assertAllowed(dc, { kind: 'private', id: '123' }), /不在白名单/);
});

// ── gallery ────────────────────────────────────────────────────────────
test('gallery：追加 / 倒序读 / 按名查找 / 截断', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pic-gal-'));
  const outDir = path.join(dir, 'out');
  const fileOf = (i) => path.join(outDir, `img_${i}.png`);
  for (let i = 0; i < 5; i += 1) {
    appendRecord({ ts: Date.now() + i, file: fileOf(i), width: 1024, height: 1024, prompt: `p${i}`, provider: 'sd-cli' }, dir);
  }
  const recent = listRecords({ limit: 3, dataDir: dir });
  assert.equal(recent.length, 3);
  assert.equal(recent[0].prompt, 'p4');

  assert.equal(findRecord('img_2', dir).prompt, 'p2');
  assert.equal(findRecord(fileOf(3), dir).prompt, 'p3');
  assert.equal(findRecord('img_3.png', dir).prompt, 'p3');
  assert.equal(findRecord('nope', dir), null);

  const pruned = prune(dir, 2);
  assert.equal(pruned.pruned, 3);
  assert.equal(listRecords({ limit: 10, dataDir: dir }).length, 2);
});
