/**
 * 路径解析：插件根 / 数据目录。
 *
 * 「create picture」目录名带空格，任何拼 URL 的地方都必须走 pathToFileURL，
 * 不要手写 file:/// + 路径字符串（空格会被当成 URL 分隔符）。
 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = path.join(PLUGIN_ROOT, 'data');
export const CONFIG_FILE = path.join(PLUGIN_ROOT, 'config.json');

export function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  return DATA_DIR;
}

/** 把任意路径变成可被 import() 的 URL（Windows 盘符 + 空格都安全）。 */
export function fileUrl(p) {
  return new URL(`file:///${path.resolve(p).replace(/\\/g, '/').replace(/ /g, '%20')}`).href;
}
