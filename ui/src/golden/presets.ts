import {DEFAULT_SCAN_SETTINGS, ENGINE_LEGACY, ENGINE_TASKS, ScanSettings} from '../scan/settings';

/**
 * Engine configurations the golden runner can dump. The *-full presets feed whole images
 * (≤ 1000 px like the legacy engine) for the GPU-vs-CPU parity test (guide §4.4).
 */
export const PRESETS: Record<string, Partial<ScanSettings>> = {
    'legacy-cpu': {engine: ENGINE_LEGACY, legacyGpuExperiment: false},
    'legacy-gpu': {engine: ENGINE_LEGACY, legacyGpuExperiment: true, gpuWorkers: 1},
    'tasks-cpu-full': {engine: ENGINE_TASKS, preferGpu: false, forceFullImage: true, accuracyMode: 'fast', cropMaxSide: 1000},
    'tasks-gpu-full': {engine: ENGINE_TASKS, preferGpu: true, forceFullImage: true, accuracyMode: 'fast', cropMaxSide: 1000},
    'tasks-gpu-fast': {engine: ENGINE_TASKS, preferGpu: true, accuracyMode: 'fast'},
    'tasks-gpu-balanced': {engine: ENGINE_TASKS, preferGpu: true, accuracyMode: 'balanced', referee: true},
    'tasks-gpu-max': {engine: ENGINE_TASKS, preferGpu: true, accuracyMode: 'max', referee: true},
};

export function presetSettings(name: string): ScanSettings {
    return {...DEFAULT_SCAN_SETTINGS, forceFullImage: false, ...PRESETS[name]};
}

export const POSE_CONNECTIONS: [number, number][] = [
    [0, 1], [1, 2], [2, 3], [3, 7], [0, 4], [4, 5], [5, 6], [6, 8], [9, 10],
    [11, 12], [11, 13], [13, 15], [15, 17], [15, 19], [15, 21], [17, 19],
    [12, 14], [14, 16], [16, 18], [16, 20], [16, 22], [18, 20],
    [11, 23], [12, 24], [23, 24], [23, 25], [24, 26], [25, 27], [26, 28],
    [27, 29], [28, 30], [29, 31], [30, 32], [27, 31], [28, 32],
];

/** Subject's left side (odd indices from 1, except the nose) */
export function isLeft(i: number) {
    return [1, 2, 3, 7, 9, 11, 13, 15, 17, 19, 21, 23, 25, 27, 29, 31].includes(i);
}

export type GoldenPerson = {
    landmarks: number[];
    features: Record<string, number[]>;
    /** Features with the pre-FEATURE_VERSION-2 visibility gates (strictness 0.01) applied. */
    featuresLegacyGate: Record<string, number[]>;
    bbox: [number, number, number, number] | null;
    agreement: number | null;
    quality: 'ok' | 'low' | null;
    chosen?: string;
    scores?: Record<string, number | null>;
    variantsRun?: string[];
    swapped?: boolean;
    disputed?: number[];
    referee?: { points: ([number, number] | null)[], scores: number[] } | null;
};

export type GoldenResult = {
    file: string;
    preset: string;
    engine: string;
    engineVersion: string;
    ok: boolean;
    error?: string;
    width: number;
    height: number;
    detected: boolean;
    persons: GoldenPerson[];
    ms: number;
};
