/**
 * 尺寸换算：比例 → 像素（与网页端 app.py 的算法一致，64 对齐）。
 *
 * 为什么单独一个文件：尺寸是唯一会被模型反复算错的参数（它会给 1280×720 这种
 * 非 64 对齐的值，或者把 4K 当成 4000），而尺寸错了 sd-cli 要么报错要么出糊图。
 * 这里把换算收成纯函数，单测可以直接断言。
 */

export const SIZE_BASE = { '1K': 1024, '2K': 2048, '4K': 4096 };

export const RATIOS = {
  '1:1': [1, 1],
  '16:9': [16, 9],
  '9:16': [9, 16],
  '4:3': [4, 3],
  '3:4': [3, 4],
  '3:2': [3, 2],
  '2:3': [2, 3],
  '21:9': [21, 9],
  '9:21': [9, 21],
};

export function align64(value) {
  return Math.max(64, Math.round(Number(value) / 64) * 64);
}

function clampSide(value, minSide, maxSide) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(maxSide, Math.max(minSide, Math.round(n)));
}

/**
 * @param {{ size?: string, ratio?: string, width?: number, height?: number,
 *           minSide?: number, maxSide?: number }} input
 * @returns {{ width: number, height: number, size: string, ratio: string, notes: string[] }}
 */
export function resolveDimensions(input = {}) {
  const minSide = Number(input.minSide ?? 256);
  const maxSide = Number(input.maxSide ?? 4096);
  const notes = [];

  let size = String(input.size ?? '1K').toUpperCase();
  if (!SIZE_BASE[size]) {
    notes.push(`未知尺寸档 ${input.size}，已回落到 1K`);
    size = '1K';
  }

  let ratioKey = String(input.ratio ?? '1:1').trim();
  if (ratioKey === '自定义宽高') ratioKey = 'custom';
  const ratioPair = RATIOS[ratioKey] ?? null;
  if (!ratioPair && ratioKey !== 'custom') {
    notes.push(`未知比例 ${input.ratio}，已回落到 1:1`);
    ratioKey = '1:1';
  }

  const wantW = clampSide(input.width, minSide, maxSide);
  const wantH = clampSide(input.height, minSide, maxSide);

  let width;
  let height;
  if (wantW && wantH) {
    width = wantW;
    height = wantH;
    ratioKey = 'custom';
  } else if (wantW && ratioPair) {
    width = wantW;
    height = clampSide(Math.round((wantW * ratioPair[1]) / ratioPair[0]), minSide, maxSide);
  } else if (wantH && ratioPair) {
    height = wantH;
    width = clampSide(Math.round((wantH * ratioPair[0]) / ratioPair[1]), minSide, maxSide);
  } else if (wantW) {
    width = wantW;
    height = wantW;
    ratioKey = 'custom';
  } else if (wantH) {
    height = wantH;
    width = wantH;
    ratioKey = 'custom';
  } else {
    const base = SIZE_BASE[size];
    const [rw, rh] = ratioPair ?? [1, 1];
    const m = Math.max(rw, rh);
    width = clampSide(Math.round((base * rw) / m), minSide, maxSide);
    height = clampSide(Math.round((base * rh) / m), minSide, maxSide);
  }

  const alignedW = align64(width);
  const alignedH = align64(height);
  if (alignedW !== width || alignedH !== height) {
    notes.push(`尺寸已按 64 对齐：${width}×${height} → ${alignedW}×${alignedH}`);
  }
  if (alignedW > 1536 || alignedH > 1536) {
    notes.push('长边超过 1536 会显著吃显存、变慢（Qwen-Image 建议 1K 档，2K/4K 用于精修）');
  }

  return {
    width: Math.min(maxSide, alignedW),
    height: Math.min(maxSide, alignedH),
    size,
    ratio: ratioKey === 'custom' ? '自定义宽高' : ratioKey,
    notes,
  };
}

/** 让人读的一行尺寸说明。 */
export function describeDimensions(dim) {
  return `${dim.width} × ${dim.height} 像素（${dim.ratio} / ${dim.size}）`;
}
