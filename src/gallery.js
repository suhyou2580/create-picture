/**
 * 生成记录（data/gallery.jsonl）：一图一行，永不覆盖。
 *
 * 为什么要有它：agent 的上下文会被压缩，它记不住"上次画的那张猫在哪"。
 * 文件路径 + 提示词落盘之后，"再发一次那张图""把刚才那张改一下尺寸"才有依据。
 * 记录只追加；超过 limits.maxCacheEntries 行时截断最旧的（用临时文件重写，避免半截文件）。
 */
import fs from 'node:fs';
import path from 'node:path';

import { DATA_DIR, ensureDataDir } from './paths.js';

export function galleryFile(dataDir = DATA_DIR) {
  return path.join(dataDir, 'gallery.jsonl');
}

export function appendRecord(record, dataDir = DATA_DIR) {
  ensureDataDir();
  const file = galleryFile(dataDir);
  fs.appendFileSync(file, JSON.stringify(record) + '\n', 'utf8');
  return record;
}

function readLines(file, maxBytes = 4 * 1024 * 1024) {
  try {
    const stat = fs.statSync(file);
    if (stat.size > maxBytes) {
      // 大文件只读尾部：记录是有序追加的，尾部就是最近的
      const fd = fs.openSync(file, 'r');
      try {
        const buf = Buffer.alloc(maxBytes);
        fs.readSync(fd, buf, 0, maxBytes, stat.size - maxBytes);
        return buf.toString('utf8').split('\n').slice(1);
      } finally {
        fs.closeSync(fd);
      }
    }
    return fs.readFileSync(file, 'utf8').split('\n');
  } catch {
    return [];
  }
}

export function listRecords({ limit = 10, dataDir = DATA_DIR } = {}) {
  const lines = readLines(galleryFile(dataDir)).filter((line) => line.trim());
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < limit; i -= 1) {
    try {
      out.push(JSON.parse(lines[i]));
    } catch {
      /* 坏行跳过：追加写可能被中断，不能因为一行坏掉整份记录不可用 */
    }
  }
  return out;
}

/** 按完整路径、文件名、或文件名去掉扩展名找一张图（供 picture_send 使用）。 */
export function findRecord(ref, dataDir = DATA_DIR) {
  if (!ref) return null;
  const wanted = String(ref).trim();
  const base = path.basename(wanted);
  const stem = base.replace(/\.[^.]+$/, '');
  const records = listRecords({ limit: 200, dataDir });
  for (const record of records) {
    if (!record?.file) continue;
    if (record.file === wanted) return record;
    const recordBase = path.basename(record.file);
    if (recordBase === base) return record;
    if (recordBase.replace(/\.[^.]+$/, '') === stem) return record;
  }
  return null;
}

export function prune(dataDir = DATA_DIR, maxEntries = 2000) {
  const file = galleryFile(dataDir);
  let lines;
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim());
  } catch {
    return { pruned: 0, kept: 0 };
  }
  if (lines.length <= maxEntries) return { pruned: 0, kept: lines.length };
  const kept = lines.slice(lines.length - maxEntries);
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, kept.join('\n') + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return { pruned: lines.length - kept.length, kept: kept.length };
}
