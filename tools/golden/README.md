# Golden evaluation set (guide §3)

Developer-only. Nothing here is shipped.

```
tools/golden/
  images/                     ~300 photos you choose (sub-folders are fine)
  manifest.json               { "images": { "<file>": ["normal", "inverted", ...] } }   (see manifest.example.json)
  results/<preset>/<file>.json   per-image dumps written by the golden runner
  results/<preset>/_run.json     images/sec, stage timing, delegate / EP of that run
  verdicts.json               { "<preset>": { "<file>": "correct" | "partly" | "wrong" } }
  overlays/                   PNGs from overlay.py
```

Categories: `normal`, `yoga/floor`, `inverted`, `occluded`, `small-subject`, `multi-person`, `high-res`.
You can also tag images on the review page.

## Workflow

1. Put the images in `images/`. Start the server in development (`/server`: `npm run build && npm run dev`;
   the `/golden` endpoints switch on because this folder exists — or set `GOLDEN_DIR`) and the UI (`/ui`: `npm run dev`).
2. Open `http://localhost:1141/golden.html`.
3. **Run engine** with preset `legacy-cpu` first: this is the Phase 1 baseline (the original pipeline).
   Then `tasks-cpu-full`, `tasks-gpu-full` (parity), and `tasks-gpu-fast` / `-balanced` / `-max`.
   Runs are sequential, so per-image times are comparable.
4. **Review**: pick engine A and B, mark each overlay correct / partly / wrong. "show referee" draws the
   RTMW points mapped to the 33 BlazePose indices: use it to confirm the face and hand left/right mapping
   (orange = subject's left, blue = right).
5. Numbers:

```
node tools/golden/parity.mjs --engines tasks-gpu-full,tasks-cpu-full,legacy-cpu    # §4.4 parity, exit 1 on failure
node tools/golden/parity.mjs --exact legacy-cpu --db "<folder>/.pose_search/data.db.bak-<timestamp>"
                                                                                    # acceptance 1 (≤ 1e-5 vs the old app's stored features)
node tools/golden/report.mjs --baseline legacy-cpu                                  # acceptance 3, per category and mode, + images/sec
python tools/golden/overlay.py --a legacy-cpu --b tasks-gpu-max --category inverted # PNG sheets for offline review
```

`parity.mjs --exact A --baseline B` compares two dumps instead (e.g. two `legacy-cpu` runs).
