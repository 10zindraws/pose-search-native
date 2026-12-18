import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
    cropForBox,
    forwardVariantDirection,
    forwardVariantPoint,
    fullImageCrop,
    reprojectFromCrop,
    undoVariant,
    Variant,
    variantSize,
} from '../src/pose/geometry';
import {
    averageCandidates,
    fromMediaPipe,
    LR_PAIRS,
    NUM_OF_LANDMARKS,
    packLandmarks,
    PoseCandidate,
    swapLeftRight,
    Vec2,
    Vec3,
} from '../src/pose/landmarks';
import {buildMapping, FACE_OFFSET, LEFT_HAND, mapRefereeToBlazePose, RIGHT_HAND} from '../src/pose/rtmw-mapping';
import {oks, resolvePerson, selectPersons, torsoAngleDeg, VariantSpec} from '../src/pose/scoring';

const close = (a: number, b: number, eps = 1e-9, msg = '') => assert.ok(Math.abs(a - b) <= eps, `${msg} ${a} ≈ ${b}`);

function randomCandidate(seed = 1): PoseCandidate {
    let s = seed;
    const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
    return {
        normalized: Array.from({length: NUM_OF_LANDMARKS}, () => [rnd(), rnd(), rnd() - 0.5] as Vec3),
        world: Array.from({length: NUM_OF_LANDMARKS}, () => [rnd() - 0.5, rnd() - 0.5, rnd() - 0.5] as Vec3),
        visibility: Array.from({length: NUM_OF_LANDMARKS}, () => rnd()),
    };
}

function assertSame(a: PoseCandidate, b: PoseCandidate, eps = 1e-9) {
    for (let i = 0; i < NUM_OF_LANDMARKS; ++i) {
        for (let k = 0; k < 3; ++k) {
            close(a.normalized[i][k], b.normalized[i][k], eps, `normalized[${i}][${k}]`);
            close(a.world[i][k], b.world[i][k], eps, `world[${i}][${k}]`);
        }
        close(a.visibility[i], b.visibility[i], eps, `visibility[${i}]`);
    }
}

/** What BlazePose would report on the variant image, given the true crop-space pose. */
function applyVariant(c: PoseCandidate, variant: Variant, cw: number, ch: number): PoseCandidate {
    const [vw, vh] = variantSize(variant, cw, ch);
    let out: PoseCandidate = {
        normalized: c.normalized.map(([u, v, nz]) => {
            const [x, y] = forwardVariantPoint(variant, u * cw, v * ch, cw, ch);
            return [x / vw, y / vh, nz * cw / vw] as Vec3;
        }),
        world: c.world.map(([wx, wy, wz]) => {
            const [dx, dy] = forwardVariantDirection(variant, wx, -wy);
            return [dx, -dy, wz] as Vec3;
        }),
        visibility: [...c.visibility],
    };
    if (variant === 'flip') out = swapLeftRight(out);
    return out;
}

test('reprojecting a full-image crop returns the input unchanged', () => {
    const c = randomCandidate(3);
    assertSame(reprojectFromCrop(c, fullImageCrop(1234, 567), 1234, 567), c, 0);
});

test('reprojection maps crop coordinates and rescales z by crop width', () => {
    const c = randomCandidate(5);
    const crop = {x: 100, y: 50, w: 400, h: 300};
    const r = reprojectFromCrop(c, crop, 1000, 800);
    close(r.normalized[0][0], (100 + c.normalized[0][0] * 400) / 1000);
    close(r.normalized[0][1], (50 + c.normalized[0][1] * 300) / 800);
    close(r.normalized[0][2], c.normalized[0][2] * 400 / 1000);
    assert.deepEqual(r.world, c.world);
});

for (const variant of ['base', 'flip', 'rot90', 'rot180', 'rot270'] as Variant[]) {
    test(`undoVariant inverts ${variant} (points, z, world, L/R)`, () => {
        const truth = randomCandidate(11);
        const [cw, ch] = [640, 360];
        const seen = applyVariant(truth, variant, cw, ch);
        assertSame(undoVariant(seen, variant, cw, ch), truth, 1e-9);
    });
}

