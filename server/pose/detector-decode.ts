/*
 * Decoding of person-detector outputs (YOLOX / RTMDet ONNX from OpenMMLab / rtmlib).
 *
 * Two output layouts are supported:
 *  - end2end (NMS inside the graph): dets [1, N, 5] = x1, y1, x2, y2, score (+ optional labels [1, N])
 *  - raw YOLOX: [1, A, 5 + C] = cx, cy, log w, log h (grid-relative), objectness, class scores
 * NMS is always applied here as well (harmless for end2end outputs).
 */
import {Letterbox, unletterboxBox} from './letterbox';
import {nms, ScoredBox} from './nms';

export type RawTensor = {
    name: string;
    data: ArrayLike<number | bigint>;
    dims: readonly number[];
};

export type DecodeOptions = {
    personClassId: number;
    scoreThreshold: number;
    nmsThreshold: number;
    strides?: number[];
};

function num(v: number | bigint) {
    return typeof v === 'bigint' ? Number(v) : v;
}

function decodeEnd2End(dets: RawTensor, labels: RawTensor | null, opts: DecodeOptions): ScoredBox[] {
    const n = dets.dims[dets.dims.length - 2];
    const out: ScoredBox[] = [];
    for (let i = 0; i < n; ++i) {
        const o = i * 5;
        const score = num(dets.data[o + 4]);
        if (!(score >= opts.scoreThreshold)) continue;
        if (labels && num(labels.data[i]) !== opts.personClassId) continue;
        out.push({
            box: [num(dets.data[o]), num(dets.data[o + 1]), num(dets.data[o + 2]), num(dets.data[o + 3])],
            score,
        });
    }
    return out;
}

function decodeRawYolox(t: RawTensor, lb: Letterbox, opts: DecodeOptions): ScoredBox[] {
    const strides = opts.strides || [8, 16, 32];
    const stepLen = t.dims[t.dims.length - 1];
    const anchors = t.dims[t.dims.length - 2];
    let expected = 0;
    for (const s of strides) expected += Math.floor(lb.inH / s) * Math.floor(lb.inW / s);
    if (expected !== anchors) {
        throw new Error(`Raw YOLOX output has ${anchors} anchors, expected ${expected} for ${lb.inW}x${lb.inH}`);
    }
    const out: ScoredBox[] = [];
    let a = 0;
    for (const s of strides) {
        const hs = Math.floor(lb.inH / s);
        const ws = Math.floor(lb.inW / s);
        for (let gy = 0; gy < hs; ++gy) {
            for (let gx = 0; gx < ws; ++gx, ++a) {
                const o = a * stepLen;
                const score = num(t.data[o + 4]) * num(t.data[o + 5 + opts.personClassId]);
                if (!(score >= opts.scoreThreshold)) continue;
                const cx = (num(t.data[o]) + gx) * s;
                const cy = (num(t.data[o + 1]) + gy) * s;
                const w = Math.exp(num(t.data[o + 2])) * s;
                const h = Math.exp(num(t.data[o + 3])) * s;
                out.push({box: [cx - w / 2, cy - h / 2, cx + w / 2, cy + h / 2], score});
            }
        }
    }
    return out;
}

/** Returns person boxes [x1, y1, x2, y2] in original-image pixels, clamped, sorted by score. */
export function decodeDetections(tensors: RawTensor[], lb: Letterbox, imageW: number, imageH: number,
                                 opts: DecodeOptions): ScoredBox[] {
    const byName = (n: string) => tensors.find(t => t.name === n) || null;
    const dets = byName('dets') || tensors.find(t => t.dims[t.dims.length - 1] >= 5) || null;
    if (!dets) throw new Error('Detector output not recognised: ' + tensors.map(t => `${t.name}[${t.dims}]`).join(', '));

    let boxes: ScoredBox[];
    if (dets.dims[dets.dims.length - 1] === 5) {
        const n = dets.dims[dets.dims.length - 2];
        const labels = byName('labels')
            || tensors.find(t => t !== dets && t.dims.length === 2 && t.dims[1] === n)
            || null;
        boxes = decodeEnd2End(dets, labels, opts);
    } else {
        boxes = decodeRawYolox(dets, lb, opts);
    }
    boxes = nms(boxes, opts.nmsThreshold);
    const out: ScoredBox[] = [];
    for (const b of boxes) {
        const [x1, y1, x2, y2] = unletterboxBox(b.box, lb);
        const box: [number, number, number, number] = [
            Math.max(0, Math.min(imageW, x1)),
            Math.max(0, Math.min(imageH, y1)),
            Math.max(0, Math.min(imageW, x2)),
            Math.max(0, Math.min(imageH, y2)),
        ];
        if (box[2] - box[0] < 1 || box[3] - box[1] < 1) continue;
        out.push({box, score: b.score});
    }
    return out;
}
