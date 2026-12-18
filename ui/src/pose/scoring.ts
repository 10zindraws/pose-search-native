/*
 * Agreement between BlazePose candidates and the RTMW referee, and the per-person decision
 * (guide §7.3–7.4). Everything here is pure and unit-tested.
 *
 * The referee is only used to *judge* BlazePose: its x/y are never copied into the landmarks,
 * because they would no longer match BlazePose's z and world coordinates.
 */
import {Box, ROTATION_VARIANTS, toPixels, Variant} from './geometry';
import {averageCandidates, NUM_OF_LANDMARKS, PoseCandidate, swapLeftRight, Vec2} from './landmarks';
import {MappedReferee} from './rtmw-mapping';

/** COCO keypoint sigmas placed on BlazePose indices; hands, feet and extra face points use 0.025. */
export const OKS_SIGMAS: number[] = (() => {
    const s = new Array(NUM_OF_LANDMARKS).fill(0.025);
    s[0] = 0.026;
    s[2] = s[5] = 0.025;
    s[7] = s[8] = 0.035;
    s[11] = s[12] = 0.079;
    s[13] = s[14] = 0.072;
    s[15] = s[16] = 0.062;
    s[23] = s[24] = 0.107;
    s[25] = s[26] = 0.087;
    s[27] = s[28] = 0.089;
    return s;
})();

/** Body joints (COCO-17 equivalents) weigh 1; hand, foot and extra face points weigh 0.5. */
export const OKS_WEIGHTS: number[] = (() => {
    const w = new Array(NUM_OF_LANDMARKS).fill(0.5);
    for (const i of [0, 2, 5, 7, 8, 11, 12, 13, 14, 15, 16, 23, 24, 25, 26, 27, 28]) w[i] = 1;
    return w;
})();

export type AccuracyMode = 'fast' | 'balanced' | 'max';

export type Thresholds = {
    /** Referee joints below this confidence are ignored. */
    minRefereeConf: number;
    /** "Good" agreement: above it no escalation is needed and base/flip may be averaged. */
    good: number;
    /** Below this the person is stored with quality = 'low'. */
    floor: number;
    /** base and flip agree when their median 2D difference is below this fraction of the box diagonal. */
    agreeFrac: number;
    /** Apply the L/R swap if it raises the score by more than this. */
    swapGain: number;
    /** A joint further than this fraction of the box diagonal from a confident referee joint is disputed. */
    disputeFrac: number;
    /** Visibility cap for disputed joints. */
    disputedVisibility: number;
    /** Escalate to rotations when the referee's torso is further than this from upright (degrees). */
    torsoDeg: number;
    /** Extra crop scale for the `scale` variant. */
    scaleVariant: number;
};

export const DEFAULT_THRESHOLDS: Thresholds = {
    minRefereeConf: 0.4,
    good: 0.6,
    floor: 0.3,
    agreeFrac: 0.02,
    swapGain: 0.1,
    disputeFrac: 0.15,
    disputedVisibility: 0.05,
    torsoDeg: 60,
    scaleVariant: 1.4,
};

export function boxArea(box: Box) {
    return Math.max(1, box[2] * box[3]);
}

export function boxDiagonal(box: Box) {
    return Math.hypot(box[2], box[3]);
}

/**
 * OKS-style similarity in [0, 1] between candidate pixels and the mapped referee, over the joints
 * where the referee is confident. Returns null if no joint qualifies.
 */
export function oks(pixels: Vec2[], ref: MappedReferee, box: Box, minConf: number): number | null {
    const area = boxArea(box);
    let num = 0, den = 0;
    for (let i = 0; i < NUM_OF_LANDMARKS; ++i) {
        const r = ref.points[i];
        if (!r || !(ref.scores[i] >= minConf)) continue;
        const p = pixels[i];
        const dx = p[0] - r[0], dy = p[1] - r[1];
        const k = 2 * OKS_SIGMAS[i];
        const e = (dx * dx + dy * dy) / (2 * area * k * k);
        num += OKS_WEIGHTS[i] * Math.exp(-e);
        den += OKS_WEIGHTS[i];
    }
    return den > 0 ? num / den : null;
}

