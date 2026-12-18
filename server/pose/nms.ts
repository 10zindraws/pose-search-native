export type ScoredBox = {
    /** [x1, y1, x2, y2] */
    box: [number, number, number, number];
    score: number;
};

export function iou(a: [number, number, number, number], b: [number, number, number, number]) {
    const ix1 = Math.max(a[0], b[0]);
    const iy1 = Math.max(a[1], b[1]);
    const ix2 = Math.min(a[2], b[2]);
    const iy2 = Math.min(a[3], b[3]);
    const iw = Math.max(0, ix2 - ix1);
    const ih = Math.max(0, iy2 - iy1);
    const inter = iw * ih;
    const areaA = Math.max(0, a[2] - a[0]) * Math.max(0, a[3] - a[1]);
    const areaB = Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
    const union = areaA + areaB - inter;
    return union > 0 ? inter / union : 0;
}

/** Greedy NMS. Returns kept boxes sorted by descending score. */
export function nms(boxes: ScoredBox[], iouThreshold: number): ScoredBox[] {
    const sorted = [...boxes].sort((a, b) => b.score - a.score);
    const kept: ScoredBox[] = [];
    const suppressed = new Uint8Array(sorted.length);
    for (let i = 0; i < sorted.length; ++i) {
        if (suppressed[i]) continue;
        kept.push(sorted[i]);
        for (let j = i + 1; j < sorted.length; ++j) {
            if (!suppressed[j] && iou(sorted[i].box, sorted[j].box) > iouThreshold) {
                suppressed[j] = 1;
            }
        }
    }
    return kept;
}
