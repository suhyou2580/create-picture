"""create picture 通用网页端（薄壳）。

它**不碰模型**：UI 只收集四个参数（提示词 / 比例 / 步数 / CFG 等），
然后调用仓库自己的 `src/cli.js`，把返回的 JSON 里的文件路径显示出来。
模型是谁、用哪个 provider（sd-cli / sd-server / openai）、权重文件叫什么、
输出目录在哪 —— 全在 config.json / 环境变量里，换一套模型只改配置，不改这个文件。

运行（需要带 gradio 的 Python）：
    python examples/webui/app.py
    # 或者复用本机 ImageAITurboU 的 venv：
    D:\\ImageAITurboU\\venv-webui\\Scripts\\python.exe examples\\webui\\app.py

环境变量：
    PICTURE_NODE        node 可执行文件（默认从 PATH 找）
    PICTURE_WEBUI_PORT  端口（默认 7870）
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import gradio as gr

REPO_ROOT = Path(__file__).resolve().parents[2]
CLI = REPO_ROOT / "src" / "cli.js"
NODE = os.environ.get("PICTURE_NODE") or shutil.which("node") or "node"
GENERATE_TIMEOUT = 1800

SIZES = ["1K", "2K", "4K"]
RATIOS = ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9", "9:21"]
DEFAULT_PROVIDER = "（默认，用 config.json 里的）"


# ---------------------------------------------------------------- CLI 桥

def run_cli(args: list[str], timeout: int = 60) -> dict:
    """跑 src/cli.js，把它 stdout 的 JSON 解析回来。失败也返回 dict（ok=False）。"""
    try:
        proc = subprocess.run(
            [NODE, str(CLI), *args],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=timeout,
        )
    except FileNotFoundError:
        return {"ok": False, "error": f"找不到 node 可执行文件：{NODE}（设 PICTURE_NODE 环境变量）"}
    except subprocess.TimeoutExpired:
        return {"ok": False, "error": f"CLI 超时（{timeout} 秒）"}

    stdout = (proc.stdout or "").strip()
    if stdout:
        for candidate in (stdout, stdout.splitlines()[-1]):
            try:
                data = json.loads(candidate)
                if isinstance(data, dict):
                    return data
            except json.JSONDecodeError:
                continue

    stderr = (proc.stderr or "").strip()
    for line in reversed(stderr.splitlines()):
        line = line.strip()
        if line.startswith("{"):
            try:
                data = json.loads(line)
                if isinstance(data, dict):
                    return {"ok": False, **data}
            except json.JSONDecodeError:
                break
    return {"ok": False, "error": (stderr[-2000:] or f"CLI 退出码 {proc.returncode}")}


def load_status() -> dict:
    return run_cli(["--status"], timeout=30)


def provider_choices() -> list[str]:
    status = load_status()
    ids = [p.get("id") for p in status.get("providers", []) if p.get("id")]
    return [DEFAULT_PROVIDER, *ids] if ids else [DEFAULT_PROVIDER]


def status_markdown() -> str:
    status = load_status()
    if not status.get("providers"):
        return f"**读不到配置**：`{status.get('error', '未知错误')}`"
    lines = []
    for p in status["providers"]:
        flag = "✅" if p.get("ok") else "❌"
        star = " （当前）" if p.get("active") else ""
        lines.append(f"- {flag} `{p['id']}` · {p.get('type')}{star}")
    d = status.get("defaults", {})
    return "\n".join([
        f"**当前 provider**：`{status.get('provider')}`  ·  **delivery**：`{status.get('delivery')}`",
        f"**默认档**：{d.get('size')} / {d.get('steps')} 步 / CFG {d.get('cfgScale')} / {d.get('resolution')}",
        "",
        *lines,
    ])


# ---------------------------------------------------------------- 生成

def generate(mode, init_image, prompt, negative, size, ratio, steps, cfg, seed, provider):
    prompt = (prompt or "").strip()
    if not prompt:
        raise gr.Error("请先输入提示词。")
    if mode == "图片编辑" and not init_image:
        raise gr.Error("图片编辑模式请先上传一张原图。")

    args = [
        "--prompt", prompt,
        "--size", str(size),
        "--ratio", str(ratio),
        "--steps", str(int(steps)),
        "--cfg", str(float(cfg)),
        "--json",
    ]
    neg = (negative or "").strip()
    if neg:
        args += ["--negative", neg]
    if seed is not None and int(seed) >= 0:
        args += ["--seed", str(int(seed))]
    if provider and provider != DEFAULT_PROVIDER:
        args += ["--provider", str(provider)]
    if mode == "图片编辑" and init_image:
        args += ["--init", str(init_image)]

    result = run_cli(args, timeout=GENERATE_TIMEOUT)
    if not result.get("ok"):
        raise gr.Error(f"生成失败：{result.get('error') or result.get('message') or '未知原因'}")

    info = "\n".join([
        f"**文件**：`{result.get('file')}`",
        f"**provider**：{result.get('provider')}",
        f"**尺寸**：{result.get('width')} × {result.get('height')}（{result.get('ratio')}）",
        f"**步数 / CFG**：{result.get('steps')} / {result.get('cfg_scale')}",
        f"**seed**：{result.get('seed')}",
        f"**耗时**：{result.get('elapsed_seconds')} 秒",
    ])
    return result.get("file"), info


# ---------------------------------------------------------------- UI

def build_ui() -> gr.Blocks:
    with gr.Blocks(title="create picture") as demo:
        gr.Markdown("# create picture\n薄壳网页端：只调 `src/cli.js`，模型与后端在 config.json 里。")
        status_box = gr.Markdown(status_markdown())

        with gr.Row():
            with gr.Column(scale=3):
                mode = gr.Radio(["文生图", "图片编辑"], value="文生图", label="生成模式")
                init_image = gr.Image(label="上传原图（图片编辑模式使用）", type="filepath", visible=False)
                prompt = gr.Textbox(label="正向提示词", lines=4,
                                    placeholder="主体 + 动作 + 场景 + 光线 + 风格")
                negative = gr.Textbox(label="负向提示词（可选）", lines=2)

                with gr.Row():
                    size = gr.Radio(SIZES, value="1K", label="尺寸档")
                    ratio = gr.Radio(RATIOS, value="1:1", label="比例")

                with gr.Row():
                    steps = gr.Slider(1, 8, value=8, step=1, label="采样步数")
                    cfg = gr.Slider(1, 5, value=1, step=0.1, label="CFG Scale")

                with gr.Row():
                    seed = gr.Number(value=-1, precision=0, label="seed（-1 = 随机）")
                    provider = gr.Dropdown(choices=provider_choices(), value=DEFAULT_PROVIDER, label="provider")

                btn = gr.Button("生成图片", variant="primary")

            with gr.Column(scale=2):
                image = gr.Image(label="生成结果", type="filepath")
                info = gr.Markdown("")

        mode.change(lambda m: gr.update(visible=(m == "图片编辑")), inputs=mode, outputs=init_image)

        btn.click(
            lambda: gr.update(value="正在生成…", interactive=False),
            outputs=btn, queue=False,
        ).then(
            generate,
            [mode, init_image, prompt, negative, size, ratio, steps, cfg, seed, provider],
            [image, info],
        ).then(
            lambda: gr.update(value="生成图片", interactive=True),
            outputs=btn,
        ).then(status_markdown, outputs=status_box, queue=False)

    return demo


if __name__ == "__main__":
    port = int(os.environ.get("PICTURE_WEBUI_PORT", "7870"))
    build_ui().launch(server_name="127.0.0.1", server_port=port, inbrowser=True, footer_links=[])
