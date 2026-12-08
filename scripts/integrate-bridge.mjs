#!/usr/bin/env node
/**
 * 把 picture_* 工具接进 `snowluma-host` MCP server（纯追加，幂等，可整段撤）。
 *
 * 为什么不新开一个 MCP server：QQ 会话有执行期工具白名单
 * （qq-bridge/plugins/qq-agent-presets/qq-tool-restrict.mjs 的 SAFE_PREFIXES），
 * 只放行 mcp__snowluma__ / mcp__snowluma-host__ / mcp__pc-browser__ / mcp__web-search-safe__。
 * 新 serverName 注册出来的工具会在执行期被拒，且不会出现在模型 schema 里。
 *
 * 用法：
 *   node scripts/integrate-bridge.mjs --check
 *   node scripts/integrate-bridge.mjs --apply
 *   node scripts/integrate-bridge.mjs --remove
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(HERE, '..');
const TOOLS_FILE = path.join(PLUGIN_ROOT, 'src', 'mcp-tools.js');
// 目标：任意"既有 MCP server 入口文件"。--target 优先，其次环境变量，最后是本机 QQ 桥接的默认路径。
const TARGET_ARG = (() => {
  const i = process.argv.indexOf('--target');
  return i !== -1 ? process.argv[i + 1] : null;
})();
const BRIDGE_FILE = TARGET_ARG
  || process.env.PICTURE_BRIDGE_SERVER
  || 'D:\\qq-bridge\\src\\mcp-host-server.js';

const BEGIN = '// === create-picture MCP tools (additive) BEGIN ===';
const END = '// === create-picture MCP tools (additive) END ===';

function block() {
  const url = pathToFileURL(TOOLS_FILE).href;
  return [
    BEGIN,
    '// 本段由 GitHub/create picture/scripts/integrate-bridge.mjs 维护；整段删除即完全回滚。',
    '// 只追加 picture_* 工具，不改动本 server 原有的工具与任何 QQ agent 机制。',
    'try {',
    `  const pictureToolsUrl = process.env.PICTURE_TOOLS_URL || ${JSON.stringify(url)};`,
    '  const { registerPictureTools } = await import(pictureToolsUrl);',
    "  const zod = await import('zod');",
    '  const z = zod.z ?? zod.default?.z ?? zod.default;',
    '  const registeredPicture = registerPictureTools(server, { z });',
    '  if (registeredPicture.failed.length > 0) {',
    "    console.error('[create-picture] 部分画图工具注册失败：' + JSON.stringify(registeredPicture.failed));",
    '  }',
    '} catch (error) {',
    "  // 画图能力不可用时降级：本 MCP server 的其它工具照常可用（等价于「没有画图能力」）。",
    "  console.error('[create-picture] 画图工具不可用（不影响其它工具）：' + String(error?.message ?? error));",
    '}',
    END,
  ].join('\n');
}

function readTarget() {
  let text = fs.readFileSync(BRIDGE_FILE, 'utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return text;
}

function findBlock(text) {
  const begin = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  if (begin === -1 || end === -1 || end < begin) return null;
  return { begin, end: end + END.length };
}

function backup(text) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const file = `${BRIDGE_FILE}.create-picture.bak-${stamp}`;
  fs.writeFileSync(file, text, 'utf8');
  return file;
}

function apply() {
  const text = readTarget();
  const found = findBlock(text);
  const next = found
    ? text.slice(0, found.begin) + block() + text.slice(found.end)
    : insertBeforeConnect(text);
  if (next === text) return { changed: false, message: 'already_patched' };
  const bak = backup(text);
  fs.writeFileSync(BRIDGE_FILE, next, 'utf8');
  return { changed: true, message: found ? 'patched_block_updated' : 'patched', backup: bak };
}

function insertBeforeConnect(text) {
  // 锚点写宽一点：`await server.connect(new StdioServerTransport());` 里的括号会噎死
  // 精确正则（[^)]* 碰到 new X() 的右括号就断）。这里只认行首的 await server.connect(。
  const anchor = /^await server\.connect\(/m;
  const match = anchor.exec(text);
  if (!match) {
    throw new Error(`找不到插入锚点 "await server.connect("：${BRIDGE_FILE} 结构可能变了，请手工插入。`);
  }
  const at = match.index;
  return text.slice(0, at) + block() + '\n\n' + text.slice(at);
}

function remove() {
  const text = readTarget();
  const found = findBlock(text);
  if (!found) return { changed: false, message: 'not_patched' };
  const next = (text.slice(0, found.begin) + text.slice(found.end)).replace(/\n{3,}/g, '\n\n');
  const bak = backup(text);
  fs.writeFileSync(BRIDGE_FILE, next, 'utf8');
  return { changed: true, message: 'removed', backup: bak };
}

function check() {
  try {
    const text = readTarget();
    const found = findBlock(text);
    return {
      target: BRIDGE_FILE,
      tools_file: TOOLS_FILE,
      tools_file_exists: fs.existsSync(TOOLS_FILE),
      patched: Boolean(found),
      patched_url: found ? (/PICTURE_TOOLS_URL \|\| "([^"]+)"/.exec(text.slice(found.begin, found.end))?.[1] ?? null) : null,
    };
  } catch (error) {
    return { target: BRIDGE_FILE, patched: false, error: String(error?.message ?? error) };
  }
}

const mode = process.argv.includes('--apply') ? 'apply'
  : process.argv.includes('--remove') ? 'remove'
    : 'check';

try {
  const result = mode === 'apply' ? apply() : mode === 'remove' ? remove() : check();
  console.log(JSON.stringify({ mode, ...result }, null, 2));
  if (mode === 'apply' && result.changed) {
    console.log('\n下一步：重启桥接与 DSH，让 MCP server 重新被拉起（热更不生效）：');
    console.log('  D:\\qq-bridge\\restart.bat   或重开 启动DSH.bat');
    console.log('  然后 node scripts/verify-mcp.mjs 确认 picture_* 已注册');
  }
} catch (error) {
  console.error(JSON.stringify({ mode, ok: false, error: String(error?.message ?? error) }, null, 2));
  process.exitCode = 1;
}
