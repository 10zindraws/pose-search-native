/*
 * Image decoding with sharp.
 *
 * Every path here applies EXIF orientation first (the browser shows oriented images and the
 * stored width/height and normalized coordinates refer to the oriented image), flattens alpha
 * onto white, takes the first frame of animated formats, converts CMYK/greyscale/16-bit input to
 * 8-bit sRGB and refuses images above LIMIT_INPUT_PIXELS.
 */
import fs from 'fs';
import type {Sharp} from 'sharp';

type SharpFactory = typeof import('sharp');
import {requireNative} from './native';

export const LIMIT_INPUT_PIXELS = parseInt(process.env.LIMIT_INPUT_PIXELS || '', 10) || 200_000_000;
const CACHE_SIZE = Math.max(1, parseInt(process.env.IMAGE_CACHE_SIZE || '', 10) || 2);

let sharpFn: SharpFactory | null = null;

function sharp(): SharpFactory {
    if (!sharpFn) {
        sharpFn = requireNative<SharpFactory>('sharp');
        // Decoded images are cached here; sharp's own operation cache only adds memory.
        sharpFn.cache(false);
    }
    return sharpFn;
}

export type RawImage = {
    data: Buffer;
    width: number;
    height: number;
    channels: 3 | 4;
};

export type Rect = { x: number, y: number, w: number, h: number };

function open(file: string | Buffer) {
    return sharp()(file, {
        limitInputPixels: LIMIT_INPUT_PIXELS,
        failOn: 'none',
        animated: false,
        pages: 1,
        page: 0,
    });
}

function to8bitSrgb(img: Sharp) {
    return img
        .rotate() // auto-orient from EXIF
        .flatten({background: {r: 255, g: 255, b: 255}})
        .toColourspace('srgb');
}

/** Width/height after EXIF orientation, without decoding pixels. */
export async function orientedSize(file: string): Promise<{ width: number, height: number }> {
    const meta = await open(file).metadata();
    if (!meta.width || !meta.height) throw new Error('Unreadable image: ' + file);
    const swap = (meta.orientation || 1) >= 5;
    return swap ? {width: meta.height, height: meta.width} : {width: meta.width, height: meta.height};
}

function ensureRgb(data: Buffer, info: { width: number, height: number, channels: number }): RawImage {
    const {width, height, channels} = info;
    if (channels === 3) return {data, width, height, channels: 3};
    const out = Buffer.alloc(width * height * 3);
    for (let i = 0, n = width * height; i < n; ++i) {
        if (channels === 1 || channels === 2) {
            const v = data[i * channels];
            out[i * 3] = v;
            out[i * 3 + 1] = v;
            out[i * 3 + 2] = v;
        } else {
            out[i * 3] = data[i * channels];
            out[i * 3 + 1] = data[i * channels + 1];
            out[i * 3 + 2] = data[i * channels + 2];
        }
    }
    return {data: out, width, height, channels: 3};
}

// ── Full-resolution decode cache ────────────────────────────────────────────

type CacheEntry = { key: string, promise: Promise<RawImage> };
const cache: CacheEntry[] = [];

async function cacheKey(file: string) {
    const st = await fs.promises.stat(file);
    return `${file}|${st.size}|${st.mtimeMs}`;
}

/** Full-resolution, oriented, 8-bit RGB pixels. The last few images are cached. */
export async function decodeOriented(file: string): Promise<RawImage> {
    const key = await cacheKey(file);
    const idx = cache.findIndex(e => e.key === key);
    if (idx >= 0) {
        const [entry] = cache.splice(idx, 1);
        cache.push(entry);
        return entry.promise;
    }
    const promise = (async () => {
        const {data, info} = await to8bitSrgb(open(file)).raw({depth: 'uchar'}).toBuffer({resolveWithObject: true});
        return ensureRgb(data, info);
    })();
    cache.push({key, promise});
    while (cache.length > CACHE_SIZE) cache.shift();
    promise.catch(() => {
        const i = cache.findIndex(e => e.promise === promise);
        if (i >= 0) cache.splice(i, 1);
    });
    return promise;
}

/**
 * Detector input: the oriented image scaled by `ratio = min(inW / W, inH / H)` to
 * floor(W * ratio) x floor(H * ratio) (rtmlib's letterbox sizing). sharp uses shrink-on-load
 * for JPEG/WebP, so large photos are never fully decoded for this step.
 */
export async function decodeForDetector(file: string, inW: number, inH: number) {
    const full = await orientedSize(file);
    const ratio = Math.min(inW / full.width, inH / full.height);
    const w = Math.max(1, Math.floor(full.width * ratio));
    const h = Math.max(1, Math.floor(full.height * ratio));
    const {data, info} = await to8bitSrgb(open(file))
        .resize(w, h, {fit: 'fill', kernel: 'linear'})
        .raw({depth: 'uchar'})
        .toBuffer({resolveWithObject: true});
    return {image: ensureRgb(data, info), ratio, fullWidth: full.width, fullHeight: full.height};
}

/** Clamp a crop rectangle (oriented pixels) to the image and round it to whole pixels. */
export function clampRect(r: Rect, width: number, height: number): Rect {
    const x0 = Math.max(0, Math.min(width - 1, Math.floor(r.x)));
    const y0 = Math.max(0, Math.min(height - 1, Math.floor(r.y)));
    const x1 = Math.max(x0 + 1, Math.min(width, Math.ceil(r.x + r.w)));
    const y1 = Math.max(y0 + 1, Math.min(height, Math.ceil(r.y + r.h)));
    return {x: x0, y: y0, w: x1 - x0, h: y1 - y0};
}

/** Size of a crop after limiting its long side to maxSide (never enlarged). */
export function limitedSize(w: number, h: number, maxSide: number) {
    if (!maxSide || Math.max(w, h) <= maxSide) return {w, h};
    const s = maxSide / Math.max(w, h);
    return {w: Math.max(1, Math.round(w * s)), h: Math.max(1, Math.round(h * s))};
}

/**
 * Crop from the full-resolution oriented image.
 * format 'raw' returns RGBA bytes (lossless, no encode/decode cost on either side).
 */
export async function crop(file: string, rect: Rect, maxSide: number, format: 'raw' | 'jpeg' | 'png') {
    const img = await decodeOriented(file);
    const r = clampRect(rect, img.width, img.height);
    const size = limitedSize(r.w, r.h, maxSide);
    let pipeline = sharp()(img.data, {raw: {width: img.width, height: img.height, channels: img.channels}})
        .extract({left: r.x, top: r.y, width: r.w, height: r.h});
    if (size.w !== r.w || size.h !== r.h) {
        pipeline = pipeline.resize(size.w, size.h, {fit: 'fill', kernel: 'lanczos3'});
    }
    let buffer: Buffer;
    if (format === 'raw') {
        buffer = await pipeline.ensureAlpha(1).raw().toBuffer();
    } else if (format === 'png') {
        buffer = await pipeline.png({compressionLevel: 1}).toBuffer();
    } else {
        buffer = await pipeline.jpeg({quality: 95, chromaSubsampling: '4:4:4'}).toBuffer();
    }
    return {buffer, rect: r, outWidth: size.w, outHeight: size.h, imageWidth: img.width, imageHeight: img.height};
}
