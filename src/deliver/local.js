/**
 * delivery: local —— 只落盘，不向任何地方投递。
 *
 * 这是最通用的模式：调用方（agent / 脚本 / 另一个程序）自己从返回里拿 `file` 路径去处理。
 * MCP 客户端在这种模式下收到的就是路径 + 元数据（可选 see=true 时把图内容也带回上下文）。
 */
import fs from 'node:fs';
import path from 'node:path';

export async function sendImage(_dc, payload = {}) {
  const abs = path.resolve(String(payload.file ?? ''));
  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    const err = new Error(`图片不存在：${abs}`);
    err.code = 'FILE_MISSING';
    throw err;
  }
  return {
    ok: true,
    via: 'local',
    dispatched: false,
    file: abs,
    file_name: path.basename(abs),
    bytes: stat.size,
    target: payload.target ?? null,
    hint: 'delivery=local：图只在本地，由调用方自己取用 file 路径。',
  };
}

export async function probe() {
  return { reachable: true, mode: 'local', note: '不投递，仅返回本地路径' };
}
