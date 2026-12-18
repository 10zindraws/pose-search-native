/*
 * Scan engines.
 *
 *  mediapipe-legacy-cpu  the original pipeline: whole image shrunk to ≤ 1000 px, legacy @mediapipe/pose
 *                        worker on the CPU (or the §4.1 GPU experiment), one person per photo.
 *  blazepose-tasks       server person detector → full-resolution person crops → BlazePose heavy
 *                        (MediaPipe Tasks, WebGL2 GPU delegate) × test-time variants → RTMW referee
 *                        scoring → choose / fuse → disputed joints down-weighted. Several persons per photo.
 *
 * Both return candidates in the stored convention, normalized to the full oriented image.
 */
import uiPackage from '../../package.json';
import {
    CropRect,
    cropForBox,
    fullImageCrop,
    reprojectFromCrop,
    undoVariant,
    Variant,
    variantSize,
} from '../pose/geometry';
import {PoseCandidate} from '../pose/landmarks';
import {mapRefereeToBlazePose, MappedReferee} from '../pose/rtmw-mapping';
import {AccuracyMode, DetectedPerson, PersonDecision, resolvePerson, selectPersons, VariantSpec} from '../pose/scoring';
import {loadImage} from '../utils/image';
import {BASE_PATH, request} from '../utils/request';
import {ENGINE_LEGACY, ENGINE_TASKS, ScanSettings} from './settings';
import {StageTimer} from './timing';
import {applyVariantTransform} from './variant-canvas';
import {Delegate, WorkerPool} from './WorkerPool';

export const TASKS_VISION_VERSION: string = (uiPackage as any).dependencies['@mediapipe/tasks-vision'];

export type ScannedPerson = {
    candidate: PoseCandidate;
    bbox: [number, number, number, number] | null;
    agreement: number | null;
    quality: 'ok' | 'low' | null;
    decision?: PersonDecision;
    /** Referee mapped to the 33 BlazePose points (debug / golden review only; never stored). */
    referee?: MappedReferee | null;
};

export type ScannedImage = {
    width: number;
    height: number;
    persons: ScannedPerson[];
    /** Server detector input actually used (Tasks engine). */
    detectorInput?: number | null;
    refereeUsed?: boolean;
    fullImageFallback?: boolean;
};

export type EngineStatus = {
    engine: string;
    delegate: Delegate | null;
    serverEp: string | null;
    gpuNames: string[];
    detector: boolean;
    referee: boolean;
    warnings: string[];
};

export interface ScanEngine {
    readonly id: string;
    /** Concurrency the dialog should use for whole images. */
    readonly imagesInFlight: number;

    init(): Promise<EngineStatus>;

    status(): EngineStatus;

    version(): string;

    process(path: string, timer: StageTimer): Promise<ScannedImage>;

    dispose(): Promise<void>;
}

export function fileUrl(path: string) {
    return BASE_PATH + '/fs/file?path=' + encodeURIComponent(path);
}

// ── Legacy engine ───────────────────────────────────────────────────────────

const LEGACY_MAX_SIZE = 1000;

async function legacyBitmap(image: HTMLImageElement): Promise<ImageBitmap> {
    if (image.width > LEGACY_MAX_SIZE || image.height > LEGACY_MAX_SIZE) {
        const scale = LEGACY_MAX_SIZE / Math.max(image.width, image.height);
        const width = Math.floor(image.width * scale);
        const height = Math.floor(image.height * scale);
        try {
            return await createImageBitmap(image, {resizeWidth: width, resizeHeight: height, resizeQuality: 'low'});
        } catch (e) {
            const canvas = new OffscreenCanvas(width, height);
            const ctx = canvas.getContext('2d')!;
            ctx.drawImage(image, 0, 0, width, height);
            return await createImageBitmap(canvas);
        }
    }
    return await createImageBitmap(image);
}

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
    return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(what + ' timeout')), ms))]);
}