export function median(values: number[]) {
    if (!values.length) return NaN;
    const s = [...values].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

export function medianPixelDistance(a: Vec2[], b: Vec2[]) {
    const d: number[] = [];
    for (let i = 0; i < Math.min(a.length, b.length); ++i) d.push(Math.hypot(a[i][0] - b[i][0], a[i][1] - b[i][1]));
    return median(d);
}

/** Angle in degrees between the referee's hips→shoulders vector and "up"; null if not confident. */
export function torsoAngleDeg(ref: MappedReferee, minConf: number): number | null {
    const ids = [11, 12, 23, 24];
    if (ids.some(i => !ref.points[i] || !(ref.scores[i] >= minConf))) return null;
    const p = (i: number) => ref.points[i]!;
    const sx = (p(11)[0] + p(12)[0]) / 2, sy = (p(11)[1] + p(12)[1]) / 2;
    const hx = (p(23)[0] + p(24)[0]) / 2, hy = (p(23)[1] + p(24)[1]) / 2;
    const vx = sx - hx, vy = sy - hy;
    const len = Math.hypot(vx, vy);
    if (len < 1e-6) return null;
    // Up is (0, -1) in image coordinates.
    const cos = Math.max(-1, Math.min(1, -vy / len));
    return Math.acos(cos) * 180 / Math.PI;
}

/** Caps the visibility of joints that a confident referee places far away. Returns their indices. */
export function markDisputed(c: PoseCandidate, pixels: Vec2[], ref: MappedReferee, box: Box, t: Thresholds): number[] {
    const limit = t.disputeFrac * boxDiagonal(box);
    const disputed: number[] = [];
    for (let i = 0; i < NUM_OF_LANDMARKS; ++i) {
        const r = ref.points[i];
        if (!r || !(ref.scores[i] >= t.minRefereeConf)) continue;
        const d = Math.hypot(pixels[i][0] - r[0], pixels[i][1] - r[1]);
        if (d > limit) {
            c.visibility[i] = Math.min(c.visibility[i], t.disputedVisibility);
            disputed.push(i);
        }
    }
    return disputed;
}

export type VariantSpec = { name: string, variant: Variant, cropScale: number };

export const BASE: VariantSpec = {name: 'base', variant: 'base', cropScale: 1};
export const FLIP: VariantSpec = {name: 'flip', variant: 'flip', cropScale: 1};

export function escalationSpecs(t: Thresholds): VariantSpec[] {
    return [
        {name: 'scale', variant: 'base', cropScale: t.scaleVariant},
        ...ROTATION_VARIANTS.map(v => ({name: v, variant: v, cropScale: 1})),
    ];
}

export type PersonDecision = {
    candidate: PoseCandidate;
    /** OKS-style agreement with the referee, or null without a (confident) referee. */
    agreement: number | null;
    quality: 'ok' | 'low' | null;
    chosen: string;
    scores: Record<string, number | null>;
    variantsRun: string[];
    swapped: boolean;
    disputed: number[];
    torsoDeg: number | null;
};

export type ResolveInput = {
    mode: AccuracyMode;
    /** Runs BlazePose for a variant and returns a full-image-normalized candidate (or null). */
    run: (spec: VariantSpec) => Promise<PoseCandidate | null>;
    /** The mapped referee, or a promise of it (BlazePose base/flip start while it is computed). */
    referee: MappedReferee | null | Promise<MappedReferee | null>;
    box: Box;
    imageW: number;
    imageH: number;
    thresholds?: Partial<Thresholds>;
};

export async function resolvePerson(input: ResolveInput): Promise<PersonDecision | null> {
    const t: Thresholds = {...DEFAULT_THRESHOLDS, ...(input.thresholds || {})};
    const {box, imageW, imageH} = input;
    const cands: Record<string, PoseCandidate> = {};
    const scores: Record<string, number | null> = {};
    const order: string[] = [];
    let referee: MappedReferee | null = null;

    const score = (c: PoseCandidate) => referee ? oks(toPixels(c, imageW, imageH), referee, box, t.minRefereeConf) : null;

    async function runAll(specs: VariantSpec[]) {
        const results = await Promise.all(specs.map(s => input.run(s).catch(() => null)));
        specs.forEach((s, i) => {
            const c = results[i];
            if (!c) return;
            cands[s.name] = c;
            order.push(s.name);
        });
    }

    const [, ref] = await Promise.all([
        runAll(input.mode === 'fast' ? [BASE] : [BASE, FLIP]),
        Promise.resolve(input.referee).catch(() => null),
    ]);
    referee = ref;
    for (const n of order) scores[n] = score(cands[n]);

    const torso = referee ? torsoAngleDeg(referee, t.minRefereeConf) : null;
    if (input.mode === 'max' && referee) {
        const known = order.map(n => scores[n]).filter((s): s is number => s != null);
        const best = known.length ? Math.max(...known) : null;
        if (best == null || best < t.good || (torso != null && torso > t.torsoDeg)) {
            const before = order.length;
            await runAll(escalationSpecs(t));
            for (const n of order.slice(before)) scores[n] = score(cands[n]);
        }
    }
    if (!order.length) return null;

    const diag = boxDiagonal(box);
    let chosenName: string;
    let chosen: PoseCandidate;
    const base = cands.base, flip = cands.flip;
    const agree = base && flip
        && medianPixelDistance(toPixels(base, imageW, imageH), toPixels(flip, imageW, imageH)) < t.agreeFrac * diag;
    const haveScores = order.some(n => scores[n] != null);

    if (agree && (!haveScores || (scores.base! >= t.good && scores.flip! >= t.good))) {
        chosenName = 'base+flip';
        chosen = averageCandidates([base!, flip!]);
    } else if (haveScores) {
        chosenName = order.reduce((best, n) => (scores[n] ?? -1) > (scores[best] ?? -1) ? n : best, order[0]);
        chosen = cands[chosenName];
    } else {
        chosenName = base ? 'base' : order[0];
        chosen = cands[chosenName];
    }

    let agreement = haveScores ? score(chosen) : null;
    let swapped = false;
    let disputed: number[] = [];
    if (referee && agreement != null) {
        const alt = swapLeftRight(chosen);
        const altScore = score(alt);
        if (altScore != null && altScore - agreement > t.swapGain) {
            chosen = alt;
            agreement = altScore;
            swapped = true;
        }
        // Work on a copy so callers' candidates stay untouched.
        chosen = {normalized: chosen.normalized, world: chosen.world, visibility: [...chosen.visibility]};
        disputed = markDisputed(chosen, toPixels(chosen, imageW, imageH), referee, box, t);
    }

    return {
        candidate: chosen,
        agreement,
        quality: agreement == null ? null : (agreement < t.floor ? 'low' : 'ok'),
        chosen: chosenName,
        scores,
        variantsRun: order,
        swapped,
        disputed,
        torsoDeg: torso,
    };
}

export type DetectedPerson = { bbox: Box, score: number };

/** Persons worth processing: score ≥ minScore and area ≥ minAreaRatio of the largest such person. */
export function selectPersons(persons: DetectedPerson[], minScore: number, minAreaRatio: number): DetectedPerson[] {
    const ok = persons.filter(p => p.score >= minScore);
    if (!ok.length) return [];
    const largest = Math.max(...ok.map(p => p.bbox[2] * p.bbox[3]));
    return ok
        .filter(p => p.bbox[2] * p.bbox[3] >= minAreaRatio * largest)
        .sort((a, b) => b.bbox[2] * b.bbox[3] - a.bbox[2] * a.bbox[3]);
}
