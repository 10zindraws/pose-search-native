/*
 * Server-side pose helpers: person detector and RTMW referee, both FP32 ONNX in onnxruntime-node
 * (DirectML on Windows, CPU fallback). Sessions are created lazily and kept for the process.
 */
import {decodeForDetector, decodeOriented} from '../imaging';
import {DetectorSpec, loadManifest, RefereeSpec, verifiedModelPath} from '../models';
import {createSession, getOrt, makeTensor, SerialSession} from '../onnx';
import {decodeDetections, RawTensor} from './detector-decode';
import {computeLetterbox, letterboxTensor} from './letterbox';
import {affineCropTensor, bboxXyxyToCs, decodeSimcc, fixAspectRatio} from './rtmw-process';

type Loaded<T> = { spec: T, session: SerialSession };

const preferGpu = process.env.POSE_PREFER_GPU !== '0';
const detectorSessions = new Map<string, Promise<Loaded<DetectorSpec>>>();
let refereeSession: Promise<Loaded<RefereeSpec>> | null = null;
const loadErrors: Record<string, string> = {};

function availableDetectorSides(): number[] {
    const {manifest} = loadManifest();
    if (!manifest) return [];
    return Object.keys(manifest.detectors).map(k => parseInt(k, 10)).filter(n => n > 0).sort((a, b) => a - b);
}

/** Picks the detector for the requested input side, falling back to the nearest available one. */
function pickDetectorKey(requested: number): string {
    const sides = availableDetectorSides();
    if (!sides.length) {
        throw new Error(loadManifest().error || 'No detector in models/manifest.json');
    }
    if (sides.includes(requested)) return String(requested);
    const nearest = sides.reduce((best, s) => Math.abs(s - requested) < Math.abs(best - requested) ? s : best, sides[0]);
    return String(nearest);
}

function getDetector(key: string): Promise<Loaded<DetectorSpec>> {
    let p = detectorSessions.get(key);
    if (!p) {
        p = (async () => {
            const spec = loadManifest().manifest!.detectors[key];
            const file = await verifiedModelPath(spec);
            const session = await createSession(file, {preferGpu});
            delete loadErrors['detector' + key];
            return {spec, session};
        })();
        p.catch(e => {
            loadErrors['detector' + key] = (e as Error).message;
            detectorSessions.delete(key);
        });
        detectorSessions.set(key, p);
    }
    return p;
}

function getReferee(): Promise<Loaded<RefereeSpec>> {
    if (!refereeSession) {
        const p = (async () => {
            const {manifest, error} = loadManifest();
            if (!manifest) throw new Error(error || 'No model manifest');
            if (!manifest.referee) throw new Error('No referee model in models/manifest.json');
            const spec = manifest.referee;
            const file = await verifiedModelPath(spec);
            const session = await createSession(file, {preferGpu});
            delete loadErrors.referee;
            return {spec, session};
        })();
        p.catch(e => {
            loadErrors.referee = (e as Error).message;
            refereeSession = null;
        });
        refereeSession = p;
    }
    return refereeSession;
}

function toRaw(outputs: Record<string, any>, names: readonly string[]): RawTensor[] {
    return names.map(name => ({name, data: outputs[name].data, dims: outputs[name].dims}));
}

export type DetectResult = {
    width: number;
    height: number;
    inputSide: number;
    ep: string;
    persons: { bbox: [number, number, number, number], score: number }[];
    timing: { decodeMs: number, inferMs: number };
};

export async function detectPersons(file: string, requestedSide: number): Promise<DetectResult> {
    const key = pickDetectorKey(requestedSide);
    const {spec, session} = await getDetector(key);
    const [inW, inH] = spec.inputSize;
    const t0 = Date.now();
    const {image, fullWidth, fullHeight} = await decodeForDetector(file, inW, inH);
    const lb = computeLetterbox(fullWidth, fullHeight, inW, inH, spec.letterboxAlign || 'topleft');
    // decodeForDetector already produced floor(W * ratio) x floor(H * ratio) pixels.
    lb.newW = image.width;
    lb.newH = image.height;
    const input = letterboxTensor(image.data, lb, {
        mean: spec.kind === 'yolox' ? null : (spec.mean ?? [103.53, 116.28, 123.675]),
        std: spec.kind === 'yolox' ? null : (spec.std ?? [57.375, 57.12, 58.395]),
        channelOrder: spec.channelOrder || 'bgr',
        padValue: spec.padValue ?? 114,
    });
    const t1 = Date.now();
    const outputs = await session.run({[session.inputNames[0]]: makeTensor(input, [1, 3, inH, inW])});
    const t2 = Date.now();
    const boxes = decodeDetections(toRaw(outputs, session.outputNames), lb, fullWidth, fullHeight, {
        personClassId: spec.personClassId ?? 0,
        scoreThreshold: spec.scoreThreshold ?? 0.3,
        nmsThreshold: spec.nmsThreshold ?? 0.45,
    });
    return {
        width: fullWidth,
        height: fullHeight,
        inputSide: parseInt(key, 10),
        ep: session.ep,
        persons: boxes.map(b => ({
            bbox: [b.box[0], b.box[1], b.box[2] - b.box[0], b.box[3] - b.box[1]],
            score: b.score,
        })),
        timing: {decodeMs: t1 - t0, inferMs: t2 - t1},
    };
}

