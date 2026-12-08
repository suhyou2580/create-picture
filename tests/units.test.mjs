import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { resolveDimensions, align64, RATIOS } from '../src/sizes.js';
import { loadConfig, validateConfig } from '../src/config.js';
import { buildArgs, modelStatus } from '../src/engine.js';
import { appendRecord, listRecords, findRecord, prune } from '../src/gallery.js';
import { parseSessionKey, assertAllowed } from '../src/qq-send.js';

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

test('配置：默认值可用且路径已解析', () => {
  const cfg = loadConfig({ env: {} });
  assert.equal(cfg.backend, 'cuda0');
  assert.equal(cfg.defaults.steps, 8);
  assert.equal(cfg.mmap, true);
  assert.equal(cfg.offloadToCpu, true);
  assert.ok(path.isAbsolute(cfg.outputDir));
  assert.ok(cfg.cliPath.endsWith('sd-cli.exe'));
  assert.ok(cfg.modelsDir.endsWith('models'));
});

test('配置：范围裁剪与深合并', () => {
  const cfg = validateConfig({ defaults: { steps: 999 }, limits: { timeoutMs: 1, maxSide: 999999 } });
  assert.equal(cfg.defaults.steps, 8);
  assert.equal(cfg.limits.timeoutMs, 30000);
  assert.equal(cfg.limits.maxSide, 4096);
});

test('配置：环境变量可覆盖根目录', () => {
  const cfg = loadConfig({ env: { PICTURE_IMAGE_ROOT: 'C:\\elsewhere', PICTURE_BACKEND: 'cpu' } });
  assert.equal(cfg.imageAiRoot, 'C:\\elsewhere');
  assert.equal(cfg.backend, 'cpu');
  assert.ok(cfg.outputDir.startsWith('C:\\elsewhere'));
});

test('argv：提示词走 --prompt-file，绝不走 --prompt（中文 ANSI 坑）', () => {
  const cfg = validateConfig({});
  const args = buildArgs(cfg, {
    steps: 4, cfgScale: 1, width: 1024, height: 1024, seed: 7,
    promptFile: 'C:\\tmp\\p.txt', negativeFile: 'C:\\tmp\\n.txt',
    initImage: 'C:\\tmp\\ref.png', outputFile: 'C:\\tmp\\out.png',
  });
  assert.ok(args.includes('--prompt-file'));
  assert.ok(!args.includes('--prompt'));
  assert.ok(args.includes('--negative-prompt-file'));
  assert.ok(args.includes('-r'));
  assert.ok(args.includes('--offload-to-cpu'));
  assert.ok(args.includes('--mmap'), 'mmap 是性能命门，必须默认带上');
  assert.equal(args[args.indexOf('--steps') + 1], '4');
  assert.equal(args[args.indexOf('--seed') + 1], '7');
});

test('argv：mmap=false 时不带 --mmap（只在排障时关）', () => {
  const cfg = validateConfig({ mmap: false });
  const args = buildArgs(cfg, { steps: 8, cfgScale: 1, width: 1024, height: 1024, seed: 1, promptFile: 'p', outputFile: 'o' });
  assert.ok(!args.includes('--mmap'));
});

test('argv：offloadToCpu=false 时不带 --offload-to-cpu', () => {
  const cfg = validateConfig({ offloadToCpu: false });
  const args = buildArgs(cfg, { steps: 4, cfgScale: 1, width: 512, height: 512, seed: 1, promptFile: 'p', outputFile: 'o' });
  assert.ok(!args.includes('--offload-to-cpu'));
});

test('modelStatus：缺目录时把缺失文件全列出来', () => {
  const cfg = validateConfig({ imageAiRoot: 'C:\\definitely\\not\\here' });
  const status = modelStatus(cfg);
  assert.equal(status.cli.exists, false);
  assert.ok(status.missing.length >= 5);
});

test('gallery：追加 / 倒序读 / 按名查找 / 截断', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pic-gal-'));
  for (let i = 0; i < 5; i += 1) {
    appendRecord({ ts: Date.now() + i, file: `D:\\out\\img_${i}.png`, width: 1024, height: 1024, prompt: `p${i}` }, dir);
  }
  const recent = listRecords({ limit: 3, dataDir: dir });
  assert.equal(recent.length, 3);
  assert.equal(recent[0].prompt, 'p4');

  const found = findRecord('img_2', dir);
  assert.equal(found.prompt, 'p2');
  const foundFull = findRecord('D:\\out\\img_3.png', dir);
  assert.equal(foundFull.prompt, 'p3');
  assert.equal(findRecord('nope', dir), null);

  const pruned = prune(dir, 2);
  assert.equal(pruned.pruned, 3);
  assert.equal(listRecords({ limit: 10, dataDir: dir }).length, 2);
});

test('qq：会话 key 解析', () => {
  assert.deepEqual(parseSessionKey('group:705836702'), { kind: 'group', id: '705836702' });
  assert.deepEqual(parseSessionKey('private:2077884862'), { kind: 'private', id: '2077884862' });
  assert.deepEqual(parseSessionKey('group_1124064910'), { kind: 'group', id: '1124064910' });
  assert.throws(() => parseSessionKey('705836702'), /格式不对/);
  assert.throws(() => parseSessionKey('group:abc'), /格式不对/);
});

test('qq：白名单之外的会话拒发', () => {
  const cfg = validateConfig({ qq: { allowGroups: ['705836702'], allowPrivate: ['2077884862'] } });
  assert.ok(assertAllowed(cfg, { kind: 'group', id: '705836702' }));
  assert.throws(() => assertAllowed(cfg, { kind: 'group', id: '999' }), /不在 bot 白名单/);
  assert.throws(() => assertAllowed(cfg, { kind: 'private', id: '123' }), /不在 bot 白名单/);
});
