# create picture

把 `D:\ImageAITurboU` 里那套绘画模型（**Qwen-Image-2.1-Turbo-Uncensored** / stable-diffusion.cpp）变成 **QQ agent 会用的工具**：她能在聊天里自己画图、自己把图发进群或私聊。

网页端（`START-WEBUI.bat` → `app.py` / Gradio）只是 UI 壳，真正的生成是 `stable-diffusion\sd-cli.exe`。本工具直接调那个 exe：**网页端开着关着都能画**，而 `picture_status` 会顺带告诉你网页端在不在。

---

## 一、装到 QQ agent 身上（一次性）

```powershell
cd "D:\QQ(BOT)\GitHub\create picture"

# 1) 把 picture_* 追加到既有的 snowluma-host MCP server（幂等、留备份、可整段撤）
node scripts/integrate-bridge.mjs --apply

# 2) 重启桥接 + DSH（MCP server 是 DSH 启动时 spawn 的子进程，热更不生效）
D:\qq-bridge\restart.bat      # 或关掉重开 启动DSH.bat

# 3) 验证工具真的注册进去了（零依赖，直接说 JSON-RPC）
node scripts/verify-mcp.mjs
#   → "registered_ok": true，"picture_tools": ["picture_generate", ...]

# 3b) 端到端自测：走 MCP 真的画一张并直接发进 QQ（约 90 秒，会往会话里发一张图）
node scripts/verify-mcp.mjs --call picture_generate --args-file scripts/e2e-args.example.json
#   中文参数一定要用 --args-file（UTF-8 文件）：PowerShell 把命令行参数按代码页转换，
#   中文经常到不了对面（JSON.parse 失败 → 变成空对象 → 报 prompt undefined）

# 4) 不需要了就整段撤掉
node scripts/integrate-bridge.mjs --remove
```

为什么挂在 `snowluma-host` 上而不是新开 server：QQ 会话有**执行期工具白名单**（`qq-bridge/plugins/qq-agent-presets/qq-tool-restrict.mjs` 的 `SAFE_PREFIXES`），只放行 `mcp__snowluma__` / `mcp__snowluma-host__` / `mcp__pc-browser__` / `mcp__web-search-safe__`。新开 serverName 注册的工具既不会进模型 schema，调了也会被拒。

打完后 agent 看到的是四个工具：

| 工具 | 干什么 |
| --- | --- |
| `mcp__snowluma-host__picture_generate` | 画图（可顺手发进 QQ） |
| `mcp__snowluma-host__picture_send` | 把已生成的图发到会话 |
| `mcp__snowluma-host__picture_list` | 最近生成记录（找图/复现 seed） |
| `mcp__snowluma-host__picture_status` | 环境自检（模型、显存占用、网页端、QQ 通道） |

提示词那一侧（`dsh/agent-presets/qq-chat-v2/agent.cordis.yml` 的 `persona.prefix`）已经加了一条：**什么时候该画、默认参数、别连发、怎么发图**。工具描述本身也写全了用法，两处互为保险。

---

## 二、命令行用法（不经过 QQ）

```powershell
cd "D:\QQ(BOT)\GitHub\create picture"

node src/cli.js --doctor                                  # 环境自检
node src/cli.js --prompt "雨夜便利店门口的橘猫，霓虹反光，电影感"
node src/cli.js --prompt "赛博朋克街道" --ratio 16:9 --seed 12345
node src/cli.js --prompt "把这张图改成水彩风格" --init "D:\pics\a.png"
node src/cli.js --list                                    # 最近生成记录
node src/cli.js --send-only last --send-to group:705836702 --caption "画好了"
```

生成结果落在 **`D:\ImageAITurboU\output`**（与网页端同一个目录，`.png`，带时间戳），同时记进 `data/gallery.jsonl`。

---

## 三、参数与默认值

| 参数 | 默认 | 说明 |
| --- | --- | --- |
| `prompt` | 必填 | 中文英文都行。主体 + 动作 + 场景 + 光线 + 风格，越具体越好 |
| `negative` | 空 | 负向提示词，如 `文字, 水印, 变形的手` |
| `size` | `1K` | `1K`=1024 底边、`2K`=2048、`4K`=4096 |
| `ratio` | `1:1` | `16:9` `9:16` `4:3` `3:4` `3:2` `2:3` `21:9` `9:21` |
| `width` / `height` | 由 size+ratio 推导 | 256–4096，自动 64 对齐；给了就覆盖推导 |
| `steps` | `8` | 本机口径（用户指定）。上限 8，8 步 ≈ 91 秒（1024×1024 实测） |
| `cfg_scale` | `1` | 1–5。保持 1–2；调高更"听话"但容易过曝 |
| `seed` | 随机 | 传上次的 seed 可复现/微调同一张 |
| `init_image` | 空 | 参考图绝对路径 → 图片编辑模式 |
| `send_to` | 空 | 生成后直接发进 QQ，如 `group:705836702` |
| `see` | `false` | true 时把图返回给模型看（多花 token） |

