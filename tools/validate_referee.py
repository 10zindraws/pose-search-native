"""Validates the server's TypeScript port of the detector and RTMW pre/post-processing against
rtmlib (guide §7.1: keypoints within 1 px on 20 images).

    pip install rtmlib==0.0.16 --no-deps        # its deps would replace onnxruntime-directml
    npm run build && npm start                 # in /server, with server/models in place
    python tools/validate_referee.py --images tools/golden/images --n 20

Both sides use the same ONNX files (server/models/manifest.json). rtmlib runs on the CPU provider.
The referee comparison feeds the server's person boxes to both implementations, so only the
crop / normalisation / SimCC decoding is compared. Keypoints whose rtmlib score is below
--min-score are skipped (their argmax is noise).
"""
import argparse
import json
import os
import sys
import urllib.request

import cv2
import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
EXT = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}


def post(server, url, body):
    req = urllib.request.Request(server + url, data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=300) as r:
        return json.loads(r.read())


def iou(a, b):
    ix = max(0, min(a[2], b[2]) - max(a[0], b[0]))
    iy = max(0, min(a[3], b[3]) - max(a[1], b[1]))
    inter = ix * iy
    union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / union if union > 0 else 0


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--images", default=os.path.join(ROOT, "tools", "golden", "images"))
    ap.add_argument("--models", default=os.path.join(ROOT, "server", "models"))
    ap.add_argument("--server", default="http://localhost:11419")
    ap.add_argument("--n", type=int, default=20)
    ap.add_argument("--tolerance", type=float, default=1.0)
    ap.add_argument("--min-score", type=float, default=0.3)
    args = ap.parse_args()

    from rtmlib import RTMPose, YOLOX

    with open(os.path.join(args.models, "manifest.json"), encoding="utf-8") as f:
        manifest = json.load(f)
    det_spec = manifest["detectors"]["640"]
    ref_spec = manifest["referee"]
    det = YOLOX(os.path.join(args.models, det_spec["file"]), model_input_size=tuple(det_spec["inputSize"][::-1]),
                backend="onnxruntime", device="cpu")
    pose = RTMPose(os.path.join(args.models, ref_spec["file"]), model_input_size=tuple(ref_spec["inputSize"]),
                   backend="onnxruntime", device="cpu")

    files = sorted(os.path.join(dp, f) for dp, _, fs in os.walk(args.images) for f in fs
                   if os.path.splitext(f)[1].lower() in EXT)[:args.n]
    if not files:
        print(f"No images in {args.images}")
        return 1

    worst_kp, worst_iou, failures = 0.0, 1.0, 0
    for path in files:
        img = cv2.imread(path, cv2.IMREAD_COLOR)  # BGR, EXIF-oriented, like rtmlib
        abspath = os.path.abspath(path).replace("\\", "/")
        server_det = post(args.server, "/pose/detect?input=640", {"path": abspath})
        if (server_det["width"], server_det["height"]) != (img.shape[1], img.shape[0]):
            print(f"{path}: size mismatch server {server_det['width']}x{server_det['height']} vs cv2 {img.shape[1]}x{img.shape[0]}")
            failures += 1
            continue
        s_boxes = [[b[0], b[1], b[0] + b[2], b[1] + b[3]] for b in (p["bbox"] for p in server_det["persons"])]
        r_boxes = det(img)
        r_boxes = [list(map(float, b)) for b in r_boxes] if len(r_boxes) else []
        # Each rtmlib box ↔ best server box (resize kernels differ: sharp vs cv2.INTER_LINEAR).
        for rb in r_boxes:
            best = max((iou(rb, sb) for sb in s_boxes), default=0.0)
            worst_iou = min(worst_iou, best)
        if not s_boxes:
            print(f"{path}: no person from the server detector (rtmlib found {len(r_boxes)})")
            continue

        server_ref = post(args.server, "/pose/referee",
                          {"path": abspath, "boxes": [[b[0], b[1], b[2] - b[0], b[3] - b[1]] for b in s_boxes]})
        kps, scores = pose(img, bboxes=s_boxes)
        for i, person in enumerate(server_ref["persons"]):
            mine = np.array(person["keypoints"], dtype=np.float64)
            ref = kps[i].astype(np.float64)
            mask = scores[i] >= args.min_score
            if not mask.any():
                continue
            d = np.linalg.norm(mine[mask] - ref[mask], axis=1)
            worst_kp = max(worst_kp, float(d.max()))
            score_diff = float(np.abs(np.array(person["scores"]) - scores[i]).max())
            status = "ok" if d.max() <= args.tolerance else "FAIL"
            if status == "FAIL":
                failures += 1
            print(f"{os.path.basename(path)} person {i}: max |Δkp| {d.max():.3f} px, median {np.median(d):.3f} px, "
                  f"max |Δscore| {score_diff:.4f}  {status}")

    print(f"\nWorst keypoint difference {worst_kp:.3f} px (tolerance {args.tolerance}); "
          f"worst detector box IoU vs rtmlib {worst_iou:.3f}")
    print("PASS" if failures == 0 and worst_kp <= args.tolerance else "FAIL")
    return 0 if failures == 0 and worst_kp <= args.tolerance else 1


if __name__ == "__main__":
    sys.exit(main())
