# create picture

[![CI](https://github.com/suhyou2580/create-picture/actions/workflows/ci.yml/badge.svg)](https://github.com/suhyou2580/create-picture/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/suhyou2580/create-picture)](https://github.com/suhyou2580/create-picture/releases)
[![License: MIT](https://img.shields.io/github/license/suhyou2580/create-picture)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22.5-brightgreen)](package.json)

给 **任何 AI agent** 用的通用画图工具：四个 MCP 工具 + 一个 CLI，后端和投递通道都可以换。

```
                 ┌──────────── provider（图从哪来） ────────────┐
 agent  ──MCP──▶ │ sd-cli（本地 stable-diffusion.cpp）           │ ──▶ picture_generate
 CLI    ──argv─▶ │ sd-server（A1111 兼容 HTTP，模型常驻）        │
                 │ openai（OpenAI 兼容 images API / 任意网关）   │
                 └───────────────────────────────────────────────┘
                                    │
                 ┌──────────── delivery（图发到哪） ───────────┐
                 │ qq-onebot（SnowLuma / OneBot v11 发群/私聊） │ ──▶ picture_send
                 │ webhook（POST JSON 到你的服务/n8n/机器人）    │
                 │ local（只落盘，返回路径）                     │
                 └───────────────────────────────────────────────┘
```

**和 agent 无关**：这是标准 MCP server（stdio + JSON Schema），DSH / Claude Desktop / Cursor / Cline / 自己写的 host 都能接；也提供 CLI 和可 import 的库。
**和模型无关**：本地 stable-diffusion.cpp、A1111 兼容服务、OpenAI 兼容 API 三档，按配置换，还能每次调用临时指定。
**零依赖**：不装任何 npm 包也能跑（MCP 那层手写 JSON-RPC，工具描述本来就是 JSON Schema）。

---

## 一、3 分钟接入

### 方式 A：独立 MCP server（任何 MCP 客户端）

把下面这段加进客户端的 MCP 配置，重启客户端即可：

```json
{
  "mcpServers": {
    "create-picture": {
      "command": "node",
      "args": ["D:\\path\\to\\create picture\\bin\\create-picture-mcp.mjs"]
    }
  }
}
```

工具会以 `create-picture` 这个 server 名出现，调用时通常写成 `mcp__create-picture__picture_generate`（前缀随客户端而定）。

### 方式 B：挂到**既有** MCP server 上（适用于有工具白名单的 agent，如 DSH + QQ 桥接）

```js
// 在你自己的 MCP server 入口里追加注册（示例见 scripts/integrate-bridge.mjs）
const { registerPictureTools } = await import('file:///D:/path/to/create%20picture/src/mcp-tools.js');
const zod = await import('zod');
const z = zod.z ?? zod.default?.z ?? zod.default;
const { registered, failed } = registerPictureTools(server, { z });
```

`scripts/integrate-bridge.mjs` 就是这条路的一键版（幂等、带备份、可整段撤），默认目标 `D:\qq-bridge\src\mcp-host-server.js`，可用 `--target` 指向任意文件：

```powershell
node scripts/integrate-bridge.mjs --check
node scripts/integrate-bridge.mjs --apply --target D:\my-bridge\src\mcp-host-server.js
node scripts/integrate-bridge.mjs --remove
```

### 方式 C：命令行

```powershell
node src/cli.js --status                                 # 环境 + provider/delivery 自检
node src/cli.js --prompt "雨夜便利店门口的橘猫，霓虹反光"   # 只出图，返回路径
node src/cli.js --prompt "赛博朋克街道" --ratio 16:9 --seed 12345
node src/cli.js --prompt "改成水彩" --init D:\pics\a.png
node src/cli.js --prompt "..." --target group:705836702 --caption "画好了"   # 出图并投递
node src/cli.js --list                                    # 最近生成记录
node src/cli.js --send-only last --target private:2077884862
```

---

## 二、四个 MCP 工具

| 工具 | 作用 |
| --- | --- |
| `picture_generate` | 画图。可传 `provider` 临时换后端、`target` 画完直接投递、`see=true` 把图返回给自己看 |
| `picture_send` | 把已有图投递出去（`file` 可传路径 / 文件名 / `"last"`），可换 `delivery` |
| `picture_list` | 最近生成记录（时间 / 文件名 / 尺寸 / provider / seed / 提示词） |
| `picture_status` | 自检：每个 provider 是否健康、每个 delivery 是否可用、默认尺寸与输出目录 |

常用参数：`prompt`（必填）、`negative`、`size`(1K/2K/4K)、`ratio`(1:1/16:9/9:16/4:3/3:4/3:2/2:3/21:9)、`width`/`height`、`steps`、`cfg_scale`、`seed`、`init_image`、`provider`、`target`、`delivery`、`caption`、`see`。

---

## 三、provider：图从哪来

### `sd-cli`（默认，本地最省心也最快）

直接调 stable-diffusion.cpp 的 `sd-cli.exe`，与 Gradio 网页端（`START-WEBUI.bat`）**同一个后端**——网页端关着也能画。配置指向你的模型目录即可：

```json
"sd-cli": {
  "type": "sd-cli",
  "imageAiRoot": "D:\\ImageAITurboU",
  "cliRelative": "stable-diffusion\\sd-cli.exe",
  "backend": "cuda0",
  "mmap": true,
  "offloadToCpu": true,
  "models": {
    "diffusion": "Qwen-Image-2.1-Turbo-AD-Q4_K.gguf",
    "llm": "Qwen-Image-2.1-Turbo-Abliterated-Uncensored-AD-Q4_K.gguf",
    "llmVision": "mmproj-...-BF16.gguf",
    "vae": "qwen_image_2.1_vae_bf16.safetensors"
  }
}
```

`models` 留空用默认的 Qwen-Image 量化包名；换成 SD / Flux / 别的 sd.cpp 支持的权重就改这四个文件名。

### `sd-server`（模型常驻，第二张起更快）

先用 sd-server 把模型加载一次，工具走 HTTP：

```powershell
sd-server.exe --diffusion-model ... --llm ... --vae ... --mmap --listen-ip 127.0.0.1 --listen-port 1234
```

```json
"sd-server": { "type": "sd-server", "baseUrl": "http://127.0.0.1:1234" }
```

走 `POST /sdapi/v1/txt2img`（有 `init_image` 时 `img2img`），任何 A1111 兼容端点都能接。

### `openai`（云端 / 任意兼容网关）

```json
"openai": {
  "type": "openai",
  "baseUrl": "https://api.openai.com/v1",
  "apiKeyEnv": "OPENAI_API_KEY",
  "model": "gpt-image-1",
  "size": ""
}
```

`size` 留空会按比例自动映射到该模型支持的尺寸档（`gpt-image` / `dall-e-3` / `dall-e-2` 各一套）；
`gpt-image-*` 不传 `response_format`（它默认就返回 b64），`dall-e-*` 按配置传。one-api / new-api 这类网关把 `baseUrl` 指过去就行。

**实测（RTX 5060 Laptop 8 GB / 32 GB RAM，Qwen-Image-2.1-Turbo Q4_K，同 seed 对照）**

| 口径（全部 1024×1024） | 耗时 | 画质 |
| --- | --- | --- |
| **标准档：8 步 + CFG 1 + CPU 卸载 + mmap** | **78 秒** | 本机口径。画面偏软、结构和配件（墨镜/板子）易变形 |
| 8 步 + CFG 1.5 + CPU 卸载 + mmap（**可选调参，非默认**） | 126 秒 | 结构最稳、细节最全；CFG>1 要跑 uncond 分支，慢约 60% |
| 6 步 + CFG 1.5 + CPU 卸载 + mmap | 106 秒 | 毛发细节最多，水花略碎 |
| 4 步 + CFG 1 + mmap | 73 秒 | 明显欠采样（主体糊成一团） |
| 任意步数 + CPU 卸载 + **不开 mmap** | **> 15 分钟** | —— |

### 画质实测结论

1. **标准档（1K / 8 步 / CFG 1 / CPU 卸载）不是画质最优解，但它是本机口径**——代码不做替换，也不替你决定；想更锐只能显式传 `cfg_scale: 1.5`。
2. **步数不能省**：4 步在这套 Q4_K 量化权重上明显欠采样（主体糊、配件错位）；8 步才稳。网上"Turbo 4 步就够"是 fp16 原版权重的结论，量化后不成立。
3. **CFG=1 时画面偏软**：无负面引导，提示词遵循弱；1.5 结构与细节明显更好（代价慢 60%），2.0 起偏插画扁平。
4. **天花板在权重**：当前 diffusion 是 Q4_K 量化、"abliterated（去审查消融）"版本，细节上限由它决定。想再上一个档次只能换更高精度或原版权重（Q8 起步 ~8 GB 显存，8 GB 卡基本别想 2K）。

---

## 四、delivery：图发到哪

### `qq-onebot`（SnowLuma / OneBot v11）

```json
"qq-onebot": {
  "type": "qq-onebot",
  "bridgeConfigFile": "D:\\qq-bridge\\config.json",
  "maxSendBytes": 8388608
}
```

- 网关地址 / `accessToken` / 白名单都从 `bridgeConfigFile` 同源读取（也可在 delivery 里直接填 `httpUrl` / `accessToken` / `allowGroups` / `allowPrivate` 覆盖）；
- `target` 写 `group:<群号>` 或 `private:<QQ号>`，不在白名单里直接拒发；
- 图片以 `base64://` 图段发送（与桥接发收藏表情同一形态），先发 `caption` 那条文字再发图。

### `webhook`（任意 HTTP 端点）

```json
"webhook": { "type": "webhook", "url": "https://example.com/hooks/picture", "tokenEnv": "PICTURE_WEBHOOK_TOKEN" }
```

请求体：

```json
{
  "event": "picture",
  "file": "qwen_image_20261208_221131.png",
  "path": "D:\\...\\qwen_image_20261208_221131.png",
  "bytes": 2513386,
  "mime": "image/png",
  "caption": "画好了",
  "target": "room-1",
  "meta": { "prompt": "...", "seed": 123, "provider": "sd-cli" },
  "base64": "<可选，includeBase64=false 时省略>",
  "delivered_at": "2026-12-08T22:11:31.000Z"
}
```

### `local`（只落盘）

不投递，返回 `file` 路径交给调用方处理。**这是最通用的"不绑定 agent"模式**，默认关闭投递时就是它。

---

## 五、配置

拷 `config.example.json` 成 `config.json` 再改（不放也能跑，全用默认值）。核心就两个开关：

```json
{ "provider": "sd-cli", "delivery": "qq-onebot" }
```

`provider` / `delivery` 填的是 `providers` / `deliveries` 里的**键名**，所以你可以自定义多个：

```json
{
  "provider": "local-flux",
  "providers": {
    "local-flux": { "type": "sd-cli", "imageAiRoot": "D:\\Flux", "models": { "diffusion": "flux-q4.gguf" } },
    "cloud": { "type": "openai", "baseUrl": "https://my-gateway/v1", "model": "gpt-image-1" }
  },
  "deliveries": {
    "studio": { "type": "webhook", "url": "https://my-bot/hook" },
    "local": { "type": "local" }
  }
}
```

环境变量（优先级高于文件）：`PICTURE_PROVIDER`、`PICTURE_DELIVERY`、`PICTURE_IMAGE_ROOT`、`PICTURE_OUTPUT_DIR`、`PICTURE_BACKEND`、`PICTURE_DISABLED=1`。

默认档（可在 `defaults` 改）——**标准档：`1K`（1024×1024）、`1:1`、8 步、CFG 1、CPU 卸载、随机 seed**。
尺寸/步数/卸载这三项是使用者的硬口径，代码不替他改；`limits` 管上下限与超时（`timeoutMs` 单张上限、`queueWaitMs` 排队上限）。

---

## 六、性能命门：`--mmap` 不能关

`providers['sd-cli'].mmap` 默认 `true`，这不是优化项而是**可用性前提**。同一台机器实测：

- 不开 `--mmap`：gguf 逐 tensor 同步随机读，10.8 GB 权重要 **15 分钟**（进度条稳定在 4–11 MB/s，而磁盘本身 330 MB/s —— 瓶颈在 sd-cli 的读取方式，不在盘）；
- 开 `--mmap`：diffusion 的 4007 MB / 200 个 tensor **0.2 秒**就位。

`offloadToCpu` 默认 `true`（CPU 卸载），它**必须和 mmap 一起用**；只开卸载不开 mmap 就是上面那条 15 分钟的老路。
显存分配不用手调——sd-cli 会打 `auto-fit plan`（本机：DiT 4007 MB → GPU、Conditioner 6.1 GB → CPU、VAE 644 MB → GPU）。

---

## 七、目录

```
create picture/
├─ bin/create-picture-mcp.mjs   独立 stdio MCP server（零依赖，手写 JSON-RPC）
├─ src/
│  ├─ config.js       provider/delivery 解析、范围裁剪、字段镜像、provider 视图
│  ├─ sizes.js        比例 ↔ 像素（纯函数）
│  ├─ providers/
│  │  ├─ index.js     注册表：generateImage / describeProviders
│  │  ├─ sd-cli.js    本地 sd.cpp 子进程（串行锁 / UTF-8 提示词文件 / 产物校验）
│  │  ├─ sd-server.js A1111 兼容 HTTP
│  │  └─ openai.js    OpenAI 兼容 images API（含尺寸映射）
│  ├─ deliver/
│  │  ├─ index.js     注册表：deliverImage / describeDeliveries
│  │  ├─ qq-onebot.js OneBot v11 发图（白名单 + base64 图段）
│  │  ├─ webhook.js   POST JSON 到任意端点
│  │  └─ local.js     只落盘
│  ├─ gallery.js      data/gallery.jsonl 生成记录
│  ├─ mcp-tools.js    picture_* 四个工具（注册入口 registerPictureTools）
│  ├─ engine.js       v0.1 兼容壳 → providers/sd-cli.js
│  ├─ qq-send.js      v0.1 兼容壳 → deliver/qq-onebot.js
│  └─ cli.js          命令行
├─ scripts/
│  ├─ integrate-bridge.mjs   把工具挂到既有 MCP server（幂等/可撤）
│  ├─ verify-mcp.mjs         零依赖 JSON-RPC：确认注册 + 可 --call 端到端
│  └─ e2e-args.example.json  端到端调用参数示例
├─ tests/units.test.mjs      26 个单测（尺寸/配置/provider/delivery/gallery）
├─ examples/webui/           通用网页端（薄壳：只调 cli.js，不碰模型参数）
│  ├─ app.py                 Gradio UI（provider 下拉/默认档都从 --status 动态取）
│  └─ README.md              为什么不是照搬原 app.py + 运行方式
├─ data/                     运行期：gallery.jsonl、generate.lock、tmp/
└─ config.example.json
```

---

## 八、自测

```powershell
node --test                                   # 26 个单测，纯本地
node src/cli.js --status                      # provider / delivery 实探
node scripts/verify-mcp.mjs                   # 注册进既有 MCP server 后对账
node scripts/verify-mcp.mjs --call picture_generate --args-file scripts/e2e-args.example.json
```

> 中文参数请用 `--args-file`（UTF-8 JSON 文件）：PowerShell 把命令行参数交给 node 时按系统代码页转换，中文常常到不了对面（`JSON.parse` 失败 → 变空对象 → 报 `prompt undefined`）。

---

## 九、排障

| 现象 | 处理 |
| --- | --- |
| 工具没出现 | MCP 客户端要重启（stdio server 是启动时拉起的子进程）；DSH/桥接这类宿主热更不生效 |
| `工具 "picture_generate" 不在白名单内` | 挂到了新 serverName；有白名单的 agent 要么走方式 B 追加到既有 server，要么把新 serverName 加进白名单 |
| `ENV_MISSING` / 缺模型 | `picture_status` 里 `providers[i].missing` 就是缺的文件 |
| CUDA OOM | 降到 1K、`ratio 1:1`、`offloadToCpu: true`；2K/4K 在 8 GB 卡上不现实 |
| 一直"排队" | 另一次生成还在跑（`providers[i].busy` 有 pid 与已跑时长）；僵死锁按 `limits.timeoutMs` 自动回收 |
| 图发不出去 | `picture_status` 的 `deliveries`：网关可达？target 在白名单？图 > `maxSendBytes`？ |
| 中文提示词乱码 | 已规避：sd-cli 走 UTF-8 `--prompt-file`，不经 Windows argv 的 ANSI 代码页 |
| 一张图十几分钟 | `mmap` 被关了（见第六节） |

---

## 十、许可

MIT，见 [LICENSE](LICENSE)。