export class LegacyEngine implements ScanEngine {
    readonly id = ENGINE_LEGACY;
    readonly imagesInFlight: number;
    private pool: WorkerPool;
    private gpu: boolean;

    constructor(private settings: ScanSettings) {
        this.gpu = settings.legacyGpuExperiment;
        const cpuWorkers = navigator.hardwareConcurrency ? Math.min(navigator.hardwareConcurrency, 16) : 4;
        const size = this.gpu ? settings.gpuWorkers : cpuWorkers;
        this.imagesInFlight = size * 2;
        this.pool = new WorkerPool({
            url: '/assets/detect-pose.worker.js' + (this.gpu ? '?gpu=1' : ''),
            type: 'classic',
            size,
            // The legacy solution leaks ~1 MB per image; it used to be recycled every 200 images.
            recycleEvery: Math.min(200, settings.recycleEvery),
            initMessage: {},
            taskTimeoutMs: 15000,
        });
    }

    async init() {
        await this.pool.ready();
        return this.status();
    }

    status(): EngineStatus {
        return {
            engine: this.id + (this.gpu ? ' (GPU experiment)' : ''),
            delegate: this.pool.delegate,
            serverEp: null,
            gpuNames: [],
            detector: false,
            referee: false,
            warnings: [...this.pool.warnings],
        };
    }

    version() {
        return '@mediapipe/pose@0.5.1635988162;pose_landmark_heavy' + (this.gpu ? ';gpu-experiment' : '');
    }

    async process(path: string, timer: StageTimer): Promise<ScannedImage> {
        const image = await timer.time('fetch+decode', () => loadImage(fileUrl(path)));
        const bitmap = await timer.time('bitmap', () => withTimeout(legacyBitmap(image), 15000, 'createImageBitmap'));
        const poses = await timer.time('inference', () => this.pool.detect(bitmap));
        return {
            width: image.width,
            height: image.height,
            persons: poses.slice(0, 1).map(candidate => ({candidate, bbox: null, agreement: null, quality: null})),
        };
    }

    dispose() {
        return this.pool.dispose();
    }
}

// ── Tasks engine ────────────────────────────────────────────────────────────

type CropSource = { bitmap: ImageBitmap, rect: CropRect, width: number, height: number };

async function fetchCrop(path: string, rect: CropRect, maxSide: number): Promise<CropSource> {
    const q = `path=${encodeURIComponent(path)}&x=${rect.x}&y=${rect.y}&w=${rect.w}&h=${rect.h}&max=${maxSide}&format=raw`;
    const res = await request('/fs/crop?' + q);
    if (!res.ok) throw new Error(`crop failed: ${res.status} ${await res.text()}`);
    const width = parseInt(res.headers.get('X-Width') || '0', 10);
    const height = parseInt(res.headers.get('X-Height') || '0', 10);
    const [x, y, w, h] = (res.headers.get('X-Crop') || '').split(',').map(Number);
    const buf = new Uint8ClampedArray(await res.arrayBuffer());
    if (!width || !height || buf.length !== width * height * 4) throw new Error('crop: unexpected payload');
    const bitmap = await createImageBitmap(new ImageData(buf, width, height));
    // The server rounds/clamps the rectangle: reproject with the one actually cut.
    return {bitmap, rect: {x, y, w, h}, width, height};
}

/** A fresh ImageBitmap of the crop as seen through a variant (the source stays usable). */
async function variantBitmap(src: CropSource, variant: Variant): Promise<ImageBitmap> {
    if (variant === 'base') return createImageBitmap(src.bitmap);
    const cw = src.width, ch = src.height;
    const [vw, vh] = variantSize(variant, cw, ch);
    const canvas = new OffscreenCanvas(vw, vh);
    const ctx = canvas.getContext('2d')!;
    applyVariantTransform(ctx, variant, cw, ch);
    ctx.drawImage(src.bitmap, 0, 0);
    return canvas.transferToImageBitmap();
}

