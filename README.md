# Pose Search Native

This is the native version of [Pose Search](x6ud.github.io/pose-search) for local photos.

## Download

[Windows](https://github.com/10zindraws/pose-search-native/releases)
For Linux and macOS: I only have a windows machine so please try to build it yourself 😓

## Problems

#### Can't run the exe?

- It may be because the port it occupied, try modifying the port number in the .env file.
- Keep `native/` and `models/` next to `PoseSearch.exe` (see Build).

#### Error pops up during scanning?

- Refresh the page and click scan again.

#### The 3D model is not displayed?

- Check if the browser has WebGL enabled.

#### Scanning is slow / "BlazePose is running on the CPU"?

- Use current Chrome or Edge with hardware acceleration on. `chrome://gpu` must report
  "WebGL2: Hardware accelerated" with your GPU as the renderer. On multi-GPU PCs set
  Windows Settings → Display → Graphics → the browser → "High performance".
- Manage Photos → Scan Settings shows the server's execution provider (DirectML or CPU) and GPU name.

## Scan engines

| Engine                      | What it does                                                                                                                                                                                                                                               |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `blazepose-tasks` (default) | Person detector (ONNX, DirectML) → full-resolution person crops → BlazePose heavy (MediaPipe Tasks, WebGL2 GPU) with test-time variants → RTMW referee scores the candidates → best / fused pose, disputed joints down-weighted. Several people per photo. |
| `mediapipe-legacy-cpu`      | The previous pipeline (whole image ≤ 1000 px, CPU). Kept until the parity test passes.                                                                                                                                                                     |

Accuracy modes (Scan Settings): **Fast** (base crop only), **Balanced** (base + flip + referee),
**Max** (adds a 1.4× crop and 90°/180°/270° rotations when the referee disagrees or the torso is not upright).
Search has a **Strictness** slider (joint visibility needed for a match; 0.01 = old behaviour) and can hide
low-quality detections. Existing `data.db` files keep working: they are backed up and migrated on first open,
and "Rescan with current engine" upgrades a folder when you want.

## Project setup

Node 22.12+ for both packages.

```
cd ui && npm install && npm run assets     # copies MediaPipe Tasks into public/assets/tasks-vision and downloads the model
cd server && npm install
```

`npm run assets` pins hashes in `ui/tasks-vision.lock.json` on first run: commit that file.
Without `server/models` the Tasks engine still runs, on whole images and without the referee.

Setup Python 3.12 virtual environment (Windows Powershell steps)

```
py -3.12 -m venv .venv-tools
.\.venv-tools\Scripts\Activate.ps1
python -m pip install --upgrade pip
python -m pip install "torch==2.14.*" "torchvision==0.29.*" --index-url https://download.pytorch.org/whl/cu126
python -m pip install -r tools/requirements-pascal.txt
python -m pip install rtmlib==0.0.16 --no-deps
python tools/check_gpu.py
python tools/fetch_models.py			   # detector + RTMW referee → server/models (SHA-256 checked)
```

## Development

In `/ui`

```
npm run dev
```

In `/server`

```
npm run build
```

then

```
npm run dev
```

Tests: `npm test` in `/ui` and in `/server`. Golden-set evaluation: see `tools/golden/README.md`.
Developer GPU environment (PyTorch for Pascal, never shipped): `tools/requirements-pascal.txt`, then
`python tools/check_gpu.py`.

## Build

In `/ui`

```
npm run build
```

In `/server`

```
npm run pack
```

This builds `dist/PoseSearch.exe` (node22-win-x64, @yao-pkg/pkg) and stages `dist/native/`
(better-sqlite3, sharp, onnxruntime-node with DirectML.dll) and `dist/models/`. Ship all three together;
native binaries cannot live inside the pkg snapshot. Run `npm run pack` on Windows so the Windows binaries
are installed. Your own Node.js version doesn't matter: `better-sqlite3` is fetched for the exe's Node.js 22,
and the build ends with a self-test of the exe (`[native] … ok` for all three modules).
If the exe ever reports a server error, its console window shows the cause (`[native] … FAILED`).
