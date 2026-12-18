/*
 * Match-time visibility gating (guide §8).
 *
 * Feature buffers are stored without visibility gating (FEATURE_VERSION 2). Before a photo is
 * matched, every feature (or feature half, for left/right buffers) whose joints are not visible
 * enough under the user's Strictness is zeroed in a scratch copy, so the matchers see "missing",
 * exactly as they did when the gating happened in the feature buffers.
 *
 * The confidence formulas are the ones the feature buffers used before. Strictness 0.01 gives
 * gates 0.01 (body) / 0.02 (hands, feet), i.e. the previous behaviour.
 */
import PhotoPoseLandmarks from '../utils/PhotoPoseLandmarks';
import {EXTREMITY_VISIBILITY_ACCEPTABLE_THRESHOLD} from './constants';
import {avg} from './math';
import {FeatureBuffers} from './matcher/PoseMatcher';

type Gate = {
    /** Float offset and length of the gated part within one record's feature slice. */
    offset: number;
    length: number;
    extremity: boolean;
    conf: (v: number[]) => number;
    /** chest/face/crotch used `if (conf < t) skip`; the others used `if (conf >= t) compute` (differs only for NaN). */
    skipIfBelow?: boolean;
};

type FeatureLayout = { step: number, gates: Gate[] };

const body = (offset: number, length: number, conf: (v: number[]) => number): Gate => ({offset, length, extremity: false, conf});
const whole = (conf: (v: number[]) => number): Gate => ({offset: 0, length: 4, extremity: false, conf, skipIfBelow: true});
const ext = (offset: number, length: number, conf: (v: number[]) => number): Gate => ({offset, length, extremity: true, conf});

export const FEATURE_LAYOUTS: { [K in keyof FeatureBuffers]: FeatureLayout } = {
    chest: {step: 4, gates: [whole(v => Math.min(v[12], v[11], v[24], v[23]))]},
    face: {step: 4, gates: [whole(v => Math.min(v[8], v[7], v[10], v[9]))]},
    crotch: {step: 4, gates: [whole(v => Math.min(v[12], v[11], v[24], v[23]))]},
    upperArm: {
        step: 6, gates: [
            body(0, 3, v => Math.min(avg(v[12], v[11], v[23]), avg(v[11], v[13]))),
            body(3, 3, v => Math.min(avg(v[11], v[12], v[24]), avg(v[12], v[14]))),
        ],
    },
    lowerArm: {
        step: 6, gates: [
            body(0, 3, v => Math.min(avg(v[11], v[13]), avg(v[13], v[15]))),
            body(3, 3, v => Math.min(avg(v[12], v[14]), avg(v[14], v[16]))),
        ],
    },
    thigh: {
        step: 6, gates: [
            body(0, 3, v => Math.min(avg(v[11], v[23], v[24]), avg(v[23], v[25]))),
            body(3, 3, v => Math.min(avg(v[12], v[24], v[23]), avg(v[24], v[26]))),
        ],
    },
    calf: {
        step: 6, gates: [
            body(0, 3, v => Math.min(avg(v[23], v[25]), avg(v[25], v[27]))),
            body(3, 3, v => Math.min(avg(v[24], v[26]), avg(v[26], v[28]))),
        ],
    },
    hand: {
        step: 8, gates: [
            ext(0, 4, v => avg(v[15], v[17], v[19], v[21])),
            ext(4, 4, v => avg(v[16], v[18], v[20], v[22])),
        ],
    },
    foot: {
        step: 8, gates: [
            ext(0, 4, v => avg(v[27], v[29], v[31])),
            ext(4, 4, v => avg(v[28], v[30], v[32])),
        ],
    },
};

export function gateThresholds(strictness: number) {
    return {
        body: strictness,
        extremity: Math.max(strictness, EXTREMITY_VISIBILITY_ACCEPTABLE_THRESHOLD),
    };
}

/**
 * Reusable scratch buffers holding one photo's gated features.
 * Matchers are called with these buffers and index 0.
 */
export class GatedFeatureView {
    readonly buffers: FeatureBuffers;
    private body: number;
    private extremity: number;

    constructor(strictness: number) {
        const t = gateThresholds(strictness);
        this.body = t.body;
        this.extremity = t.extremity;
        const buffers: any = {};
        for (const name in FEATURE_LAYOUTS) {
            buffers[name] = new Float32Array(FEATURE_LAYOUTS[name as keyof FeatureBuffers].step);
        }
        this.buffers = buffers;
    }

    /** Copies record `index` of the chunk buffers and zeroes the parts that fail the gates. */
    load(chunk: FeatureBuffers, index: number, photo: PhotoPoseLandmarks): FeatureBuffers {
        const v = photo.visibility;
        for (const name in FEATURE_LAYOUTS) {
            const key = name as keyof FeatureBuffers;
            const {step, gates} = FEATURE_LAYOUTS[key];
            const dst = this.buffers[key];
            const src = chunk[key];
            if (!src) {
                dst.fill(0);
                continue;
            }
            dst.set(src.subarray(index * step, index * step + step));
            for (const g of gates) {
                const threshold = g.extremity ? this.extremity : this.body;
                // Same comparisons as the old feature buffers.
                const conf = g.conf(v);
                const gatedOut = g.skipIfBelow ? conf < threshold : !(conf >= threshold);
                if (gatedOut) dst.fill(0, g.offset, g.offset + g.length);
            }
        }
        return this.buffers;
    }
}
