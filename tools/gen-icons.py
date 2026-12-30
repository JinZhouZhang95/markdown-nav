# 生成扩展图标：圆角方块 + "M" 形笔画（PIL）
import os
from PIL import Image, ImageDraw

here = os.path.dirname(os.path.abspath(__file__))
out = os.path.join(here, '..', 'icons')
os.makedirs(out, exist_ok=True)

for size in (16, 32,  48, 128):
    s = size * 8  # 超采样后缩小，边缘更平滑
    img = Image.new('RGBA', (s, s), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    d.rounded_rectangle((0, 0, s - 1, s - 1), radius=s // 5, fill=(9, 105, 218, 255))
    w = max(1, s // 9)       # 笔画宽
    x0, x1 = s * 0.26, s * 0.74
    top, bot, mid = s * 0.28, s * 0.72, s * 0.56
    d.line([(x0, bot), (x0, top), ((x0 + x1) / 2, mid), (x1, top), (x1, bot)], fill=(255, 255, 255, 255), width=w, joint='curve')
    img = img.resize((size, size), Image.Resampling.LANCZOS)
    img.save(os.path.join(out, f'{size}.png'))
    print('wrote', os.path.join(out, f'{size}.png'))
