"""生成安卓启动图标（复用电脑版 static/icons/ 里已有的两张 512 图）。

    .venv\\Scripts\\python.exe android\\make_icons.py

  ic_launcher.png            48dp 起（圆角方块，给不支持自适应图标的老桌面）
  ic_launcher_foreground.png 108dp 全出血（自适应图标的前景层，主体在中间安全区内）
两张源图改了之后再跑一次。
"""
from __future__ import annotations

from pathlib import Path

from PIL import Image

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
RES = HERE / "app" / "src" / "main" / "res"
DENSITY = {"mdpi": 1, "hdpi": 1.5, "xhdpi": 2, "xxhdpi": 3, "xxxhdpi": 4}


def main() -> int:
    legacy = Image.open(ROOT / "static" / "icons" / "icon-512.png").convert("RGBA")
    full = Image.open(ROOT / "static" / "icons" / "maskable-512.png").convert("RGBA")
    for name, scale in DENSITY.items():
        out = RES / f"mipmap-{name}"
        out.mkdir(parents=True, exist_ok=True)
        legacy.resize((round(48 * scale), round(48 * scale)), Image.LANCZOS).save(out / "ic_launcher.png")
        full.resize((round(108 * scale), round(108 * scale)), Image.LANCZOS).save(out / "ic_launcher_foreground.png")
        print(f"{name}: {round(48 * scale)}px / {round(108 * scale)}px")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
