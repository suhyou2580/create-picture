#!/usr/bin/env node
/**
 * 独立 MCP server（stdio）：任何 MCP 客户端都能接，不依赖 DSH / QQ / 任何 agent。
 *
 * 用法（在客户端的 MCP 配置里）：
 *   {
 *     "mcpServers": {
 *       "create-picture": {
 *         "command": "node",
 *         "args": ["D:\\QQ(BOT)\\GitHub\\create picture\\bin\\create-picture-mcp.mjs"]
 *       }
 *     }
 *   }
 *
 * 为什么手写 JSON-RPC 而不是用官方 SDK：本文件要能**零安装**直接跑（MCP 协议本身就用
 * JSON Schema 描述工具，不需要 zod），省掉 node_modules 解析与版本冲突。三件事——
 * initialize / tools/list / tools/call——就是最小可用面。
 *
 * 环境变量：
 *   PICTURE_PROVIDER  默认 provider（覆盖 config.json）
 *   PICTURE_DELIVERY  默认 delivery（覆盖 config.json）
 *   PICTURE_IMAGE_ROOT / PICTURE_OUTPUT_DIR / PICTURE_BACKEND  见 config.js
 */
import process from 'node:process';

import { loadConfig } from '../src/config.js';
import { pictureToolSpecs, invokePictureTool } from '../src/mcp-tools.js';

const SERVER_INFO = { name: 'create-picture', version: '0.2.0' };
const SUPPORTED_PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

let cfg;
try {
  cfg = loadConfig();
} catch (error) {
  // 配置坏了也要能起来（工具调用时再报），否则客户端只会看到进程崩掉
  process.stderr.write(`[create-picture] 配置加载失败：${String(error?.message ?? error)}\n`);
}

const TOOLS = pictureToolSpecs.map((spec) => ({
  name: spec.name,
  description: spec.description,
  inputSchema: spec.inputSchema ?? { type: 'object', properties: {} },
}));

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function reply(id, result) {
  if (id === undefined || id === null) return;
  send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message, data) {
  if (id === undefined || id === null) return;
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });
}

async function handleCall(id, params) {
  const name = params?.name;
  const args = params?.arguments ?? {};
  const spec = pictureToolSpecs.find((s) => s.name === name);
  if (!spec) {
    replyError(id, -32602, `未知工具：${name}`);
    return;
  }
  if (!cfg) {
    reply(id, {
      content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'config_failed', message: '配置加载失败，见启动时的 stderr' }, null, 2) }],
      isError: true,
    });
    return;
  }
  try {
    const result = await invokePictureTool(name, args, cfg);
    reply(id, result);
  } catch (error) {
    reply(id, {
      content: [{ type: 'text', text: JSON.stringify({ ok: false, error: 'tool_failed', message: String(error?.message ?? error) }, null, 2) }],
      isError: true,
    });
  }
}

function dispatch(message) {
  const { id, method, params } = message ?? {};
  if (!method) return;
  switch (method) {
    case 'initialize': {
      const requested = String(params?.protocolVersion ?? '');
      const protocolVersion = SUPPORTED_PROTOCOLS.includes(requested) ? requested : SUPPORTED_PROTOCOLS[0];
      reply(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: '画图工具：picture_generate / picture_send / picture_list / picture_status。默认 provider 与 delivery 见 config.json。',
      });
      return;
    }
    case 'ping':
      reply(id, {});
      return;
    case 'tools/list':
      reply(id, { tools: TOOLS });
      return;
    case 'tools/call':
      handleCall(id, params).catch((error) => replyError(id, -32603, String(error?.message ?? error)));
      return;
    case 'notifications/initialized':
    case 'notifications/cancelled':
      return; // 通知不回应
    default:
      if (id !== undefined) replyError(id, -32601, `不支持的方法：${method}`);
  }
}

/** 读 stdin：按换行分隔 JSON（MCP stdio 的标准形态）；容忍 Content-Length 头。 */
let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line || /^content-(length|type):/i.test(line)) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      // 一行坏 JSON 不该拖垮整个 server
      continue;
    }
    try {
      dispatch(message);
    } catch (error) {
      replyError(message?.id, -32603, String(error?.message ?? error));
    }
  }
});

process.stdin.on('end', () => process.exit(0));
process.on('uncaughtException', (error) => {
  process.stderr.write(`[create-picture] uncaught: ${String(error?.message ?? error)}\n`);
});
process.on('unhandledRejection', (error) => {
  process.stderr.write(`[create-picture] unhandled rejection: ${String(error?.message ?? error)}\n`);
});
