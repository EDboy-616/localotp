#!/usr/bin/env python3
"""LocalOTP 品牌资产生成器：应用图标源图 + Windows 安装界面位图。

    py tools/make-icon.py            # 重画 app-icon.png + 四个安装界面位图 + 写评审副本
    py tools/make-icon.py [输出路径]  # 只重画图标源图到指定路径
    py tools/make-icon.py --no-review  # 不往 .zcode/artifacts/ 写评审副本

品牌标识由缺口表盘和钥匙形指针组成。应用页头、任务栏与安装程序共用同一幅母图。
运行 `pnpm tauri icon app-icon.png` 生成 Windows、macOS、iOS 和 Android 所需尺寸。

位图尺寸不是审美选择，是 schema 硬要求：
  - NSIS  headerImage 150×57、sidebarImage 164×314（config.schema.json → NsisConfig）
  - WiX   bannerPath 493×58、dialogImagePath 493×312（config.schema.json → WixConfig）
两者都必须是 24 位未压缩 BMP：NSIS 的 MUI2 位图与 Windows Installer 的 Image 控件都不吃
带 alpha 的 PNG，尺寸错了向导里会被裁掉或拉伸出白边。

只画图形：不联网、不签名、不读任何用户数据。
"""
from __future__ import annotations

import math
import os
import shutil
import sys
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

ROOT = Path(__file__).resolve().parent.parent
SS = 6  # 形状超采样倍数：Pillow 的弧线本身不带 AA，画大再 LANCZOS 缩下来才不发锯齿

# ---- 色值：与 src/styles.css 的令牌一一对应 -------------------------------
PAPER_TOP = (255, 255, 255)      # --surface
PAPER_BOTTOM = (242, 239, 232)   # --surface-2（再压深一档，纯 surface 立不出卡片感）
TEAL = (23, 107, 91)
TEAL_TOP = (26, 109, 91)
TEAL_BOTTOM = (14, 66, 58)
IVORY = (250, 252, 240)
MINT = (168, 233, 179)
INK = (43, 40, 34)               # --text


# ---- 基础绘制 -------------------------------------------------------------
def lerp_color(a: tuple[int, int, int], b: tuple[int, int, int], t: float):
    return tuple(round(x + (y - x) * t) for x, y in zip(a, b))  # type: ignore[return-value]


def vgrad(size: tuple[int, int], top, bottom, alpha: int = 255) -> Image.Image:
    w, h = size
    g = Image.new("RGBA", (1, max(h, 1)))
    for y in range(h):
        g.putpixel((0, y), (*lerp_color(top, bottom, y / max(h - 1, 1)), alpha))
    return g.resize((w, h))


def rounded_mask(size: tuple[int, int], radius: int) -> Image.Image:
    m = Image.new("L", size, 0)
    ImageDraw.Draw(m).rounded_rectangle([0, 0, size[0] - 1, size[1] - 1], radius=radius, fill=255)
    return m


def mark(canvas: Image.Image, cx: float, cy: float, diameter: float, ring, hand) -> None:
    """绘制同一枚表盘钥匙。用 24 单位网格排布，16px 图标仍保留约两像素的环宽。"""
    layer = Image.new("RGBA", canvas.size)
    draw = ImageDraw.Draw(layer)
    scale = diameter / 24

    def point(x, y):
        return (cx + (x - 12) * scale, cy + (y - 12) * scale)

    def disc(x, y, radius, color):
        draw.ellipse([point(x - radius, y - radius), point(x + radius, y + radius)], fill=color)

    stroke = 3.1
    radius = 10.15
    draw.arc([point(12 - radius - stroke / 2, 12 - radius - stroke / 2),
              point(12 + radius + stroke / 2, 12 + radius + stroke / 2)],
             start=15, end=269, fill=ring, width=max(1, round(stroke * scale)))
    for angle in (15, 269):
        radians = math.radians(angle)
        disc(12 + radius * math.cos(radians), 12 + radius * math.sin(radians), stroke / 2, ring)

    # 指针末端的一枚齿与中央的匙孔让它在单色环境下仍能读作钥匙。
    draw.polygon([point(x, y) for x, y in [
        (10.7, 12.4), (19.8, 3.3), (22.9, 3.3), (22.9, 6.4),
        (21.1, 8.2), (19.3, 6.4), (17.9, 7.8), (19.5, 9.4),
        (17.7, 11.2), (16.1, 9.6), (12.6, 13.6)]], fill=hand)
    disc(10.8, 13.1, 3.45, hand)
    disc(10.8, 13.1, 1.25, (0, 0, 0, 0))
    canvas.alpha_composite(layer)


