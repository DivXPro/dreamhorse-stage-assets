import sys
from pathlib import Path
from PIL import Image

folder = Path(sys.argv[1])
repaired = 0
clipped = []
static = []
for path in sorted(folder.glob('*.webp')):
    with Image.open(path) as image:
        if image.size != (768, 768):
            raise ValueError(f'{path}: invalid dimensions {image.size}')
        frames = []
        durations = []
        empty = []
        for index in range(image.n_frames):
            image.seek(index)
            frame = image.convert('RGBA')
            box = frame.getchannel('A').getbbox()
            if box is None:
                empty.append(index)
            elif box[0] == 0 or box[1] == 0 or box[2] == 768 or box[3] == 768:
                clipped.append((path.name, index))
            frames.append(frame)
            durations.append(image.info['duration'])
    if len(frames) < 2:
        static.append(path.name)
        continue
    if empty:
        available = [index for index in range(len(frames)) if index not in empty]
        if not available:
            raise ValueError(f'{path}: all frames are empty')
        for index in empty:
            previous = [item for item in available if item < index]
            frames[index] = frames[previous[-1] if previous else available[0]].copy()
        temporary = path.with_suffix('.tmp.webp')
        frames[0].save(temporary, save_all=True, append_images=frames[1:], format='WEBP', lossless=True, duration=durations, loop=0, method=4)
        temporary.replace(path)
        repaired += 1
if static or clipped:
    print(f'静态图: {static}; 画面越界: {clipped}')
    sys.exit(1)
print(f'已检查 {len(list(folder.glob("*.webp")))} 张动画，修正 {repaired} 张空白帧')
