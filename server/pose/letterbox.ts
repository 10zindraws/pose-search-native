/*
 * Letterboxing for the person detector, matching rtmlib's YOLOX/RTMDet preprocessing:
 * scale by ratio = min(inW / W, inH / H), resize to floor(W * ratio) x floor(H * ratio),
 * paste at the top-left of an inW x inH canvas filled with padValue (114).
 */

export type Letterbox = {
    ratio: number;
    newW: number;
    newH: number;
    padX: number;
    padY: number;
    inW: number;
    inH: number;
};

export function computeLetterbox(srcW: number, srcH: number, inW: number, inH: number,
                                 align: 'topleft' | 'center' = 'topleft'): Letterbox {
    const ratio = Math.min(inW / srcW, inH / srcH);
    const newW = Math.max(1, Math.floor(srcW * ratio));
    const newH = Math.max(1, Math.floor(srcH * ratio));
    const padX = align === 'center' ? Math.floor((inW - newW) / 2) : 0;
    const padY = align === 'center' ? Math.floor((inH - newH) / 2) : 0;
    return {ratio, newW, newH, padX, padY, inW, inH};
}

/** Box [x1, y1, x2, y2] in model-input pixels → original image pixels. */
export function unletterboxBox(box: [number, number, number, number], lb: Letterbox): [number, number, number, number] {
    return [
        (box[0] - lb.padX) / lb.ratio,
        (box[1] - lb.padY) / lb.ratio,
        (box[2] - lb.padX) / lb.ratio,
        (box[3] - lb.padY) / lb.ratio,
    ];
}

/** Box [x1, y1, x2, y2] in original image pixels → model-input pixels (inverse of unletterboxBox). */
export function letterboxBox(box: [number, number, number, number], lb: Letterbox): [number, number, number, number] {
    return [
        box[0] * lb.ratio + lb.padX,
        box[1] * lb.ratio + lb.padY,
        box[2] * lb.ratio + lb.padX,
        box[3] * lb.ratio + lb.padY,
    ];
}

export type TensorOptions = {
    mean?: [number, number, number] | null;
    std?: [number, number, number] | null;
    /** Channel order the model expects. rtmlib feeds OpenCV (BGR) images. */
    channelOrder?: 'bgr' | 'rgb';
    padValue?: number;
};

/**
 * Builds the NCHW float32 input from an RGB image that is already resized to lb.newW x lb.newH.
 * Padding is applied before normalisation, like rtmlib.
 */
export function letterboxTensor(rgb: Uint8Array, lb: Letterbox, opts: TensorOptions): Float32Array {
    const {inW, inH, newW, newH, padX, padY} = lb;
    const plane = inW * inH;
    const out = new Float32Array(3 * plane);
    const pad = opts.padValue ?? 114;
    const bgr = (opts.channelOrder ?? 'bgr') === 'bgr';
    const mean = opts.mean || [0, 0, 0];
    const std = opts.std || [1, 1, 1];
    // Model channel c reads source RGB channel src[c].
    const src = bgr ? [2, 1, 0] : [0, 1, 2];
    for (let c = 0; c < 3; ++c) {
        const padded = (pad - mean[c]) / std[c];
        out.fill(padded, c * plane, (c + 1) * plane);
    }
    for (let y = 0; y < newH; ++y) {
        const rowIn = (y + padY) * inW + padX;
        const rowSrc = y * newW * 3;
        for (let x = 0; x < newW; ++x) {
            const s = rowSrc + x * 3;
            const d = rowIn + x;
            for (let c = 0; c < 3; ++c) {
                out[c * plane + d] = (rgb[s + src[c]] - mean[c]) / std[c];
            }
        }
    }
    return out;
}