# ---- 字体：系统字体，不引外部资源，也不写死盘符 ---------------------------
def _font_dir() -> Path:
    return Path(os.environ.get("WINDIR", r"C:\Windows")) / "Fonts"


def _first_existing(names: list[str]) -> Path:
    d = _font_dir()
    for n in names:
        if (d / n).exists():
            return d / n
    raise SystemExit("缺字体：" + ", ".join(str(d / n) for n in names) + "\n（品牌位图依赖系统 Segoe UI / Microsoft YaHei）")


def font_latin(size: int, bold: bool = False) -> ImageFont.FreeTypeFont:
    names = ["segoeuib.ttf", "arialbd.ttf"] if bold else ["segoeui.ttf", "arial.ttf"]
    return ImageFont.truetype(str(_first_existing(names)), size)


def font_cjk(size: int) -> ImageFont.FreeTypeFont:
    return ImageFont.truetype(str(_first_existing(["msyh.ttc", "msyh.ttf"])), size, index=0)


def text(img, xy, s, f, fill, anchor="la"):
    ImageDraw.Draw(img).text(xy, s, font=f, fill=fill, anchor=anchor)


def hairline(color, toward, t):
    """分隔线：品牌色往纸白方向退 t，避免在浅色向导底上出现生硬硬边。"""
    return (*lerp_color(color, toward, t), 255)


# ---- 1. 应用图标源图 ------------------------------------------------------
def make_app_icon(base: int = 1024) -> Image.Image:
    s = base * SS
    img = vgrad((s, s), TEAL_TOP, TEAL_BOTTOM)
    img.putalpha(rounded_mask((s, s), round(s * 0.22)))
    mark(img, s / 2, s / 2, s * 0.71, IVORY, MINT)
    return img.resize((base, base), Image.LANCZOS)


# ---- 2. 安装界面位图 ------------------------------------------------------
def make_nsis_header() -> Image.Image:
    """NSIS 页眉 150×57：标题文字由 NSIS 排在图片右侧，所以图内只放母题与字标。"""
    w, h = 150, 57
    s = (w * SS, h * SS)
    img = vgrad(s, PAPER_TOP, (246, 244, 238))
    mark(img, s[0] * 0.185, s[1] * 0.47, s[1] * 0.72, TEAL, TEAL_BOTTOM)
    ImageDraw.Draw(img).rectangle([0, int(s[1] * 0.955), s[0], s[1]], fill=hairline(TEAL, PAPER_TOP, 0.72))
    out = img.resize((w, h), Image.LANCZOS).convert("RGB")
    text(out, (56, 28), "LocalOTP", font_latin(12, bold=True), (*lerp_color(TEAL, INK, 0.15), 255), anchor="lm")
    return out