async function postJson(url: string, body: unknown) {
    const res = await request(url, {method: 'post', body: JSON.stringify(body), headers: {'Content-Type': 'application/json'}});
    if (!res.ok) {
        const err = new Error(`${url}: ${res.status} ${await res.text()}`);
        (err as any).status = res.status;
        throw err;
    }
    return res.json();
}

export class TasksEngine implements ScanEngine {
    readonly id = ENGINE_TASKS;
    readonly imagesInFlight: number;
    private pool: WorkerPool;
    private detectorOk = true;
    private refereeOk = true;
    private serverEp: string | null = null;
    private gpuNames: string[] = [];
    private warnings: string[] = [];
    private lastDetectorInput: number | null = null;

    constructor(private settings: ScanSettings) {
        // Keep the GPU queue fed while the server decodes, detects and referees other images.
        this.imagesInFlight = Math.max(2, settings.gpuWorkers * 3);
        this.pool = new WorkerPool({
            url: '/assets/pose-landmarker.worker.js',
            type: 'module',
            size: settings.gpuWorkers,
            recycleEvery: settings.recycleEvery,
            initMessage: {preferGpu: settings.preferGpu, numPoses: 1},
            taskTimeoutMs: 30000,
        });
    }

    private warn(msg: string) {
        if (!this.warnings.includes(msg)) this.warnings.push(msg);
    }

    async init() {
        try {
            const res = await request('/pose/engine-info');
            if (res.ok) {
                const info = await res.json();
                this.serverEp = info.ep;
                this.gpuNames = info.gpuNames || [];
                for (const w of info.warnings || []) this.warn(w);
                this.detectorOk = !!info.detector?.loaded;
                this.refereeOk = !!info.referee?.loaded;
                if (!this.detectorOk) this.warn('Person detector unavailable: BlazePose runs on whole images. ' + (info.detector?.error || ''));
                if (!this.refereeOk && this.settings.referee && this.settings.accuracyMode !== 'fast') {
                    this.warn('Referee unavailable: candidates are not scored. ' + (info.referee?.error || ''));
                }
                if (info.ep === 'cpu') this.warn('The server runs the extra models on the CPU (DirectML unavailable): scanning will be slow.');
            }
        } catch (e) {
            this.warn('Could not query /pose/engine-info: ' + e);
        }
        await this.pool.ready();
        if (this.settings.preferGpu && this.pool.delegate === 'CPU') {
            this.warn('BlazePose is running on the CPU: the WebGL2 GPU delegate could not start in a worker.');
        }
        return this.status();
    }

    status(): EngineStatus {
        return {
            engine: this.id,
            delegate: this.pool.delegate,
            serverEp: this.serverEp,
            gpuNames: this.gpuNames,
            detector: this.detectorOk,
            referee: this.refereeOk && this.settings.referee && this.settings.accuracyMode !== 'fast',
            warnings: [...this.warnings, ...this.pool.warnings],
        };
    }

    version() {
        const s = this.settings;
        const referee = this.refereeOk && s.referee && s.accuracyMode !== 'fast';
        return [
            `tasks-vision@${TASKS_VISION_VERSION}`,
            'pose_landmarker_heavy',
            `mode=${s.accuracyMode}`,
            `delegate=${this.pool.delegate || '?'}`,
            `detector=${this.detectorOk ? (this.lastDetectorInput || s.detectorInput) : 'none'}`,
            `referee=${referee ? 'rtmw' : 'off'}`,
        ].join(';');
    }

