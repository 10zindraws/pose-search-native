/*
 * Person crops, test-time variants and their inverses.
 *
 * Coordinate spaces
 *   full:    normalized to the full oriented image (W x H)                   ← stored
 *   crop:    normalized to the crop rectangle (cx0, cy0, cw, ch) in full-image pixels
 *   variant: normalized to the transformed crop that BlazePose actually saw
 *
 * Variants are applied to the crop image in pixel space (y down):
 *   flip    x' = cw - x                    (mirror; BlazePose then labels the subject's L/R swapped)
 *   rot90   x' = ch - y, y' = x            (90° clockwise; output is ch x cw)
 *   rot180  x' = cw - x, y' = ch - y
 *   rot270  x' = y,      y' = cw - x       (90° counter-clockwise; output is ch x cw)
 */
import {cloneCandidate, NUM_OF_LANDMARKS, PoseCandidate, swapLeftRight, Vec3} from './landmarks';

/** [x, y, w, h] in full-image pixels. */
export type Box = [number, number, number, number];
export type CropRect = { x: number, y: number, w: number, h: number };
export type Variant = 'base' | 'flip' | 'rot90' | 'rot180' | 'rot270';

export const ROTATION_VARIANTS: Variant[] = ['rot90', 'rot180', 'rot270'];

export type CropOptions = {
    /** Expansion of the person box on each side, as a fraction of its size (0.25 = 25 %). */
    expand?: number;
    /** Extra scale of the whole crop (1.4 for the `scale` variant). */
    scale?: number;
};

/** Expand the person box, make it square around its centre and clamp it to the image. */
export function cropForBox(box: Box, imageW: number, imageH: number, opts: CropOptions = {}): CropRect {
    const expand = opts.expand ?? 0.25;
    const scale = opts.scale ?? 1;
    const [x, y, w, h] = box;
    const cx = x + w / 2;
    const cy = y + h / 2;
    const side = Math.max(w, h) * (1 + 2 * expand) * scale;
    let x0 = cx - side / 2, y0 = cy - side / 2, x1 = cx + side / 2, y1 = cy + side / 2;
    x0 = Math.max(0, Math.floor(x0));
    y0 = Math.max(0, Math.floor(y0));
    x1 = Math.min(imageW, Math.ceil(x1));
    y1 = Math.min(imageH, Math.ceil(y1));
    return {x: x0, y: y0, w: Math.max(1, x1 - x0), h: Math.max(1, y1 - y0)};
}

export function fullImageCrop(imageW: number, imageH: number): CropRect {
    return {x: 0, y: 0, w: imageW, h: imageH};
}

/** Crop-normalized candidate → full-image-normalized. World coordinates are unchanged. */
export function reprojectFromCrop(c: PoseCandidate, crop: CropRect, imageW: number, imageH: number): PoseCandidate {
    const out = cloneCandidate(c);
    // A full-image crop must return its input unchanged (bit for bit).
    if (crop.x === 0 && crop.y === 0 && crop.w === imageW && crop.h === imageH) return out;
    for (let i = 0; i < out.normalized.length; ++i) {
        const p = c.normalized[i];
        out.normalized[i] = [
            (crop.x + p[0] * crop.w) / imageW,
            (crop.y + p[1] * crop.h) / imageH,
            p[2] * crop.w / imageW,
        ];
    }
    return out;
}

/** Size of the image BlazePose sees for a variant of a cw x ch crop. */
export function variantSize(variant: Variant, cw: number, ch: number): [number, number] {
    return variant === 'rot90' || variant === 'rot270' ? [ch, cw] : [cw, ch];
}

/** Crop pixel → variant pixel (forward transform; used to build test fixtures and canvases). */
export function forwardVariantPoint(variant: Variant, x: number, y: number, cw: number, ch: number): [number, number] {
    switch (variant) {
        case 'base':
            return [x, y];
        case 'flip':
            return [cw - x, y];
        case 'rot90':
            return [ch - y, x];
        case 'rot180':
            return [cw - x, ch - y];
        case 'rot270':
            return [y, cw - x];
    }
}

/** Variant pixel → crop pixel. */
export function inverseVariantPoint(variant: Variant, x: number, y: number, cw: number, ch: number): [number, number] {
    switch (variant) {
        case 'base':
            return [x, y];
        case 'flip':
            return [cw - x, y];
        case 'rot90':
            return [y, ch - x];
        case 'rot180':
            return [cw - x, ch - y];
        case 'rot270':
            return [cw - y, x];
    }
}

/**
 * In-plane direction (y down, raw MediaPipe convention) seen in the variant → direction in the crop.
 * Used for world x/y: the variant rotated the scene about the camera axis.
 */
export function inverseVariantDirection(variant: Variant, dx: number, dy: number): [number, number] {
    switch (variant) {
        case 'base':
            return [dx, dy];
        case 'flip':
            return [-dx, dy];
        case 'rot90':
            return [dy, -dx];
        case 'rot180':
            return [-dx, -dy];
        case 'rot270':
            return [-dy, dx];
    }
}

export function forwardVariantDirection(variant: Variant, dx: number, dy: number): [number, number] {
    switch (variant) {
        case 'base':
            return [dx, dy];
        case 'flip':
            return [-dx, dy];
        case 'rot90':
            return [-dy, dx];
        case 'rot180':
            return [-dx, -dy];
        case 'rot270':
            return [dy, -dx];
    }
}

/**
 * Undo a variant: variant-normalized candidate (stored convention) → crop-normalized candidate.
 * cw, ch: crop size in pixels (any consistent scale; only the aspect matters).
 */
export function undoVariant(c: PoseCandidate, variant: Variant, cw: number, ch: number): PoseCandidate {
    if (variant === 'base') return cloneCandidate(c);
    const [vw, vh] = variantSize(variant, cw, ch);
    const out = cloneCandidate(c);
    for (let i = 0; i < NUM_OF_LANDMARKS; ++i) {
        const [u, v, nz] = c.normalized[i];
        const [x, y] = inverseVariantPoint(variant, u * vw, v * vh, cw, ch);
        // z is on the scale of the image width BlazePose saw (vw); rescale to the crop width.
        out.normalized[i] = [x / cw, y / ch, nz * vw / cw];

        // Stored world is [x, -y, -z]; rotate in the raw (y down) frame, then store again.
        const [wx, wy, wz] = c.world[i];
        const [rx, ry] = inverseVariantDirection(variant, wx, -wy);
        out.world[i] = [rx, -ry, wz] as Vec3;
    }
    return variant === 'flip' ? swapLeftRight(out) : out;
}

/** Full-image pixel coordinates of a candidate (x, y only). */
export function toPixels(c: PoseCandidate, imageW: number, imageH: number): [number, number][] {
    return c.normalized.map(p => [p[0] * imageW, p[1] * imageH]);
}
