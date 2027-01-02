import sys, json, numpy as np
from PIL import Image, ImageFilter
from scipy import ndimage
def plates(im):
    a = np.asarray(im.convert("HSV")).astype(int); h, s, v = a[..., 0], a[..., 1], a[..., 2]
    m = (h >= 25) & (h <= 48) & (s >= 110) & (v >= 120)   # PIL hue 0-255: yellow ≈ 30-45
    m = ndimage.binary_closing(m, iterations=2)
    lab, n = ndimage.label(m); boxes = []
    for sl in ndimage.find_objects(lab):
        hh, ww = sl[0].stop - sl[0].start, sl[1].stop - sl[1].start
        if hh < 4 or ww < 10 or ww > im.width * 0.2: continue
        r = ww / hh
        if 1.8 <= r <= 7: boxes.append((sl[1].start, sl[0].start, sl[1].stop, sl[0].stop))
    return boxes
def blur(im, boxes, pad=0.35):
    for x0, y0, x1, y1 in boxes:
        px, py = int((x1 - x0) * pad) + 2, int((y1 - y0) * pad) + 2
        b = (max(0, x0 - px), max(0, y0 - py), min(im.width, x1 + px), min(im.height, y1 + py))
        reg = im.crop(b).filter(ImageFilter.GaussianBlur(max(3, (b[3] - b[1]) / 2.5)))
        im.paste(reg, b)
    return im
if __name__ == "__main__":
    extra = json.loads(sys.argv[3]) if len(sys.argv) > 3 else []
    im = Image.open(sys.argv[1]).convert("RGB")
    bx = plates(im) if extra != "none" else []
    im = blur(im, bx + [tuple(e) for e in (extra if isinstance(extra, list) else [])])
    im.save(sys.argv[2], quality=88); print(sys.argv[1], len(bx), bx)