def brand_panel(w: int, h: int) -> Image.Image:
    """深青品牌面板：整幅渐变 + 反白母题 + 底部名称与一句边界。

    NSIS 欢迎/完成页侧栏（164×314）与 WiX 欢迎/完成页的左侧品牌条（160×312）
    形状几乎一样，共用这一份排版；按相对坐标缩放，一处改两处生效。
    """
    s = (w * SS, h * SS)
    img = vgrad(s, TEAL_TOP, TEAL_BOTTOM)
    paper = (250, 249, 247)
    mark(img, s[0] / 2, s[1] * 0.235, s[0] * 0.60, IVORY, MINT)
    out = img.resize((w, h), Image.LANCZOS).convert("RGB")

    ImageDraw.Draw(out).line([(22, int(h * 0.625)), (w - 22, int(h * 0.625))], fill=hairline(paper, TEAL_BOTTOM, 0.62), width=1)
    text(out, (w // 2, int(h * 0.688)), "LocalOTP", font_latin(15, bold=True), (250, 249, 247, 255), anchor="ma")
    text(out, (w // 2, int(h * 0.764)), "本地验证码", font_cjk(10), (255, 255, 255, 196), anchor="ma")
    return out


def make_nsis_sidebar() -> Image.Image:
    """NSIS 欢迎/完成页侧栏 164×314：整幅深青面板，文字由 NSIS 排在右侧空白区。"""
    return brand_panel(164, 314)


def make_wix_banner() -> Image.Image:
    """WiX 页眉 493×58。MSI 自己的标题压在 banner 左侧（ProgressDlg/InstallDirDlg 的
    Title 控件 X=20、宽 330 对话框单位 ≈ 27..467px，透明黑字），所以品牌只能落右侧；
    y=44 单位处 MSI 自己会画分隔线，这里不再画第二条。"""
    w, h = 493, 58
    s = (w * SS, h * SS)
    img = vgrad(s, (255, 255, 255), (244, 241, 235))
    mark(img, s[0] * 0.925, s[1] * 0.47, s[1] * 0.68, TEAL, TEAL_BOTTOM)
    out = img.resize((w, h), Image.LANCZOS).convert("RGB")
    text(out, (429, 29), "LocalOTP", font_latin(15, bold=True), (*lerp_color(TEAL, INK, 0.12), 255), anchor="rm")
    return out


def make_wix_dialog() -> Image.Image:
    """WiX 欢迎/完成/退出页背景 493×312：铺满整个对话框。
    这四个页面的标题、说明与「启动 LocalOTP」勾选框全部起于 X=135 对话框单位 ≈ 180px
    （WelcomeDlg/ExitDialog.wxs），按钮条在 y≥312px —— 所以左侧 0..160px 是唯一整列
    自由区，放与 NSIS 侧栏同族的深青面板；右侧保持纸白给 MSI 的文字。"""
    w, h = 493, 312
    s = (w * SS, h * SS)
    img = vgrad(s, (255, 255, 255), (250, 248, 244)).resize((w, h), Image.LANCZOS).convert("RGB")
    # 面板在最终尺寸上贴：brand_panel 的文字是按最终像素排的，套进超采样画布会被再缩 SS 倍
    img.paste(brand_panel(160, h), (0, 0))
    return img


# ---- 3. 评审辅助图：尺寸梯队 / 深色底对照 ---------------------------------
def size_ladder(icon: Image.Image, sizes=(16, 20, 24, 32, 48, 64, 128, 256)) -> Image.Image:
    pad, cell = 14, max(sizes) + 26
    sheet = Image.new("RGB", (pad * 2 + cell * len(sizes), pad * 2 + cell + 6), (250, 249, 247))
    dd = ImageDraw.Draw(sheet)
    f = font_latin(12)
    for i, n in enumerate(sizes):
        x = pad + i * cell
        small = icon.resize((n, n), Image.LANCZOS)
        oy = pad + (cell - 26 - n)
        # 左半白底、右半深底：任务栏两种主题都要认得出
        dd.rectangle([x, oy, x + (cell - 4) // 2, oy + n], fill=(255, 255, 255))
        dd.rectangle([x + (cell - 4) // 2, oy, x + cell - 4, oy + n], fill=(45, 48, 52))
        sheet.paste(small, (x + (cell - 4 - n) // 2, oy), small)
        dd.text((x + (cell - 4) // 2, pad + cell - 20), f"{n}px", font=f, fill=(92, 86, 72), anchor="ma")
    return sheet


def on_dark_backdrop(icon: Image.Image, n: int = 256) -> Image.Image:
    sheet = Image.new("RGB", (n + 36, n + 36), (45, 48, 52))
    small = icon.resize((n, n), Image.LANCZOS)
    sheet.paste(small, (18, 18), small)
    return sheet


# ---- main ----------------------------------------------------------------
BITMAPS = {
    "installer/nsis_header_150x57.bmp": make_nsis_header,
    "installer/nsis_sidebar_164x314.bmp": make_nsis_sidebar,
    "installer/wix_banner_493x58.bmp": make_wix_banner,
    "installer/wix_dialog_493x312.bmp": make_wix_dialog,
}
EXPECTED = {
    "installer/nsis_header_150x57.bmp": (150, 57),
    "installer/nsis_sidebar_164x314.bmp": (164, 314),
    "installer/wix_banner_493x58.bmp": (493, 58),
    "installer/wix_dialog_493x312.bmp": (493, 312),
}


def save_bmp(img: Image.Image, path: Path) -> None:
    """24 位未压缩 BMP，标 96dpi —— NSIS/WiX 只吃这个。"""
    img.convert("RGB").save(path, format="BMP", dpi=(96, 96))


def save_ico(base: Image.Image, path: Path, sizes: tuple[int, ...]) -> None:
    """安装/卸载程序图标：BI_RGB 位图编码的多尺寸 .ico。

    `pnpm tauri icon` 产的 `icons/icon.ico` 里全是 PNG 压缩条目（Vista+ 才认，且缺 128 档），
    makensis 会把这份 ico 原样塞进安装程序的资源里 —— 这里退回最保守的 BMP 编码，
    并补齐 20/40（125%/150% DPI）与 128 档，让资源管理器与任务栏都不用现缩放。
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    base.save(path, format="ICO", sizes=[(n, n) for n in sizes], bitmap_format="bmp")


def main() -> int:
    positional = [a for a in sys.argv[1:] if not a.startswith("--")]
    only_icon = bool(positional)
    review = "--no-review" not in sys.argv
    artifacts = ROOT / ".zcode" / "artifacts" / "installer"

    icon = make_app_icon()
    icon_path = Path(positional[0]) if only_icon else ROOT / "app-icon.png"
    icon.save(icon_path)
    print(f"wrote {icon_path}  {icon.size[0]}x{icon.size[1]} {icon.mode}")
    if only_icon:
        return 0

    for rel, fn in BITMAPS.items():
        img = fn()
        if img.size != EXPECTED[rel]:
            raise SystemExit(f"{rel} 尺寸错：{img.size}，schema 要求 {EXPECTED[rel]}")
        path = ROOT / "src-tauri" / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        save_bmp(img, path)
        print(f"wrote src-tauri/{rel}  {img.size[0]}x{img.size[1]} 24bit BMP")

    ico_sizes = (16, 20, 24, 32, 40, 48, 64, 128, 256)
    ico_path = ROOT / "src-tauri" / "installer" / "installer-icon.ico"
    save_ico(icon, ico_path, ico_sizes)
    print(f"wrote src-tauri/installer/installer-icon.ico  {'/'.join(str(n) for n in ico_sizes)} px")

    if review:
        artifacts.mkdir(parents=True, exist_ok=True)
        for stale in artifacts.iterdir():
            if stale.is_file():
                stale.unlink()  # 评审副本每次都重出，不留上一轮的
        shutil.copy2(icon_path, artifacts / "app-icon.png")
        for rel in BITMAPS:
            shutil.copy2(ROOT / "src-tauri" / rel, artifacts / Path(rel).name)
        size_ladder(icon).save(artifacts / "icon-size-ladder.png")
        on_dark_backdrop(icon).save(artifacts / "icon-on-dark.png")
        for n in (32, 48):
            icon.resize((n, n), Image.LANCZOS).save(artifacts / f"icon_{n}.png")
        # `pnpm tauri icon` 铺出来的成品也进评审夹；缺了就提示先跑那条命令
        icons = ROOT / "src-tauri" / "icons"
        for name in ("icon.ico", "32x32.png", "128x128.png", "128x128@2x.png"):
            src = icons / name
            if src.exists():
                shutil.copy2(src, artifacts / name)
            else:
                print(f"提示：缺 {src}，先跑 pnpm tauri icon app-icon.png 再重跑本脚本")
        for extra in ("installer/wix_zh-CN.wxl",):
            src = ROOT / "src-tauri" / extra
            if src.exists():
                shutil.copy2(src, artifacts / Path(extra).name)
        print(f"review copies -> {artifacts}")

    print("下一步：pnpm tauri icon app-icon.png   # 铺 src-tauri/icons/ 全尺寸（含 icon.ico）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
