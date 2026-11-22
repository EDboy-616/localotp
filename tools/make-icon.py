#!/usr/bin/env python3
"""生成 LocalOTP 的图标源图 `app-icon.png`（1024×1024）。

    python tools/make-icon.py [输出路径]

之后用 `pnpm tauri icon app-icon.png` 铺出各平台尺寸。
图案故意保持极少元素：粗倒计时环 + 三根短横 —— 缩到 16px 还认得出是个「环」。
"""
from __future__ import annotations

import sys
from PIL import Image, ImageDraw

SS = 2  # 超采样倍数：Pillow 的椭圆边缘较硬，画大再缩下来就顺了
BASE = 1024
SIZE = BASE * SS

TOP = (27, 42, 74, 255)      # 深海军蓝
BOTTOM = (47, 111, 235, 255)  # 主强调蓝
RING = (238, 244, 255, 235)
BAR = (238, 244, 255, 235)


def rounded_mask(size: int, radius: int) -> Image.Image:
    m = Image.new("L", (size, size), 0)
    d = ImageDraw.Draw(m)
    d.rounded_rectangle([0, 0, size - 1, size - 1], radius=radius, fill=255)
    return m


def vertical_gradient(size: int) -> Image.Image:
    g = Image.new("RGBA", (1, size))
    for y in range(size):
        t = y / (size - 1)
        c = tuple(round(a + (b - a) * t) for a, b in zip(TOP[:3], BOTTOM[:3]))
        g.putpixel((0, y), (*c, 255))
    return g.resize((size, size))


def main() -> int:
    out = sys.argv[1] if len(sys.argv) > 1 else "app-icon.png"

    img = vertical_gradient(SIZE)
    img.putalpha(rounded_mask(SIZE, int(SIZE * 0.215)))

    d = ImageDraw.Draw(img)
    cx = cy = SIZE / 2
    ring_w = SIZE * 0.072
    r_out = SIZE * 0.335
    box = [cx - r_out, cy - r_out, cx + r_out, cy + r_out]

    # 底环：整圈的暗色轨道，让缺口看起来是「剩下的时间」
    d.ellipse(box, outline=(255, 255, 255, 46), width=int(ring_w))

    # 倒计时环：从 12 点起顺时针 288°（= 剩 20% 的视觉隐喻）
    d.arc(box, start=-90, end=198, fill=RING, width=int(ring_w))

    # 环头的圆点：读作「当前进度」的指针
    cap_r = ring_w * 0.5
    import math

    a = math.radians(198)
    ccx, ccy = cx + r_out * math.cos(a), cy + r_out * math.sin(a)
    d.ellipse([ccx - cap_r, ccy - cap_r, ccx + cap_r, ccy + cap_r], fill=RING)

    # 中间三根短横：代表一组数字，缩到很小也只剩这个轮廓
    bar_w, bar_h, gap = SIZE * 0.052, SIZE * 0.15, SIZE * 0.062
    total = bar_w * 3 + gap * 2
    x0 = cx - total / 2
    y0 = cy - bar_h / 2
    for i in range(3):
        x = x0 + i * (bar_w + gap)
        d.rounded_rectangle([x, y0, x + bar_w, y0 + bar_h], radius=bar_w / 2, fill=BAR)

    img = img.resize((BASE, BASE), Image.LANCZOS)
    img.save(out)
    print(f"wrote {out} ({BASE}x{BASE}, RGBA)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