test('rot90 undo on a synthetic point: top-right of the rotated image is the top-left of the crop', () => {
    const c = randomCandidate(1);
    c.normalized[0] = [1, 0, 0];      // rotated image (ch x cw) top-right corner
    c.world[0] = [1, 0, 0];           // pointing right in the rotated view (stored y is up)
    const u = undoVariant(c, 'rot90', 200, 100);
    close(u.normalized[0][0], 0);
    close(u.normalized[0][1], 0);
    // Right in the CW-rotated image is "up" (y down = -1) in the crop → stored world y = +1.
    close(u.world[0][0], 0);
    close(u.world[0][1], 1);
});

test('flip undo negates world x, mirrors x and swaps L/R', () => {
    const c = randomCandidate(2);
    const u = undoVariant(c, 'flip', 100, 100);
    close(u.normalized[11][0], 1 - c.normalized[12][0]);
    close(u.world[11][0], -c.world[12][0]);
    close(u.visibility[11], c.visibility[12]);
    close(u.normalized[0][0], 1 - c.normalized[0][0]);
});

test('L/R swap is an involution and swaps the listed pairs only', () => {
    const c = randomCandidate(4);
    const s = swapLeftRight(c);
    assertSame(swapLeftRight(s), c, 0);
    for (const [a, b] of LR_PAIRS) assert.deepEqual(s.normalized[a], c.normalized[b]);
    assert.deepEqual(s.normalized[0], c.normalized[0]);
    assert.equal(LR_PAIRS.length, 16);
});

test('fromMediaPipe matches the legacy worker sign conventions', () => {
    const lm = Array.from({length: 33}, (_, i) => ({x: i, y: i + 0.5, z: 2, visibility: 0.7}));
    const wl = Array.from({length: 33}, () => ({x: 1, y: 2, z: 3}));
    const c = fromMediaPipe(lm, wl);
    assert.deepEqual(c.normalized[1], [1, 1.5, -2]);
    assert.deepEqual(c.world[0], [1, -2, -3]);
    assert.equal(c.visibility[3], 0.7);
    const packed = packLandmarks(c);
    assert.equal(packed.length, 33 * 7);
    assert.equal(packed[7 + 6], Math.fround(0.7));
});

test('cropForBox expands 25 % per side, squares and clamps', () => {
    const r = cropForBox([400, 100, 100, 200], 1000, 1000);
    // side = 200 * 1.5 = 300 around centre (450, 200)
    assert.deepEqual(r, {x: 300, y: 50, w: 300, h: 300});
    const clamped = cropForBox([0, 0, 100, 400], 300, 500);
    assert.deepEqual(clamped, {x: 0, y: 0, w: 300, h: 500});
    const bigger = cropForBox([400, 100, 100, 200], 1000, 1000, {scale: 1.4});
    assert.equal(bigger.w, 420);
});

test('RTMW → BlazePose mapping uses the documented indices', () => {
    const kp: Vec2[] = Array.from({length: 133}, (_, i) => [i, -i]);
    const sc = Array.from({length: 133}, (_, i) => i / 133);
    const m = mapRefereeToBlazePose(kp, sc);
    const idx = (i: number) => m.points[i]![0];
    assert.equal(idx(0), 0);
    assert.equal(idx(2), 1);
    assert.equal(idx(5), 2);
    assert.equal(idx(7), 3);
    assert.equal(idx(8), 4);
    for (let i = 11; i <= 16; ++i) assert.equal(idx(i), i - 6);
    for (let i = 23; i <= 28; ++i) assert.equal(idx(i), i - 12);
    assert.equal(idx(29), 19);
    assert.equal(idx(30), 22);
    assert.equal(idx(31), 17);
    assert.equal(idx(32), 20);
    assert.equal(idx(17), LEFT_HAND + 17);
    assert.equal(idx(18), RIGHT_HAND + 17);
    assert.equal(idx(19), LEFT_HAND + 5);
    assert.equal(idx(20), RIGHT_HAND + 5);
    assert.equal(idx(21), LEFT_HAND + 2);
    assert.equal(idx(22), RIGHT_HAND + 2);
    assert.equal(idx(1), FACE_OFFSET + 42);
    assert.equal(idx(6), FACE_OFFSET + 36);
    assert.equal(idx(9), FACE_OFFSET + 54);
    assert.equal(idx(10), FACE_OFFSET + 48);
    const mid = mapRefereeToBlazePose(kp, sc, buildMapping('toeMid', 'ip'));
    assert.equal(mid.points[31]![0], 17.5);
    assert.equal(mid.points[21]![0], LEFT_HAND + 3);
    // Every left/right body pair maps to a left/right pair.
    for (const [a, b] of LR_PAIRS) assert.notEqual(idx(a), idx(b));
});