**本机实测**（RTX 5060 Laptop 8 GB / 32 GB RAM）：

| 口径 | 耗时 |
| --- | --- |
| 1024×1024 + 8 步 + CPU 卸载 + mmap | **91 秒** |
| 1024×1024 + 4 步 + mmap | 72 秒 |
| 512×512 + 2 步 + mmap | 61 秒 |
| 1024×1024 + 4 步 + CPU 卸载 + **不开 mmap** | **> 15 分钟**（卡在 4–11 MB/s 的逐 tensor 读） |

同一时间只跑一张（8–11 GB 权重 + 8 GB 显存），并发的调用会**排队**，不会 OOM。

---

## 三·补、性能命门：`--mmap` 不能关

`config.mmap` 默认 `true`，这不是优化项而是**可用性前提**。实测同一台机器：

- 不开 `--mmap`：gguf 逐 tensor 同步随机读，10.8 GB 权重要 **15 分钟**（进度条稳定在 4–11 MB/s，磁盘本身能跑 330 MB/s——瓶颈在 sd-cli 的读取方式，不在盘）。
- 开 `--mmap`：diffusion 的 4007 MB / 200 个 tensor **0.2 秒**就位，`loading tensors completed` 从"分钟级"变"秒级"。

`config.offloadToCpu` 默认 `true`（CPU 卸载，网页端同款）。注意它**必须和 mmap 一起用**：只开卸载不开 mmap 就是上面那条 15 分钟的老路。

显存分配不用手调——sd-cli 会打一份 `auto-fit plan`（本机：DiT 4007 MB → GPU、Conditioner 6.1 GB → CPU、VAE 644 MB → GPU），日志里能看到它自己算的账。

---

## 四、发图是怎么走的

`picture_send` / `send_to` 直接打 SnowLuma 的 OneBot HTTP 接口（`send_group_msg` / `send_private_msg`，图片用 `base64://` 段，与桥接发收藏表情同一形态）。安全口径照抄桥接：

- 网关地址与 `accessToken` 从 **`D:\qq-bridge\config.json`** 读（同一份，不重复填）；
- 目标会话必须在 `allow.groups` / `allow.private` 白名单里，否则拒发；
- 先发 `caption` 那条文字，再发图（真人顺序），间隔 700 ms 可调；
- 单图 > 8 MB 直接报错（重画成 1024×1024 即可）。

---

## 五、目录

```
GitHub/create picture/
├─ src/
│  ├─ config.js      配置：默认值 → config.json → 环境变量（PICTURE_IMAGE_ROOT 等）
│  ├─ sizes.js       比例/尺寸换算（纯函数，带单测）
│  ├─ engine.js      sd-cli 调用：串行锁、UTF-8 提示词文件、产物校验、超时
│  ├─ gallery.js     data/gallery.jsonl 生成记录
│  ├─ qq-send.js     OneBot 发图（白名单校验）
│  ├─ mcp-tools.js   四个 picture_* 工具（挂到 snowluma-host）
│  └─ cli.js         命令行入口
├─ scripts/
│  ├─ integrate-bridge.mjs   给 mcp-host-server.js 打/撤补丁
│  └─ verify-mcp.mjs         零依赖 MCP 握手，确认工具注册成功
├─ tests/                    纯函数单测（node --test）
├─ data/                     运行期：gallery.jsonl、generate.lock、tmp/
└─ config.example.json       拷成 config.json 再改（不拷也能跑，走默认值）
```

改机器/换目录只动 `config.json`：`imageAiRoot`、`backend`、`outputDir`、`limits.timeoutMs`。

---

## 六、排障

| 现象 | 原因 / 处理 |
| --- | --- |
| `picture_*` 不出现 | 没重启 DSH/桥接（MCP server 是启动时 spawn 的）；或 integrate 没打成功 → `node scripts/integrate-bridge.mjs --check` |
| `工具 "picture_generate" 不在 QQ 桥接白名单内` | 挂错命名空间：必须注册进 `snowluma-host`，不要新开 server |
| `ENV_MISSING` / 缺模型 | `picture_status` 的 `missing` 列表就是缺的文件；对照 `D:\ImageAITurboU\models` |
| 生成报 CUDA/OOM | 8 GB 卡别上 `2K`；保持 `1K` + `ratio 1:1`；`config.offloadToCpu` 保持 `true` |
| 一张图要等十几分钟 | `config.mmap` 被关成 `false` 了。它是可用性前提，不是优化项（见「性能命门」） |
| 一直"排队" | 另一次生成还在跑（`picture_status` 的 `busy` 里能看到 pid 和已跑时长）；僵死锁会按 `limits.timeoutMs` 自动回收 |
| 图发不出去 | `picture_status` 的 `qq_send`：网关可达？会话在白名单？图是不是 > 8 MB |
| 提示词中文乱码 | 已规避：提示词写 UTF-8 文件走 `--prompt-file`，不经 Windows argv 的 ANSI 代码页 |

设计上**不代启 SnowLuma、不改桥接原有工具、不覆盖任何章节正文**——只追加，随时可整段撤。
