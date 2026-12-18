/*
 * Model manifest (models/manifest.json next to the exe, or server/models in development).
 * tools/fetch_models.py writes it. Every model file is checked by SHA-256 before it is loaded.
 */
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import {APP_DIR} from './native';

export type DetectorSpec = {
    file: string;
    sha256: string;
    /** 'yolox': raw 0-255 input, no normalisation (rtmlib YOLOX). 'rtmdet': mean/std normalised. */
    kind: 'yolox' | 'rtmdet';
    /** [width, height] of the static input. */
    inputSize: [number, number];
    mean?: [number, number, number] | null;
    std?: [number, number, number] | null;
    channelOrder?: 'bgr' | 'rgb';
    padValue?: number;
    /** rtmlib pads bottom/right ('topleft'); 'center' is also supported. */
    letterboxAlign?: 'topleft' | 'center';
    personClassId?: number;
    scoreThreshold?: number;
    nmsThreshold?: number;
};

export type RefereeSpec = {
    file: string;
    sha256: string;
    /** [width, height], e.g. [288, 384] for RTMW-x. */
    inputSize: [number, number];
    mean: [number, number, number];
    std: [number, number, number];
    channelOrder?: 'bgr' | 'rgb';
    simccSplitRatio?: number;
    /** How the x/y SimCC maxima combine into a score: 'mean' (rtmlib 0.0.16, default) or 'min'. */
    simccScore?: 'mean' | 'min';
    bboxPadding?: number;
    numKeypoints?: number;
};

export type Manifest = {
    /** Detectors keyed by their input side, e.g. { "640": {...}, "960": {...} }. */
    detectors: Record<string, DetectorSpec>;
    referee?: RefereeSpec;
};

export function modelsDir() {
    return process.env.MODELS_DIR || path.join(APP_DIR, 'models');
}

export function loadManifest(): { manifest: Manifest | null, error: string | null } {
    const file = path.join(modelsDir(), 'manifest.json');
    if (!fs.existsSync(file)) {
        return {manifest: null, error: `No model manifest at ${file}. Run tools/fetch_models.py (see README).`};
    }
    try {
        const manifest = JSON.parse(fs.readFileSync(file, 'utf-8')) as Manifest;
        if (!manifest.detectors) manifest.detectors = {};
        return {manifest, error: null};
    } catch (e) {
        return {manifest: null, error: `Invalid ${file}: ${(e as Error).message}`};
    }
}

export async function sha256File(file: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        fs.createReadStream(file)
            .on('data', chunk => hash.update(chunk))
            .on('error', reject)
            .on('end', () => resolve(hash.digest('hex')));
    });
}

/** Resolves the model path, verifying its SHA-256. Throws with a readable message on mismatch. */
export async function verifiedModelPath(spec: { file: string, sha256: string }): Promise<string> {
    const file = path.isAbsolute(spec.file) ? spec.file : path.join(modelsDir(), spec.file);
    if (!fs.existsSync(file)) throw new Error(`Model file missing: ${file}`);
    if (!spec.sha256) throw new Error(`No sha256 for ${spec.file} in manifest.json`);
    const actual = await sha256File(file);
    if (actual.toLowerCase() !== spec.sha256.toLowerCase()) {
        throw new Error(`SHA-256 mismatch for ${file}: expected ${spec.sha256}, got ${actual}`);
    }
    return file;
}
