"""生成托盘模板图标（16×16 / 32×32@2x）和应用图标源图。运行：python3 scripts/make_icons.py"""
from pathlib import Path
from PIL import Image, ImageDraw

root = Path(__file__).resolve().parent.parent
icons = root / "src-tauri" / "icons"
icons.mkdir(parents=True, exist_ok=True)

# 托盘：单色圆角方块描边，透明背景（作为 macOS template image 使用）
s = 16
im = Image.new("RGBA", (s, s), (0, 0, 0, 0))
ImageDraw.Draw(im).rounded_rectangle((2, 2, 13, 13), radius=3, outline=(0, 0, 0, 255), width=2)
im.save(icons / "tray.png")

# 应用图标源图 1024×1024，供 `pnpm tauri icon` 生成各尺寸
S = 1024
a = Image.new("RGBA", (S, S), (0, 0, 0, 0))
d = ImageDraw.Draw(a)
d.rounded_rectangle((100, 100, 924, 924), radius=180, fill=(10, 132, 255, 255))
d.rounded_rectangle((330, 330, 694, 694), radius=70, outline=(255, 255, 255, 255), width=56)
a.save(icons / "app-icon-source.png")
print("ok")
