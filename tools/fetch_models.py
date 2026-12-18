"""Downloads the person detector and the RTMW referee (FP32 ONNX, Apache-2.0) and writes
server/models/manifest.json with the SHA-256 of every model file.

    python tools/fetch_models.py                      # YOLOX-m (HumanArt) 640 + RTMW-x 384x288
    python tools/fetch_models.py --detector-onnx my_det_960.onnx --detector-kind yolox
                                                      # register an extra detector (input size read from the graph)
    python tools/fetch_models.py --out dist/models    # another models folder (next to the exe)

These are the files rtmlib uses for its Wholebody "performance" mode. The archive hashes below come
from a public mirror listing; if OpenMMLab re-packs an archive the check fails and you can pass
--accept-hash after checking the file yourself. The ONNX hashes written into manifest.json are the
ones the server verifies at runtime.
"""
import argparse
import hashlib
import io
import json
import os
import shutil
import sys
import urllib.request
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

DETECTOR = {
    "name": "yolox_m_8xb8-300e_humanart-c2c7a14a",
    "url": "https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/onnx_sdk/yolox_m_8xb8-300e_humanart-c2c7a14a.zip",
    "zip_sha256": "a000224fd8ba283202bc62d4a5fcdfe353adb9f468777dbac1ea2ada2093adde",
}
REFEREE = {
    "name": "rtmw-dw-x-l_simcc-cocktail14_270e-384x288_20231122",
    "url": "https://download.openmmlab.com/mmpose/v1/projects/rtmw/onnx_sdk/rtmw-dw-x-l_simcc-cocktail14_270e-384x288_20231122.zip",
    "zip_sha256": "a87e1af41a0a067776dba7d46e1c21c8f6e9f18e247e0e606718dd1f31e96ffd",
}


def sha256_bytes(data):
    return hashlib.sha256(data).hexdigest()


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def download(url):
    print(f"Downloading {url}")
    with urllib.request.urlopen(url, timeout=600) as r:
        return r.read()


def require_onnx():
    """The FP32 check and the input-size read need the `onnx` package from the tools environment."""
    try:
        import onnx  # noqa: F401
        return onnx
    except ImportError:
        raise SystemExit(
            "The 'onnx' package is missing from this Python (" + sys.executable + ").\n"
            "Activate the tools environment (Python 3.12, see tools/requirements-pascal.txt), or at least run:\n"
            "    python -m pip install onnx==1.23.2\n"
            "Already downloaded models are kept; re-run this script afterwards.")


def check_fp32(path):
    """Refuses FP16 graphs: Pascal runs FP16 maths at 1/64 of the FP32 rate."""
    onnx = require_onnx()

    model = onnx.load(path, load_external_data=False)
    fp16 = [i.name for i in model.graph.initializer if i.data_type == onnx.TensorProto.FLOAT16]
    if fp16:
        raise SystemExit(f"{path} has {len(fp16)} FP16 initializers; export it in FP32.")
    for inp in model.graph.input:
        t = inp.type.tensor_type.elem_type
        if t not in (onnx.TensorProto.FLOAT, 0):
            raise SystemExit(f"{path}: input {inp.name} is not float32 (elem_type {t}).")
    return model


def input_hw(model):
    shape = model.graph.input[0].type.tensor_type.shape.dim
    dims = [d.dim_value for d in shape]
    if len(dims) != 4 or not dims[2] or not dims[3]:
        raise SystemExit(f"Model input must be static [1, 3, H, W], got {dims}")
    return dims[2], dims[3]


def fetch(spec, out_dir, accept_hash):
    target = os.path.join(out_dir, spec["name"] + ".onnx")
    if os.path.exists(target):
        print(f"Have {target}")
        return target
    data = download(spec["url"])
    digest = sha256_bytes(data)
    if digest != spec["zip_sha256"] and not accept_hash:
        raise SystemExit(f"SHA-256 mismatch for {spec['url']}: expected {spec['zip_sha256']}, got {digest}. "
                         "Check the file, then re-run with --accept-hash.")
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        onnx_files = [n for n in z.namelist() if n.endswith(".onnx")]
        if len(onnx_files) != 1:
            raise SystemExit(f"Expected one .onnx in the archive, found {onnx_files}")
        with z.open(onnx_files[0]) as src, open(target, "wb") as dst:
            shutil.copyfileobj(src, dst)
    print(f"Wrote {target}")
    return target


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=os.path.join(ROOT, "server", "models"))
    ap.add_argument("--accept-hash", action="store_true")
    ap.add_argument("--skip-default-detector", action="store_true")
    ap.add_argument("--skip-referee", action="store_true")
    ap.add_argument("--detector-onnx", help="extra local detector ONNX (e.g. exported with a 960 input)")
    ap.add_argument("--detector-kind", choices=["yolox", "rtmdet"], default="yolox")
    args = ap.parse_args()

    if sys.version_info[:2] != (3, 12):
        print(f"Note: running Python {sys.version.split()[0]}; the tools environment is pinned to Python 3.12.")
    require_onnx()  # fail before downloading anything

    os.makedirs(args.out, exist_ok=True)
    manifest_path = os.path.join(args.out, "manifest.json")
    manifest = {"detectors": {}}
    if os.path.exists(manifest_path):
        with open(manifest_path, encoding="utf-8") as f:
            manifest = json.load(f)
        manifest.setdefault("detectors", {})

    def add_detector(path, kind):
        model = check_fp32(path)
        h, w = input_hw(model)
        if h != w:
            print(f"Note: non-square detector input {w}x{h}")
        entry = {
            "file": os.path.basename(path),
            "sha256": sha256_file(path),
            "kind": kind,
            "inputSize": [w, h],
            "channelOrder": "bgr",
            "padValue": 114,
            "letterboxAlign": "topleft",
            "personClassId": 0,
            "scoreThreshold": 0.3,
            "nmsThreshold": 0.45,
        }
        if kind == "rtmdet":
            entry["mean"] = [103.53, 116.28, 123.675]
            entry["std"] = [57.375, 57.12, 58.395]
        manifest["detectors"][str(max(w, h))] = entry
        print(f"Detector {entry['file']} registered for input {max(w, h)}")

    if not args.skip_default_detector:
        add_detector(fetch(DETECTOR, args.out, args.accept_hash), "yolox")
    if args.detector_onnx:
        dst = os.path.join(args.out, os.path.basename(args.detector_onnx))
        if os.path.abspath(dst) != os.path.abspath(args.detector_onnx):
            shutil.copyfile(args.detector_onnx, dst)
        add_detector(dst, args.detector_kind)

    if not args.skip_referee:
        path = fetch(REFEREE, args.out, args.accept_hash)
        model = check_fp32(path)
        h, w = input_hw(model)
        manifest["referee"] = {
            "file": os.path.basename(path),
            "sha256": sha256_file(path),
            "inputSize": [w, h],
            "mean": [123.675, 116.28, 103.53],
            "std": [58.395, 57.12, 57.375],
            "channelOrder": "bgr",
            "simccSplitRatio": 2.0,
            "simccScore": "mean",
            "bboxPadding": 1.25,
            "numKeypoints": 133,
        }
        print(f"Referee {os.path.basename(path)} input {w}x{h}")

    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump(manifest, f, indent=2)
    print(f"Wrote {manifest_path}")


if __name__ == "__main__":
    sys.exit(main())