// ── Scoring and decision ───────────────────────────────────────────────────

const W = 1000, H = 1000;
const BOX: [number, number, number, number] = [300, 100, 400, 800];

function poseFromPixels(px: Vec2[], vis = 0.9): PoseCandidate {
    return {
        normalized: px.map(([x, y]) => [x / W, y / H, 0] as Vec3),
        world: px.map(([x, y]) => [x / 1000, -y / 1000, 0] as Vec3),
        visibility: px.map(() => vis),
    };
}

/** An upright figure; left side of the subject is on the image right. */
function uprightPixels(): Vec2[] {
    const p: Vec2[] = Array.from({length: 33}, () => [500, 300]);
    const set = (i: number, x: number, y: number) => (p[i] = [x, y]);
    set(0, 500, 180);
    for (const [l, r, y, dx] of [[1, 4, 170, 15], [2, 5, 170, 20], [3, 6, 170, 25], [7, 8, 180, 35], [9, 10, 215, 12],
        [11, 12, 300, 80], [13, 14, 420, 100], [15, 16, 530, 110], [17, 18, 560, 115], [19, 20, 565, 105], [21, 22, 550, 100],
        [23, 24, 550, 50], [25, 26, 700, 55], [27, 28, 850, 60], [29, 30, 870, 62], [31, 32, 880, 40]] as const) {
        set(l, 500 + dx, y);
        set(r, 500 - dx, y);
    }
    return p;
}

function referee(px: Vec2[], conf = 0.9) {
    return {points: px.map(p => [p[0], p[1]] as Vec2), scores: px.map(() => conf)};
}

test('OKS is 1 for a perfect match, small for a far one, null without confident joints', () => {
    const px = uprightPixels();
    close(oks(px, referee(px), BOX, 0.4)!, 1, 1e-12);
    const far = px.map(([x, y]) => [x + 300, y] as Vec2);
    assert.ok(oks(far, referee(px), BOX, 0.4)! < 0.05);
    assert.equal(oks(px, referee(px, 0.1), BOX, 0.4), null);
});

test('torso angle: upright ≈ 0°, upside-down ≈ 180°', () => {
    const px = uprightPixels();
    close(torsoAngleDeg(referee(px), 0.4)!, 0, 1e-9);
    const inverted = px.map(([x, y]) => [x, 1000 - y] as Vec2);
    close(torsoAngleDeg(referee(inverted), 0.4)!, 180, 1e-9);
});

function runner(map: Record<string, PoseCandidate | null>) {
    const calls: string[] = [];
    return {
        calls,
        run: async (s: VariantSpec) => {
            calls.push(s.name);
            return map[s.name] ?? null;
        },
    };
}

test('fast mode runs base only and stores no agreement without a referee', async () => {
    const base = poseFromPixels(uprightPixels());
    const r = runner({base});
    const d = await resolvePerson({mode: 'fast', run: r.run, referee: null, box: BOX, imageW: W, imageH: H});
    assert.deepEqual(r.calls, ['base']);
    assert.equal(d!.chosen, 'base');
    assert.equal(d!.agreement, null);
    assert.equal(d!.quality, null);
});

test('balanced: base and flip that agree and score well are averaged', async () => {
    const px = uprightPixels();
    const base = poseFromPixels(px.map(([x, y]) => [x + 2, y] as Vec2), 0.8);
    const flip = poseFromPixels(px.map(([x, y]) => [x - 2, y] as Vec2), 0.6);
    const r = runner({base, flip});
    const d = await resolvePerson({mode: 'balanced', run: r.run, referee: referee(px), box: BOX, imageW: W, imageH: H});
    assert.equal(d!.chosen, 'base+flip');
    close(d!.candidate.normalized[11][0], px[11][0] / W, 1e-12);
    close(d!.candidate.visibility[0], 0.7, 1e-12);
    assert.ok(d!.agreement! > 0.99);
    assert.equal(d!.quality, 'ok');
    assert.deepEqual(averageCandidates([base, flip]).visibility[5], 0.7);
});

