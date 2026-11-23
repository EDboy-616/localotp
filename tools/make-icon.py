#!/usr/bin/env python3
"""LocalOTP 品牌资产生成器：应用图标源图 + Windows 安装界面位图。

    py tools/make-icon.py            # 重画 app-icon.png + 四个安装界面位图 + 写评审副本
    py tools/make-icon.py [输出路径]  # 只重画图标源图到指定路径
    py tools/make-icon.py --no-review  # 不往 .zcode/artifacts/ 写评审副本

一个母题、一处几何、一套色值。母题 = **纸白圆角方块 + 深青倒计时环 + 环内两条代码条**：
环从 12 点起顺时针走 300°，剩下 60° 是浅色轨道 —— 缺口就是已经流逝的时间，环头一个圆点当
指针；两条代码条（长条实心、短条压暗）对应 `index.html:20-25` 里 `#i-brand` 的两条横线。
色值取自 `src/styles.css:11-26` 的令牌，所以任务栏 / 资源管理器 / 安装向导 / 应用内不会出现
两套品牌。

画完 app-icon.png 之后跑 `pnpm tauri icon app-icon.png` 铺 src-tauri/icons/ 全尺寸（含
`icon.ico`，NSIS 的安装/卸载程序图标就指向它）；那条命令由人跑，本脚本不碰 icons 目录。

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
PAPER_EDGE = (216, 208, 192)     # 介于 --line 与 --line-strong：白底任务栏上撑住轮廓
TRACK = (231, 226, 216)          # --line：环上「已流逝」那一段
TEAL = (15, 118, 110)            # --accent：唯一强调色
TEAL_TOP = (16, 128, 119)        # 深青面板顶部（纯 accent 在大块深色底上发闷）
TEAL_BOTTOM = (8, 71, 65)        # 深青面板底部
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


def mark(
    canvas: Image.Image,
    cx: float,
    cy: float,
    d: float,
    fg: tuple[int, int, int],
    track: tuple[int, int, int],
    dim_fg: float = 0.45,
) -> None:
    """把母题（倒计时环 + 两条代码条）画进 canvas 的 (cx, cy)，环外径 = d。

    fg     环与长条的颜色
    track  环上已流逝那一段的颜色
    dim_fg 短条的不透明度：对应 `#i-brand` 里第二条横线的 opacity=.4
    """
    layer = Image.new("RGBA", canvas.size, (0, 0, 0, 0))
    dd = ImageDraw.Draw(layer)

    stroke = d * 0.14  # 1024 稿上：环宽 0.098 / 环外径 0.70 —— 故意压到 16px 还有 ~1.5px
    r_out = d / 2
    r_mid = r_out - stroke / 2
    box = [cx - r_out, cy - r_out, cx + r_out, cy + r_out]

    # 底环：一整圈 track，让 60° 缺口读起来是「走掉的时间」而不是「没画完」
    dd.ellipse(box, outline=(*track, 255), width=round(stroke))
    # 进度弧：12 点起顺时针 300°
    dd.arc(box, start=-90, end=210, fill=(*fg, 255), width=round(stroke))
    # 环头圆点：进度指针。小尺寸时它决定这个图形是「一个环」还是「一个圈」
    cap = stroke * 0.5
    a = math.radians(210)
    hx, hy = cx + r_mid * math.cos(a), cy + r_mid * math.sin(a)
    dd.ellipse([hx - cap, hy - cap, hx + cap, hy + cap], fill=(*fg, 255))

    # 两条代码条：长条实心，短条压暗
    bar_h = d * 0.115
    for w_ratio, y_off, alpha in ((0.46, -0.10, 255), (0.29, 0.10, round(255 * dim_fg))):
        bw = d * w_ratio
        y = cy + d * y_off
        dd.rounded_rectangle(
            [cx - bw / 2, y - bar_h / 2, cx + bw / 2, y + bar_h / 2],
            radius=bar_h / 2,
            fill=(*fg, alpha),
        )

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
    img = vgrad((s, s), PAPER_TOP, PAPER_BOTTOM)
    img.putalpha(rounded_mask((s, s), round(s * 0.215)))

    # 发丝边：白底任务栏上纯白卡片会糊成一片，靠这条撑住圆角方块轮廓
    edge = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    ImageDraw.Draw(edge).rounded_rectangle(
        [SS, SS, s - 1 - SS, s - 1 - SS],
        radius=round(s * 0.215) - SS,
        outline=(*PAPER_EDGE, 255),
        width=2 * SS,
    )
    img.alpha_composite(edge)

    mark(img, s / 2, s / 2, s * 0.70, TEAL, TRACK)
    return img.resize((base, base), Image.LANCZOS)


# ---- 2. 安装界面位图 ------------------------------------------------------
def make_nsis_header() -> Image.Image:
    """NSIS 页眉 150×57：标题文字由 NSIS 排在图片右侧，所以图内只放母题与字标。"""
    w, h = 150, 57
    s = (w * SS, h * SS)
    img = vgrad(s, PAPER_TOP, (246, 244, 238))
    mark(img, s[0] * 0.185, s[1] * 0.47, s[1] * 0.72, TEAL, TRACK)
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
    # 深色面板上的「已流逝」段必须比前景暗：直接给白色会和进度弧糊成一个整圈
    track = lerp_color(lerp_color(TEAL_TOP, TEAL_BOTTOM, 0.24), paper, 0.20)
    mark(img, s[0] / 2, s[1] * 0.235, s[0] * 0.60, paper, track, dim_fg=0.40)
    out = img.resize((w, h), Image.LANCZOS).convert("RGB")

    ImageDraw.Draw(out).line([(22, int(h * 0.625)), (w - 22, int(h * 0.625))], fill=hairline(paper, TEAL_BOTTOM, 0.62), width=1)
    text(out, (w // 2, int(h * 0.688)), "LocalOTP", font_latin(15, bold=True), (250, 249, 247, 255), anchor="ma")
    text(out, (w // 2, int(h * 0.764)), "本地 TOTP 验证码保管器", font_cjk(10), (255, 255, 255, 196), anchor="ma")
    text(out, (w // 2, int(h * 0.834)), "种子只存本机", font_cjk(9), (255, 255, 255, 145), anchor="ma")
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
    mark(img, s[0] * 0.925, s[1] * 0.47, s[1] * 0.68, TEAL, TRACK)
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
