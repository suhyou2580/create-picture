# 通用网页端（薄壳）

**只负责收参数、调 CLI、显示图**，一律不碰模型参数。

```
Gradio UI → node src/cli.js --prompt ... --json → {"ok":true,"file":"..."} → 显示 file
```

模型是谁、用哪个 provider（`sd-cli` / `sd-server` / `openai`）、权重文件名、输出目录，
全在仓库根目录的 `config.json`（或环境变量）里。换一套模型只改配置，这个文件不用动。

## 为什么不是照搬原来的 `app.py`

`D:\ImageAITurboU\app.py` 是那套 Qwen-Image 安装的专用前端，四处硬编码：

| 位置 | 写死的东西 |
|---|---|
| `app.py:7` | `CLI = ROOT/"stable-diffusion"/"sd-cli.exe"` |
| `app.py:29-33` | 四个权重文件名（`Qwen-Image-2.1-Turbo-AD-Q4_K.gguf` 等） |
| `app.py:39-48` | `--diffusion-model/--llm/--llm_vision/--vae/--backend` 逐个硬拼 |
| `app.py:65,72,108-113` | 标题、默认 prompt、尺寸比例表 |

换模型、换后端它都跑不了，**所以它不进这个仓库，也没被本文件改动**。

## 运行

需要带 `gradio` 的 Python（本机可直接复用 ImageAITurboU 的 venv）：

```powershell
# 1) 复用已有 venv（gradio 6.31）
D:\ImageAITurboU\venv-webui\Scripts\python.exe examples\webui\app.py

# 2) 或者自己的环境
python examples\webui\app.py
```

默认监听 `http://127.0.0.1:7870`（避开原网页端的 7860）。

环境变量：

| 变量 | 默认 | 说明 |
|---|---|---|
| `PICTURE_NODE` | PATH 里的 `node` | node 可执行文件 |
| `PICTURE_WEBUI_PORT` | `7870` | 监听端口 |
| `PICTURE_PROVIDER` | config.json 的 `provider` | 不带下拉时也能临时换后端 |

## 界面里的参数从哪来

| UI 控件 | CLI 参数 | 说明 |
|---|---|---|
| 生成模式（文生图/图片编辑） | `--init <path>` | 只有图片编辑模式才传参考图 |
| 正向提示词 | `--prompt` | 必填 |
| 负向提示词 | `--negative` | 可空 |
| 尺寸档 / 比例 | `--size` / `--ratio` | `1K/2K/4K`、九种比例（自动 64 对齐） |
| 采样步数 / CFG | `--steps` / `--cfg` | 默认 **8 / 1**（标准档） |
| seed | `--seed` | `-1` = 随机 |
| provider | `--provider` | 下拉选项由 `node src/cli.js --status` 动态取 |

下拉里的 provider 列表、顶部状态条与默认档，都是每次直接问 CLI（`--status`），不在 UI 里写死。

## 注意

- 本文件不读 `D:\ImageAITurboU\app.py`，也不改它；
- 生成走 `sd-cli` 时一张约 70~150 秒（1K/8 步/CFG 1/CPU 卸载），UI 会一直等到子进程返回；
- 生成记录仍写 `data/gallery.jsonl`（与 `picture_list` 同一份）。
