// Legacy engine "mediapipe-legacy-cpu": the deprecated @mediapipe/pose solution (BlazePose heavy).
// Kept selectable until the Tasks engine passes the parity test; don't build new features on it
// (it relies on minified internals such as pose.g and solution.F).
//
// URL flag ?gpu=1 turns off useCpuInference (the 30-minute GPU experiment in guide §4.1).
// Accepts either a bare ImageBitmap (old protocol, replies with the result object) or
// {type: 'init' | 'detect' | 'close', ...} messages (same protocol as pose-landmarker.worker.js).
const POSE_CONFIG = {
    locateFile(path, prefix) {
        return '/assets/@mediapipe/pose/' + path;
    }
};
const USE_GPU = new URLSearchParams(self.location.search).get('gpu') === '1';
self.createMediapipeSolutionsWasm = POSE_CONFIG;
self.createMediapipeSolutionsPackedAssets = POSE_CONFIG;
importScripts(
    '/assets/@mediapipe/pose/pose.js',
    '/assets/@mediapipe/pose/pose_solution_packed_assets_loader.js',
    '/assets/@mediapipe/pose/pose_solution_simd_wasm_bin.js',
);

(function () {
    let pose;
    let detectPoseResults;
    let failed = false;

    async function ensurePose() {
        if (pose) return;
        pose = new Pose(POSE_CONFIG);
        pose.setOptions({
            selfieMode: false,
            modelComplexity: 2,
            smoothLandmarks: false,
            useCpuInference: !USE_GPU
        });

        const solution = pose.g;
        const solutionConfig = solution.g;
        solutionConfig.files = () => [];
        await pose.initialize();
        solution.D = solution.h.GL.currentContext.GLctx;

        const files = solution.F;
        files['pose_landmark_heavy.tflite'] = (await fetch('/assets/@mediapipe/pose/pose_landmark_heavy.tflite')).arrayBuffer();
        files['pose_web.binarypb'] = (await fetch('/assets/@mediapipe/pose/pose_web.binarypb')).arrayBuffer();

        pose.onResults(function onResults(results) {
            detectPoseResults = {
                normalizedLandmarks: results?.poseLandmarks?.map(landmark => ({
                    point: [landmark.x, landmark.y, -landmark.z], visibility: landmark.visibility || 0
                })) || [],
                worldLandmarks: results?.poseWorldLandmarks?.map(landmark => ({
                    point: [landmark.x, -landmark.y, -landmark.z], visibility: landmark.visibility || 0
                })) || [],
            };
        });
    }

    async function detect(bitmap) {
        failed = false;
        try {
            await ensurePose();
            pose.reset();
            try {
                // Reset state before send. If no pose is found, onResults won't fire.
                detectPoseResults = null;
                await pose.send({image: bitmap});
            } finally {
                // Close the ImageBitmap to prevent memory leaks and worker crashes.
                if (bitmap && bitmap.close) {
                    bitmap.close();
                }
            }
        } catch (e) {
            detectPoseResults = null;
            failed = true;
        }
        return detectPoseResults;
    }

    self.onmessage = async function (e) {
        const msg = e.data;
        if (msg && typeof msg.type === 'string') {
            if (msg.type === 'init') {
                postMessage({type: 'ready', delegate: USE_GPU ? 'GPU' : 'CPU'});
            } else if (msg.type === 'close') {
                postMessage({type: 'closed'});
            } else if (msg.type === 'detect') {
                const res = await detect(msg.bitmap);
                if (!res && failed) {
                    postMessage({type: 'error', id: msg.id, message: 'Failed to run model'});
                    return;
                }
                const poses = res && res.normalizedLandmarks.length === 33 ? [{
                    normalized: res.normalizedLandmarks.map(l => l.point),
                    world: res.worldLandmarks.map(l => l.point),
                    visibility: res.normalizedLandmarks.map(l => l.visibility),
                }] : [];
                postMessage({type: 'result', id: msg.id, poses, delegate: USE_GPU ? 'GPU' : 'CPU'});
            }
            return;
        }
        postMessage(await detect(msg));
    };
})();
