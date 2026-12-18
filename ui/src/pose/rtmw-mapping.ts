/*
 * RTMW (COCO-WholeBody, 133 keypoints) → BlazePose 33.
 *
 * COCO-WholeBody layout: body 0–16, feet 17–22 (L big toe, L small toe, L heel, R big toe,
 * R small toe, R heel), face 23–90 (68-point layout), left hand 91–111, right hand 112–132
 * (21 points: 0 wrist, 1–4 thumb, 5–8 index, 9–12 middle, 13–16 ring, 17–20 pinky).
 * Body, feet and hands use the subject's left/right in both models.
 *
 * Face: the 68-point layout is annotated as seen in the image, so for a frontal face points
 * 36–41 are the subject's RIGHT eye and 42–47 the subject's LEFT eye; 48 is the subject's right
 * mouth corner and 54 the left one. BlazePose 1–6 / 9–10 use the subject's sides, hence:
 *   1 L eye inner ← 42, 3 L eye outer ← 45, 4 R eye inner ← 39, 6 R eye outer ← 36,
 *   9 mouth left ← 54, 10 mouth right ← 48.
 * Verify this on test images with the golden review page ("show referee") before relying on it;
 * flip FACE_SIDES_SWAPPED if the overlay shows the sides crossed.
 */
import {NUM_OF_LANDMARKS, Vec2} from './landmarks';

export const FACE_OFFSET = 23;
export const LEFT_HAND = 91;
export const RIGHT_HAND = 112;

export const FACE_SIDES_SWAPPED = false;

export type FootIndexMode = 'bigToe' | 'toeMid';
export type ThumbMode = 'mcp' | 'ip';

/** One BlazePose landmark ← one RTMW index, or the midpoint of two. */
type Source = number | [number, number];

export function buildMapping(foot: FootIndexMode = 'bigToe', thumb: ThumbMode = 'mcp'): Source[] {
    const f = (i: number) => FACE_OFFSET + i;
    const faceL = FACE_SIDES_SWAPPED ? {inner: 39, outer: 36, mouth: 48} : {inner: 42, outer: 45, mouth: 54};
    const faceR = FACE_SIDES_SWAPPED ? {inner: 42, outer: 45, mouth: 54} : {inner: 39, outer: 36, mouth: 48};
    const t = thumb === 'mcp' ? 2 : 3;
    const m: Source[] = new Array(NUM_OF_LANDMARKS);
    m[0] = 0;               // nose
    m[1] = f(faceL.inner);  // left eye inner
    m[2] = 1;               // left eye
    m[3] = f(faceL.outer);  // left eye outer
    m[4] = f(faceR.inner);  // right eye inner
    m[5] = 2;               // right eye
    m[6] = f(faceR.outer);  // right eye outer
    m[7] = 3;               // left ear
    m[8] = 4;               // right ear
    m[9] = f(faceL.mouth);  // mouth left
    m[10] = f(faceR.mouth); // mouth right
    m[11] = 5;
    m[12] = 6;
    m[13] = 7;
    m[14] = 8;
    m[15] = 9;
    m[16] = 10;
    m[17] = LEFT_HAND + 17;  // left pinky (MCP)
    m[18] = RIGHT_HAND + 17;
    m[19] = LEFT_HAND + 5;   // left index (MCP)
    m[20] = RIGHT_HAND + 5;
    m[21] = LEFT_HAND + t;   // left thumb
    m[22] = RIGHT_HAND + t;
    m[23] = 11;
    m[24] = 12;
    m[25] = 13;
    m[26] = 14;
    m[27] = 15;
    m[28] = 16;
    m[29] = 19;              // left heel
    m[30] = 22;              // right heel
    m[31] = foot === 'bigToe' ? 17 : [17, 18];
    m[32] = foot === 'bigToe' ? 20 : [20, 21];
    return m;
}

export const DEFAULT_MAPPING = buildMapping();

export type MappedReferee = {
    /** Full-image pixels; null when the referee has no usable point. */
    points: (Vec2 | null)[];
    scores: number[];
};

export function mapRefereeToBlazePose(keypoints: Vec2[], scores: number[], mapping: Source[] = DEFAULT_MAPPING): MappedReferee {
    const points: (Vec2 | null)[] = [];
    const outScores: number[] = [];
    for (let i = 0; i < NUM_OF_LANDMARKS; ++i) {
        const src = mapping[i];
        if (typeof src === 'number') {
            const p = keypoints[src];
            points.push(p ? [p[0], p[1]] : null);
            outScores.push(scores[src] ?? 0);
        } else {
            const a = keypoints[src[0]], b = keypoints[src[1]];
            points.push(a && b ? [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2] : null);
            outScores.push(Math.min(scores[src[0]] ?? 0, scores[src[1]] ?? 0));
        }
    }
    return {points, scores: outScores};
}
