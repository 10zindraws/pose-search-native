/*
 * RTMW (RTMPose family, SimCC head) pre- and post-processing, ported from rtmlib (Apache-2.0):
 *   bbox_xyxy2cs(padding=1.25) → top_down_affine (fixed aspect, rot 0) → (img - mean) / std
 *   get_simcc_maximum → / simcc_split_ratio → / input_size * scale + center - scale / 2
 * rtmlib 0.0.16 combines the per-axis maxima with their mean (older releases used the minimum);
 * scoreMode selects either.
 * rtmlib feeds OpenCV BGR images and applies the mean/std in that channel order, so
 * channelOrder defaults to 'bgr' to reproduce its numbers.
 */

export type Vec2 = [number, number];

export function bboxXyxyToCs(box: [number, number, number, number], padding = 1.25): { center: Vec2, scale: Vec2 } {
    const [x1, y1, x2, y2] = box;
    return {
        center: [(x1 + x2) * 0.5, (y1 + y2) * 0.5],
        scale: [(x2 - x1) * padding, (y2 - y1) * padding],
    };
}

/** rtmlib top_down_affine: grow the box to the model's aspect ratio (w / h). */
export function fixAspectRatio(scale: Vec2, aspect: number): Vec2 {
    const [w, h] = scale;
    return w > h * aspect ? [w, w / aspect] : [h * aspect, h];
}

export type RgbImage = { data: Uint8Array, width: number, height: number };

export type NormOptions = {
    mean: [number, number, number];
    std: [number, number, number];
    channelOrder?: 'bgr' | 'rgb';
};

/**
 * cv2.warpAffine(INTER_LINEAR, BORDER_CONSTANT=0) equivalent for a pure scale + translation:
 * dst = (src - center) * k + (inW / 2, inH / 2), k = inW / scale[0] (= inH / scale[1]).
 * Returns the normalised NCHW float32 tensor.
 */
export function affineCropTensor(img: RgbImage, center: Vec2, scale: Vec2, inW: number, inH: number,
                                 norm: NormOptions): Float32Array {
    const plane = inW * inH;
    const out = new Float32Array(3 * plane);
    const k = inW / scale[0];
    const inv = 1 / k;
    const bgr = (norm.channelOrder ?? 'bgr') === 'bgr';
    const src = bgr ? [2, 1, 0] : [0, 1, 2];
    const {data, width: W, height: H} = img;
    const px = [0, 0, 0];

    for (let y = 0; y < inH; ++y) {
        const sy = (y - inH / 2) * inv + center[1];
        const y0 = Math.floor(sy);
        const fy = sy - y0;
        for (let x = 0; x < inW; ++x) {
            const sx = (x - inW / 2) * inv + center[0];
            const x0 = Math.floor(sx);
            const fx = sx - x0;
            px[0] = px[1] = px[2] = 0;
            for (let dy = 0; dy < 2; ++dy) {
                const yy = y0 + dy;
                if (yy < 0 || yy >= H) continue;
                const wy = dy ? fy : 1 - fy;
                for (let dx = 0; dx < 2; ++dx) {
                    const xx = x0 + dx;
                    if (xx < 0 || xx >= W) continue;
                    const w = wy * (dx ? fx : 1 - fx);
                    if (w === 0) continue;
                    const o = (yy * W + xx) * 3;
                    px[0] += w * data[o];
                    px[1] += w * data[o + 1];
                    px[2] += w * data[o + 2];
                }
            }
            const d = y * inW + x;
            for (let c = 0; c < 3; ++c) {
                out[c * plane + d] = (px[src[c]] - norm.mean[c]) / norm.std[c];
            }
        }
    }
    return out;
}

/**
 * rtmlib get_simcc_maximum + postprocess. simccX: [1, K, Wx], simccY: [1, K, Wy].
 * Keypoints are in original-image pixels; scores combine max_x and max_y (not probabilities).
 */
export function decodeSimcc(simccX: ArrayLike<number>, dimsX: readonly number[],
                            simccY: ArrayLike<number>, dimsY: readonly number[],
                            center: Vec2, scale: Vec2, inW: number, inH: number,
                            splitRatio = 2.0, scoreMode: 'mean' | 'min' = 'mean'): { keypoints: Vec2[], scores: number[] } {
    const K = dimsX[dimsX.length - 2];
    const Wx = dimsX[dimsX.length - 1];
    const Wy = dimsY[dimsY.length - 1];
    const keypoints: Vec2[] = [];
    const scores: number[] = [];
    for (let k = 0; k < K; ++k) {
        let ax = 0, mx = -Infinity;
        for (let i = 0, o = k * Wx; i < Wx; ++i) {
            const v = simccX[o + i];
            if (v > mx) {
                mx = v;
                ax = i;
            }
        }
        let ay = 0, my = -Infinity;
        for (let i = 0, o = k * Wy; i < Wy; ++i) {
            const v = simccY[o + i];
            if (v > my) {
                my = v;
                ay = i;
            }
        }
        const val = scoreMode === 'mean' ? 0.5 * (mx + my) : Math.min(mx, my);
        let lx = ax, ly = ay;
        if (val <= 0) {
            lx = -1;
            ly = -1;
        }
        keypoints.push([
            lx / splitRatio / inW * scale[0] + center[0] - scale[0] / 2,
            ly / splitRatio / inH * scale[1] + center[1] - scale[1] / 2,
        ]);
        scores.push(val);
    }
    return {keypoints, scores};
}
