/**
 * 来源壳：`engine.js` 是 v0.1 的单后端实现路径，现在实体在 `providers/sd-cli.js`。
 *
 * 保留它有两个理由：
 * - qq-bridge 里已经打好的那段 MCP 补丁 import 的是 `src/mcp-tools.js`（不变）；
 * - 老的单测/脚本里 `from '../src/engine.js'` 还能跑（buildArgs / modelStatus / currentLock）。
 */
export {
  generate,
  buildArgs,
  modelStatus,
  currentLock,
  lockFile,
  uniqueOutputPath,
  probeWebui,
} from './providers/sd-cli.js';
