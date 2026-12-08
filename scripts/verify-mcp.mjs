#!/usr/bin/env node
/**
 * 验证 picture_* 是否真的被 snowluma-host MCP server 注册了。
 *
 * 零依赖：直接按 MCP 的 stdio 协议跟 server 子进程说 JSON-RPC（不 import SDK，
 * 免得被 SDK 版本/模块解析路径绑住——这脚本要在 create picture 目录里裸跑）。
 *
 * 用法：node scripts/verify-mcp.mjs [--call picture_status] [--args '{"prompt":"..."}' | --args-file args.json]
 *
 * 中文参数建议用 --args-file 传 UTF-8 JSON 文件：PowerShell 把命令行参数交给 node 时
 * 会按系统代码页转换，中文常常到不了对面（JSON.parse 失败 → 变成空对象）。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const SERVER = process.env.PICTURE_BRIDGE_SERVER || 'D:\\qq-bridge\\src\\mcp-host-server.js';
const NODE = process.env.PICTURE_NODE || process.execPath;
const CALL = (() => {
  const i = process.argv.indexOf('--call');
  return i !== -1 ? process.argv[i + 1] : null;
})();
const CALL_ARGS = (() => {
  const fileIdx = process.argv.indexOf('--args-file');
  if (fileIdx !== -1) {
    try {
      let text = fs.readFileSync(process.argv[fileIdx + 1], 'utf8');
      if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
      return JSON.parse(text);
    } catch {
      return {};
    }
  }
  const i = process.argv.indexOf('--args');
  if (i === -1) return {};
  try { return JSON.parse(process.argv[i + 1] ?? '{}'); } catch { return {}; }
})();

function rpc(client, id, method, params, timeoutMs) {
  client.send({ jsonrpc: '2.0', id, method, params });
  return client.waitFor(id, timeoutMs);
}

function startClient() {
  const child = spawn(NODE, [path.resolve(SERVER)], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env },
  });
  const pending = new Map();
  const stderrLines = [];
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let idx;
    // MCP stdio 用换行分隔的 JSON-RPC；有的实现会带 Content-Length 头，这里两种都容忍
    while ((idx = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line || line.startsWith('Content-Length') || line.startsWith('Content-Type')) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderrLines.push(chunk); });

  return {
    child,
    stderr: () => stderrLines.join(''),
    send(payload) { child.stdin.write(JSON.stringify(payload) + '\n'); },
    waitFor(id, timeoutMs = 20000) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`等待 JSON-RPC id=${id} 超时`)), timeoutMs);
        pending.set(id, { resolve: (msg) => { clearTimeout(timer); resolve(msg); } });
      });
    },
    close() { try { child.kill(); } catch { /* 已退出 */ } },
  };
}

async function main() {
  const client = startClient();
  const started = Date.now();
  try {
    const init = await rpc(client, 1, 'initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'create-picture-verify', version: '0.1.0' },
    });
    if (init.error) throw new Error('initialize 失败：' + JSON.stringify(init.error));
    client.send({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

    const list = await rpc(client, 2, 'tools/list', {});
    if (list.error) throw new Error('tools/list 失败：' + JSON.stringify(list.error));
    const names = (list.result?.tools ?? []).map((t) => t.name);
    const pictures = names.filter((n) => n.startsWith('picture_'));
    const expected = ['picture_generate', 'picture_send', 'picture_list', 'picture_status'];
    const missing = expected.filter((n) => !pictures.includes(n));

    const report = {
      server: SERVER,
      server_name: init.result?.serverInfo?.name ?? null,
      server_version: init.result?.serverInfo?.version ?? null,
      tool_count: names.length,
      picture_tools: pictures,
      missing,
      registered_ok: missing.length === 0,
      elapsed_ms: Date.now() - started,
    };

    if (CALL) {
      const call = await rpc(client, 3, 'tools/call', { name: CALL, arguments: CALL_ARGS }, 600000);
      report.call = { tool: CALL, isError: Boolean(call.error || call.result?.isError), result: call.result ?? call.error };
    }

    console.log(JSON.stringify(report, null, 2));
    const stderr = client.stderr().trim();
    if (stderr) console.log('\n--- server stderr ---\n' + stderr.slice(-4000));
    return report.registered_ok ? 0 : 1;
  } finally {
    client.close();
  }
}

main().then((code) => { process.exitCode = code; }).catch((error) => {
  console.error(JSON.stringify({ ok: false, error: String(error?.message ?? error) }, null, 2));
  process.exitCode = 1;
});
