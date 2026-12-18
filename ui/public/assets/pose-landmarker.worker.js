// BlazePose (MediaPipe Tasks PoseLandmarker, heavy) in a module worker.
//
// Messages in:   {type: 'init', preferGpu, numPoses?, minPoseDetectionConfidence?, minPosePresenceConfidence?}
//                {type: 'detect', id, bitmap}      (the ImageBitmap is transferred and closed here)
//                {type: 'close'}
// Messages out:  {type: 'ready', delegate, warning?} | {type: 'init-error', message}
//                {type: 'result', id, poses, delegate} | {type: 'error', id, message}
//                {type: 'delegate-changed', delegate, warning} | {type: 'closed'}
//
// poses use the stored convention, identical to the legacy worker:
//   normalized [x, y, -z], world [x, -y, -z], visibility from `visibility`.
import {FilesetResolver, PoseLandmarker} from '/assets/tasks-vision/vision_bundle.mjs';

const BASE = '/assets/tasks-vision';
let landmarker = null;
let delegateInUse = null;
let options = null;
let succeeded = 0;
let moduleFactory = null;

// In a module worker importScripts() throws, so the ES-module build of the WASM loader is used
// (forVisionTasks(..., true)); it sets globalThis.ModuleFactory when import()ed. The task consumes
// and clears that global, and a second import() of the same URL is a cached no-op, so a second
// landmarker in this worker (GPU → CPU fallback) would fail with "ModuleFactory not set".
// Keep the factory and put it back before every createFromOptions().
async function provideModuleFactory() {
    if (!moduleFactory) {
        const mod = await import(BASE + '/wasm/vision_wasm_module_internal.js');
        moduleFactory = mod.default || self.ModuleFactory;
    }
    self.ModuleFactory = moduleFactory;
}

async function make(delegate) {
    await provideModuleFactory();
    const fileset = await FilesetResolver.forVisionTasks(BASE + '/wasm', true);
    return PoseLandmarker.createFromOptions(fileset, {
        baseOptions: {modelAssetPath: BASE + '/pose_landmarker_heavy.task', delegate},
        // The GPU delegate needs a canvas inside a worker.
        canvas: delegate === 'GPU' ? new OffscreenCanvas(1, 1) : undefined,
        runningMode: 'IMAGE',
        numPoses: options.numPoses || 1,
        // Low thresholds: the referee filters false positives.
        minPoseDetectionConfidence: options.minPoseDetectionConfidence ?? 0.3,
        minPosePresenceConfidence: options.minPosePresenceConfidence ?? 0.3,
        outputSegmentationMasks: false,
    });
}

async function init(preferGpu) {
    let warning = null;
    if (preferGpu) {
        try {
            landmarker = await make('GPU');
            delegateInUse = 'GPU';
            return {warning};
        } catch (e) {
            warning = 'GPU delegate failed to start in a worker, using the CPU: ' + (e && e.message || e);
        }
    }
    landmarker = await make('CPU');
    delegateInUse = 'CPU';
    return {warning};
}

function convert(result) {
    const poses = [];
    const n = result && result.landmarks ? result.landmarks.length : 0;
    for (let p = 0; p < n; ++p) {
        const lm = result.landmarks[p];
        const wl = result.worldLandmarks[p];
        if (!lm || lm.length !== 33 || !wl || wl.length !== 33) continue;
        poses.push({
            normalized: lm.map(l => [l.x, l.y, -l.z]),
            world: wl.map(l => [l.x, -l.y, -l.z]),
            visibility: lm.map(l => l.visibility || 0),
        });
    }
    return poses;
}

self.onmessage = async function (e) {
    const msg = e.data || {};
    if (msg.type === 'init') {
        options = msg;
        try {
            const {warning} = await init(!!msg.preferGpu);
            postMessage({type: 'ready', delegate: delegateInUse, warning});
        } catch (err) {
            postMessage({type: 'init-error', message: String(err && err.message || err)});
        }
        return;
    }
    if (msg.type === 'detect') {
        const bitmap = msg.bitmap;
        try {
            let result;
            try {
                result = landmarker.detect(bitmap);
            } catch (err) {
                // Some drivers create the GPU context fine but fail on the first inference.
                if (delegateInUse === 'GPU' && succeeded === 0) {
                    try { landmarker.close(); } catch (ignored) { /* already broken */ }
                    landmarker = await make('CPU');
                    delegateInUse = 'CPU';
                    postMessage({
                        type: 'delegate-changed', delegate: 'CPU',
                        warning: 'GPU inference failed, switched to the CPU: ' + (err && err.message || err),
                    });
                    result = landmarker.detect(bitmap);
                } else {
                    throw err;
                }
            }
            succeeded++;
            postMessage({type: 'result', id: msg.id, poses: convert(result), delegate: delegateInUse});
        } catch (err) {
            postMessage({type: 'error', id: msg.id, message: String(err && err.message || err)});
        } finally {
            if (bitmap && bitmap.close) bitmap.close();
        }
        return;
    }
    if (msg.type === 'close') {
        try {
            if (landmarker) landmarker.close();
        } catch (ignored) {
            // worker is terminated next anyway
        }
        landmarker = null;
        postMessage({type: 'closed'});
    }
};