test('max: a bad base escalates to rotations and picks the one the referee agrees with', async () => {
    const px = uprightPixels();
    const wrong = poseFromPixels(px.map(([x, y]) => [x, 1000 - y] as Vec2));
    const right = poseFromPixels(px);
    const r = runner({base: wrong, flip: wrong, scale: wrong, rot90: null, rot180: right, rot270: wrong});
    const d = await resolvePerson({mode: 'max', run: r.run, referee: referee(px), box: BOX, imageW: W, imageH: H});
    assert.deepEqual(r.calls.sort(), ['base', 'flip', 'rot180', 'rot270', 'rot90', 'scale']);
    assert.equal(d!.chosen, 'rot180');
    assert.ok(d!.agreement! > 0.99);
});

test('max: an upright, well-scored pose does not escalate', async () => {
    const px = uprightPixels();
    const r = runner({base: poseFromPixels(px), flip: poseFromPixels(px)});
    await resolvePerson({mode: 'max', run: r.run, referee: referee(px), box: BOX, imageW: W, imageH: H});
    assert.deepEqual(r.calls, ['base', 'flip']);
});

test('L/R swap guard fixes a mirrored labelling', async () => {
    const px = uprightPixels();
    const mirrored = swapLeftRight(poseFromPixels(px));
    const r = runner({base: mirrored});
    const d = await resolvePerson({mode: 'fast', run: r.run, referee: referee(px), box: BOX, imageW: W, imageH: H});
    assert.equal(d!.swapped, true);
    close(d!.candidate.normalized[11][0], px[11][0] / W, 1e-12);
});

test('disputed joints get visibility ≤ 0.05; weak agreement is stored as low quality', async () => {
    const px = uprightPixels();
    const off = px.map(p => [p[0], p[1]] as Vec2);
    off[15] = [px[15][0], px[15][1] - 400]; // left wrist far from the referee
    const r = runner({base: poseFromPixels(off)});
    const d = await resolvePerson({mode: 'fast', run: r.run, referee: referee(px), box: BOX, imageW: W, imageH: H});
    assert.deepEqual(d!.disputed, [15]);
    assert.equal(d!.candidate.visibility[15], 0.05);
    assert.equal(d!.candidate.visibility[16], 0.9);

    const junk = poseFromPixels(px.map(([x, y]) => [x + 250, y + 250] as Vec2));
    const d2 = await resolvePerson({mode: 'fast', run: runner({base: junk}).run, referee: referee(px), box: BOX, imageW: W, imageH: H});
    assert.equal(d2!.quality, 'low');
});

test('no candidate at all → null', async () => {
    const d = await resolvePerson({mode: 'balanced', run: runner({}).run, referee: null, box: BOX, imageW: W, imageH: H});
    assert.equal(d, null);
});

test('selectPersons keeps confident, large-enough people sorted by area', () => {
    const out = selectPersons([
        {bbox: [0, 0, 150, 150], score: 0.9},
        {bbox: [0, 0, 300, 300], score: 0.6},
        {bbox: [0, 0, 100, 100], score: 0.9},  // < 15 % of the largest area
        {bbox: [0, 0, 110, 110], score: 0.4},
        {bbox: [0, 0, 20, 20], score: 0.95},
    ], 0.5, 0.15);
    assert.deepEqual(out.map(p => p.bbox[2]), [300, 150]);
});

test('referee may arrive as a promise after base/flip have started', async () => {
    const px = uprightPixels();
    const r = runner({base: poseFromPixels(px), flip: poseFromPixels(px)});
    const late = new Promise<ReturnType<typeof referee>>(res => setTimeout(() => res(referee(px)), 5));
    const d = await resolvePerson({mode: 'balanced', run: r.run, referee: late, box: BOX, imageW: W, imageH: H});
    assert.ok(d!.agreement! > 0.99);
    assert.equal(d!.quality, 'ok');
});
