/*
 * BlazePose 33-landmark conventions used everywhere in the app.
 *
 * Stored format per landmark: [nx, ny, nz, wx, wy, wz, visibility]
 *   normalized = [x, y, -z]   (x, y in [0, 1] of the full oriented image; z on the scale of x)
 *   world      = [x, -y, -z]  (metres, hip-centred)
 * The engines below all produce candidates in this stored convention.
 */

export const NUM_OF_LANDMARKS = 33;

export type Vec2 = [number, number];
export type Vec3 = [number, number, number];

export type PoseCandidate = {
    normalized: Vec3[];
    world: Vec3[];
    visibility: number[];
};

/** Left/right landmark pairs (subject's left and right). */
export const LR_PAIRS: [number, number][] = [
    [1, 4], [2, 5], [3, 6], [7, 8], [9, 10],
    [11, 12], [13, 14], [15, 16], [17, 18], [19, 20], [21, 22],
    [23, 24], [25, 26], [27, 28], [29, 30], [31, 32],
];

export const LR_PERMUTATION: number[] = (() => {
    const p = Array.from({length: NUM_OF_LANDMARKS}, (_, i) => i);
    for (const [a, b] of LR_PAIRS) {
        p[a] = b;
        p[b] = a;
    }
    return p;
})();

export function cloneCandidate(c: PoseCandidate): PoseCandidate {
    return {
        normalized: c.normalized.map(p => [p[0], p[1], p[2]] as Vec3),
        world: c.world.map(p => [p[0], p[1], p[2]] as Vec3),
        visibility: [...c.visibility],
    };
}

/** Swap every L/R pair (normalized, world and visibility together). */
export function swapLeftRight(c: PoseCandidate): PoseCandidate {
    const out = cloneCandidate(c);
    for (let i = 0; i < NUM_OF_LANDMARKS; ++i) {
        const j = LR_PERMUTATION[i];
        out.normalized[i] = [c.normalized[j][0], c.normalized[j][1], c.normalized[j][2]];
        out.world[i] = [c.world[j][0], c.world[j][1], c.world[j][2]];
        out.visibility[i] = c.visibility[j];
    }
    return out;
}

/** Element-wise mean of candidates (normalized, z, world and visibility). */
export function averageCandidates(cands: PoseCandidate[]): PoseCandidate {
    const n = cands.length;
    const out = cloneCandidate(cands[0]);
    for (let i = 0; i < NUM_OF_LANDMARKS; ++i) {
        for (let k = 0; k < 3; ++k) {
            let sn = 0, sw = 0;
            for (const c of cands) {
                sn += c.normalized[i][k];
                sw += c.world[i][k];
            }
            out.normalized[i][k] = sn / n;
            out.world[i][k] = sw / n;
        }
        let sv = 0;
        for (const c of cands) sv += c.visibility[i];
        out.visibility[i] = sv / n;
    }
    return out;
}

/** Tasks/legacy landmark lists → stored convention. Must match the legacy worker exactly. */
export function fromMediaPipe(
    landmarks: { x: number, y: number, z: number, visibility?: number }[],
    worldLandmarks: { x: number, y: number, z: number }[],
): PoseCandidate {
    return {
        normalized: landmarks.map(l => [l.x, l.y, -l.z] as Vec3),
        world: worldLandmarks.map(l => [l.x, -l.y, -l.z] as Vec3),
        visibility: landmarks.map(l => l.visibility || 0),
    };
}

/** Flat Float32Array(33 * 7) in the stored layout. */
export function packLandmarks(c: PoseCandidate): Float32Array {
    const out = new Float32Array(NUM_OF_LANDMARKS * 7);
    for (let j = 0; j < NUM_OF_LANDMARKS; ++j) {
        const o = j * 7;
        out[o] = c.normalized[j][0];
        out[o + 1] = c.normalized[j][1];
        out[o + 2] = c.normalized[j][2];
        out[o + 3] = c.world[j][0];
        out[o + 4] = c.world[j][1];
        out[o + 5] = c.world[j][2];
        out[o + 6] = c.visibility[j];
    }
    return out;
}