export type RefereeResult = {
    width: number;
    height: number;
    ep: string;
    persons: { keypoints: [number, number][], scores: number[] }[];
    timing: { decodeMs: number, inferMs: number };
};

/** boxes are [x, y, w, h] in oriented full-image pixels (the detector's person boxes). */
export async function runReferee(file: string, boxes: [number, number, number, number][]): Promise<RefereeResult> {
    const {spec, session} = await getReferee();
    const [inW, inH] = spec.inputSize;
    const t0 = Date.now();
    const img = await decodeOriented(file);
    let decodeMs = Date.now() - t0;
    let inferMs = 0;
    const persons: RefereeResult['persons'] = [];
    for (const [x, y, w, h] of boxes) {
        const t1 = Date.now();
        const cs = bboxXyxyToCs([x, y, x + w, y + h], spec.bboxPadding ?? 1.25);
        const scale = fixAspectRatio(cs.scale, inW / inH);
        const tensor = affineCropTensor(img, cs.center, scale, inW, inH, {
            mean: spec.mean, std: spec.std, channelOrder: spec.channelOrder || 'bgr',
        });
        const t2 = Date.now();
        const outputs = await session.run({[session.inputNames[0]]: makeTensor(tensor, [1, 3, inH, inW])});
        const t3 = Date.now();
        const names = session.outputNames;
        const xName = names.find(n => /simcc_x/i.test(n)) || names[0];
        const yName = names.find(n => /simcc_y/i.test(n)) || names[1];
        const sx = outputs[xName], sy = outputs[yName];
        const decoded = decodeSimcc(sx.data as Float32Array, sx.dims, sy.data as Float32Array, sy.dims,
            cs.center, scale, inW, inH, spec.simccSplitRatio ?? 2.0, spec.simccScore ?? 'mean');
        persons.push(decoded);
        decodeMs += t2 - t1;
        inferMs += t3 - t2;
    }
    return {width: img.width, height: img.height, ep: session.ep, persons, timing: {decodeMs, inferMs}};
}

export async function engineInfo(gpuNames: string[]) {
    const {module: ort, error: ortError} = getOrt();
    const {manifest, error: manifestError} = loadManifest();
    const warnings: string[] = [];
    if (ortError) warnings.push('onnxruntime-node failed to load: ' + ortError);
    if (manifestError) warnings.push(manifestError);

    const describe = async (p: Promise<Loaded<any>> | undefined | null, errKey: string) => {
        if (!p) return {loaded: false, error: loadErrors[errKey] || null};
        try {
            const {session, spec} = await p;
            if (session.warning) warnings.push(session.warning);
            return {loaded: true, ep: session.ep, file: spec.file, inputSize: spec.inputSize};
        } catch (e) {
            return {loaded: false, error: (e as Error).message};
        }
    };

    // Load eagerly so the UI can show the EP before scanning starts.
    let detector: any = {loaded: false, error: 'no detector configured'};
    const sides = manifest ? availableDetectorSides() : [];
    if (manifest && sides.length) {
        const key = String(sides[0]);
        detector = await describe(getDetector(key), 'detector' + key);
    }
    let referee: any = {loaded: false, error: manifest?.referee ? null : 'no referee configured'};
    if (manifest?.referee) referee = await describe(getReferee(), 'referee');

    const ep = detector.loaded ? detector.ep : (referee.loaded ? referee.ep : 'none');
    return {
        onnxRuntime: ort ? (ort as any).env?.versions?.common || 'loaded' : null,
        platform: process.platform,
        ep,
        gpuNames,
        detectorInputSides: sides,
        detector,
        referee,
        warnings: Array.from(new Set(warnings)),
    };
}
