/*
 * Scan settings (guide §11), persisted in localStorage.
 */
import {reactive, watch} from 'vue';
import {AccuracyMode, DEFAULT_THRESHOLDS} from '../pose/scoring';

export const ENGINE_TASKS = 'blazepose-tasks';
export const ENGINE_LEGACY = 'mediapipe-legacy-cpu';
export type EngineId = typeof ENGINE_TASKS | typeof ENGINE_LEGACY;

export type ScanSettings = {
    engine: EngineId;
    accuracyMode: AccuracyMode;
    /** Prefer the WebGL2 GPU delegate for BlazePose (falls back to the CPU with a warning). */
    preferGpu: boolean;
    gpuWorkers: 1 | 2;
    detectorInput: 640 | 960;
    referee: boolean;
    /** Recycle each worker after this many BlazePose runs. */
    recycleEvery: number;
    minPersonScore: number;
    minPersonAreaRatio: number;
    /** Agreement above which no escalation is needed (and base/flip may be averaged). */
    agreementGood: number;
    /** Agreement below which a person is stored with quality = 'low'. */
    agreementFloor: number;
    /** Long side of person crops sent to BlazePose. */
    cropMaxSide: number;
    /** Legacy engine only: the §4.1 experiment (useCpuInference: false, 1–2 workers). */
    legacyGpuExperiment: boolean;
    /** Skip the detector and run BlazePose on whole images (golden-set parity runs). */
    forceFullImage?: boolean;
};

export const DEFAULT_SCAN_SETTINGS: ScanSettings = {
    engine: ENGINE_TASKS,
    accuracyMode: 'balanced',
    preferGpu: true,
    gpuWorkers: 1,
    detectorInput: 640,
    referee: true,
    recycleEvery: 500,
    minPersonScore: 0.5,
    minPersonAreaRatio: 0.15,
    agreementGood: DEFAULT_THRESHOLDS.good,
    agreementFloor: DEFAULT_THRESHOLDS.floor,
    cropMaxSide: 1024,
    legacyGpuExperiment: false,
};

const KEY = 'pose-search-scan-settings';

function load(): ScanSettings {
    try {
        const saved = JSON.parse(localStorage.getItem(KEY) || '{}');
        return {...DEFAULT_SCAN_SETTINGS, ...saved};
    } catch (e) {
        return {...DEFAULT_SCAN_SETTINGS};
    }
}

const settings = reactive<ScanSettings>(load());

watch(settings, value => {
    try {
        localStorage.setItem(KEY, JSON.stringify(value));
    } catch (e) {
        // storage unavailable: settings still work for this session
    }
}, {deep: true});

export function useScanSettings() {
    return settings;
}

export function resetScanSettings() {
    Object.assign(settings, DEFAULT_SCAN_SETTINGS);
}