    async process(path: string, timer: StageTimer): Promise<ScannedImage> {
        const s = this.settings;
        let W = 0, H = 0;
        let detected: DetectedPerson[] | null = null;
        let detectorInput: number | null = null;

        if (this.detectorOk && !s.forceFullImage) {
            try {
                const det = await timer.time('detect', () =>
                    postJson(`/pose/detect?path=${encodeURIComponent(path)}&input=${s.detectorInput}`, {}));
                W = det.width;
                H = det.height;
                detectorInput = det.inputSide;
                this.lastDetectorInput = det.inputSide;
                if (det.inputSide !== s.detectorInput) {
                    this.warn(`No ${s.detectorInput}-px detector model; using ${det.inputSide} px.`);
                }
                detected = det.persons;
            } catch (e) {
                if ((e as any).status === 503) {
                    this.detectorOk = false;
                    this.warn('Person detector failed, using whole images: ' + (e as Error).message);
                } else {
                    throw e;
                }
            }
        }
        if (!W || !H) {
            const res = await timer.time('image-info', () => request('/fs/image-info?path=' + encodeURIComponent(path)));
            if (!res.ok) throw new Error('Unreadable image: ' + path);
            ({width: W, height: H} = await res.json());
        }

        const selected = detected ? selectPersons(detected, s.minPersonScore, s.minPersonAreaRatio) : [];
        const fullImage = !selected.length;
        // No person found by the detector → as a safety net, run BlazePose once on the whole image.
        const targets: { bbox: [number, number, number, number] }[] = fullImage ? [{bbox: [0, 0, W, H]}] : selected;
        const mode: AccuracyMode = fullImage ? 'fast' : s.accuracyMode;
        const useReferee = this.refereeOk && s.referee && s.accuracyMode !== 'fast';

        const refereeP: Promise<{ persons: { keypoints: [number, number][], scores: number[] }[] } | null> = useReferee
            ? timer.time('referee', () => postJson('/pose/referee', {path, boxes: targets.map(t => t.bbox)}))
                .catch(e => {
                    if ((e as any).status === 503) this.refereeOk = false;
                    this.warn('Referee failed: ' + (e as Error).message);
                    return null;
                })
            : Promise.resolve(null);

        const persons = await Promise.all(targets.map(async (target, i) => {
            const crops = new Map<number, Promise<CropSource>>();
            const getCrop = (scale: number) => {
                let p = crops.get(scale);
                if (!p) {
                    const rect = fullImage ? fullImageCrop(W, H) : cropForBox(target.bbox, W, H, {scale});
                    p = timer.time('crop', () => fetchCrop(path, rect, s.cropMaxSide));
                    crops.set(scale, p);
                }
                return p;
            };
            const run = async (spec: VariantSpec): Promise<PoseCandidate | null> => {
                const src = await getCrop(spec.cropScale);
                const bitmap = await variantBitmap(src, spec.variant);
                const poses = await timer.time('inference', () => this.pool.detect(bitmap));
                if (!poses.length) return null;
                const inCrop = undoVariant(poses[0], spec.variant, src.width, src.height);
                return reprojectFromCrop(inCrop, src.rect, W, H);
            };
            const referee: Promise<MappedReferee | null> = refereeP.then(r => {
                const p = r?.persons?.[i];
                return p ? mapRefereeToBlazePose(p.keypoints, p.scores) : null;
            });
            referee.catch(() => null);
            try {
                const decision = await resolvePerson({
                    mode, run, referee, box: target.bbox, imageW: W, imageH: H,
                    thresholds: {good: s.agreementGood, floor: s.agreementFloor},
                });
                if (!decision) return null;
                const person: ScannedPerson = {
                    candidate: decision.candidate,
                    bbox: fullImage ? null : target.bbox,
                    agreement: decision.agreement,
                    quality: decision.quality,
                    decision,
                    referee: await referee,
                };
                return person;
            } finally {
                for (const p of crops.values()) p.then(c => c.bitmap.close()).catch(() => undefined);
            }
        }));

        return {
            width: W,
            height: H,
            persons: persons.filter((p): p is ScannedPerson => !!p),
            detectorInput,
            refereeUsed: useReferee && !!(await refereeP),
            fullImageFallback: fullImage,
        };
    }

    dispose() {
        return this.pool.dispose();
    }
}

export function createEngine(settings: ScanSettings): ScanEngine {
    // Snapshot the settings so a change mid-scan doesn't mix configurations.
    const snapshot = {...settings};
    return snapshot.engine === ENGINE_LEGACY ? new LegacyEngine(snapshot) : new TasksEngine(snapshot);
}
