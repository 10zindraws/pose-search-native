"""Exports side-by-side overlay PNGs of two golden-set dumps for offline review.

    python tools/golden/overlay.py --a legacy-cpu --b tasks-gpu-balanced [--category inverted] [--out overlays]

Left panel = engine A, right panel = engine B. Orange = subject's left, blue = right,
red = disputed joint, hollow circle = visibility < 0.3, dashed box = detector person box.
"""
import argparse
import json
import os

import cv2
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
CONNECTIONS = [
    (0, 1), (1, 2), (2, 3), (3, 7), (0, 4), (4, 5), (5, 6), (6, 8), (9, 10),
    (11, 12), (11, 13), (13, 15), (15, 17), (15, 19), (15, 21), (17, 19),
    (12, 14), (14, 16), (16, 18), (16, 20), (16, 22), (18, 20),
    (11, 23), (12, 24), (23, 24), (23, 25), (24, 26), (25, 27), (26, 28),
    (27, 29), (28, 30), (29, 31), (30, 32), (27, 31), (28, 32),
]
LEFT = {1, 2, 3, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31}
ORANGE, BLUE, GREY, RED = (0, 140, 255), (255, 144, 30), (200, 200, 200), (0, 0, 255)


def color(i, j=None):
    if j is None:
        return ORANGE if i in LEFT else BLUE
    if i in LEFT and j in LEFT:
        return ORANGE
    if i not in LEFT and j not in LEFT and i != 0:
        return BLUE
    return GREY


def draw(img, result, width=640):
    scale = width / img.shape[1]
    canvas = cv2.resize(img, (width, int(round(img.shape[0] * scale))), interpolation=cv2.INTER_AREA)
    h, w = canvas.shape[:2]
    if result is None:
        cv2.putText(canvas, "not run", (10, 24), cv2.FONT_HERSHEY_SIMPLEX, 0.7, RED, 2, cv2.LINE_AA)
        return canvas
    for person in result.get("persons", []):
        lm = np.array(person["landmarks"], dtype=np.float64).reshape(33, 7)
        pts = [(int(round(x * w)), int(round(y * h))) for x, y in lm[:, :2]]
        if person.get("bbox"):
            x, y, bw, bh = [v * scale for v in person["bbox"]]
            cv2.rectangle(canvas, (int(x), int(y)), (int(x + bw), int(y + bh)), (255, 255, 255), 1, cv2.LINE_AA)
        for a, b in CONNECTIONS:
            cv2.line(canvas, pts[a], pts[b], color(a, b), 2, cv2.LINE_AA)
        disputed = set(person.get("disputed") or [])
        for i, p in enumerate(pts):
            c = RED if i in disputed else color(i)
            cv2.circle(canvas, p, 3, c, -1 if lm[i, 6] >= 0.3 else 1, cv2.LINE_AA)
        label = person.get("chosen") or ""
        if person.get("agreement") is not None:
            label += f" agr {person['agreement']:.2f}"
        if person.get("quality") == "low":
            label += " LOW"
        if label and person.get("bbox"):
            cv2.putText(canvas, label, (int(person["bbox"][0] * scale), max(12, int(person["bbox"][1] * scale) - 4)),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.45, (255, 255, 255), 1, cv2.LINE_AA)
    return canvas


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", default=HERE)
    ap.add_argument("--a", required=True)
    ap.add_argument("--b")
    ap.add_argument("--category")
    ap.add_argument("--out", default=os.path.join(HERE, "overlays"))
    ap.add_argument("--width", type=int, default=640)
    args = ap.parse_args()

    with open(os.path.join(args.dir, "manifest.json"), encoding="utf-8") as f:
        tags = json.load(f).get("images", {})
    images_dir = os.path.join(args.dir, "images")
    files = sorted(tags) if tags else sorted(
        os.path.relpath(os.path.join(dp, f), images_dir).replace("\\", "/")
        for dp, _, fs in os.walk(images_dir) for f in fs)
    if args.category:
        files = [f for f in files if args.category in tags.get(f, [])]

    def load(engine, file):
        p = os.path.join(args.dir, "results", engine, file + ".json")
        if not os.path.exists(p):
            return None
        with open(p, encoding="utf-8") as fh:
            return json.load(fh)

    os.makedirs(args.out, exist_ok=True)
    for file in files:
        img = cv2.imread(os.path.join(images_dir, file), cv2.IMREAD_COLOR)
        if img is None:
            continue
        panels = [draw(img, load(args.a, file), args.width)]
        if args.b:
            panels.append(draw(img, load(args.b, file), args.width))
        sheet = np.concatenate(panels, axis=1)
        header = np.full((28, sheet.shape[1], 3), 32, np.uint8)
        cv2.putText(header, f"{file}   A: {args.a}" + (f"   B: {args.b}" if args.b else ""),
                    (8, 19), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (255, 255, 255), 1, cv2.LINE_AA)
        out = os.path.join(args.out, file.replace("/", "__") + ".png")
        cv2.imwrite(out, np.concatenate([header, sheet], axis=0))
    print(f"Wrote {len(files)} overlays to {args.out}")


if __name__ == "__main__":
    main()
