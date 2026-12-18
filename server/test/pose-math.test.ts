import assert from 'node:assert/strict';
import {test} from 'node:test';
import {decodeDetections} from '../pose/detector-decode';
import {computeLetterbox, letterboxBox, letterboxTensor, unletterboxBox} from '../pose/letterbox';
import {iou, nms} from '../pose/nms';
import {affineCropTensor, bboxXyxyToCs, decodeSimcc, fixAspectRatio} from '../pose/rtmw-process';

const close = (a: number, b: number, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} ≈ ${b}`);

test('letterbox sizing matches rtmlib (floor, top-left) and inverts exactly', () => {
    const lb = computeLetterbox(1920, 1080, 640, 640);
    close(lb.ratio, 640 / 1920);
    assert.equal(lb.newW, 640);
    assert.equal(lb.newH, 360);
    assert.equal(lb.padX, 0);
    assert.equal(lb.padY, 0);
    const box: [number, number, number, number] = [100.5, 200.25, 900, 1000];
    const back = unletterboxBox(letterboxBox(box, lb), lb);
    box.forEach((v, i) => close(back[i], v, 1e-9));

    const c = computeLetterbox(1000, 3000, 960, 960, 'center');
    assert.equal(c.newH, 960);
    assert.equal(c.newW, 320);
    assert.equal(c.padX, 320);
    const back2 = unletterboxBox(letterboxBox(box, c), c);
    box.forEach((v, i) => close(back2[i], v, 1e-9));
});

test('letterbox tensor pads with 114, swaps to BGR and normalises after padding', () => {
    const lb = computeLetterbox(2, 1, 4, 4);
    assert.deepEqual([lb.newW, lb.newH], [4, 2]);
    lb.newW = 2;
    lb.newH = 1; // pretend the resized image is 2x1 for an easy check
    const rgb = new Uint8Array([10, 20, 30, 40, 50, 60]);
    const t = letterboxTensor(rgb, lb, {channelOrder: 'bgr', padValue: 114});
    const plane = 16;
    assert.equal(t[0], 30);           // B of pixel 0
    assert.equal(t[plane], 20);       // G
    assert.equal(t[2 * plane], 10);   // R
    assert.equal(t[1], 60);           // B of pixel 1
    assert.equal(t[5], 114);          // padding
    const n = letterboxTensor(rgb, lb, {channelOrder: 'rgb', mean: [10, 0, 0], std: [2, 1, 1], padValue: 114});
    assert.equal(n[0], 0);
    assert.equal(n[5], (114 - 10) / 2);
});

test('NMS keeps the best of overlapping boxes and separate boxes', () => {
    close(iou([0, 0, 10, 10], [5, 0, 15, 10]), 50 / 150);
    const kept = nms([
        {box: [0, 0, 10, 10], score: 0.6},
        {box: [1, 1, 11, 11], score: 0.9},
        {box: [50, 50, 60, 60], score: 0.7},
        {box: [0, 0, 10, 10], score: 0.1},
    ], 0.45);
    assert.deepEqual(kept.map(k => k.score), [0.9, 0.7]);
});

test('end2end detector output → person boxes in image pixels', () => {
    const lb = computeLetterbox(1280, 720, 640, 640);
    const dets = new Float32Array([
        10, 20, 110, 220, 0.9,
        12, 22, 112, 222, 0.8,  // overlaps the first → suppressed
        300, 20, 400, 300, 0.2, // below threshold
        300, 20, 400, 300, 0.95,
    ]);
    const labels = new BigInt64Array([0n, 0n, 0n, 3n]); // last one is not a person
    const out = decodeDetections([
        {name: 'dets', data: dets, dims: [1, 4, 5]},
        {name: 'labels', data: labels, dims: [1, 4]},
    ], lb, 1280, 720, {personClassId: 0, scoreThreshold: 0.3, nmsThreshold: 0.45});
    assert.equal(out.length, 1);
    assert.deepEqual(out[0].box, [20, 40, 220, 440]);
    close(out[0].score, 0.9, 1e-6);
});

test('raw YOLOX output decodes grid offsets', () => {
    const lb = computeLetterbox(64, 64, 64, 64);
    const anchors = 8 * 8 + 4 * 4 + 2 * 2;
    const C = 2;
    const data = new Float32Array(anchors * (5 + C));
    // Stride 8, cell (gx=2, gy=3): centre (2.5*8, 3.5*8) = (20, 28), size 8*e^1
    const a = 3 * 8 + 2;
    const o = a * (5 + C);
    data.set([0.5, 0.5, 1, 1, 0.9, 0.8, 0.1], o);
    const out = decodeDetections([{name: 'output', data, dims: [1, anchors, 5 + C]}], lb, 64, 64,
        {personClassId: 0, scoreThreshold: 0.3, nmsThreshold: 0.45});
    assert.equal(out.length, 1);
    const w = Math.exp(1) * 8;
    close(out[0].box[0], 20 - w / 2, 1e-4);
    close(out[0].box[1], Math.max(0, 28 - w / 2), 1e-4);
    close(out[0].score, 0.72, 1e-6);
});

test('RTMW box → centre/scale with 1.25 padding and fixed 288:384 aspect', () => {
    const {center, scale} = bboxXyxyToCs([100, 50, 300, 450], 1.25);
    assert.deepEqual(center, [200, 250]);
    assert.deepEqual(scale, [250, 500]);
    const fixed = fixAspectRatio(scale, 288 / 384);
    assert.deepEqual(fixed, [375, 500]);
    const wide = fixAspectRatio([800, 100], 288 / 384);
    close(wide[0], 800);
    close(wide[1], 800 / 0.75);
});

test('affine crop of a box equal to the input size is the identity', () => {
    const W = 6, H = 8;
    const data = new Uint8Array(W * H * 3);
    for (let i = 0; i < data.length; ++i) data[i] = i % 251;
    const t = affineCropTensor({data, width: W, height: H}, [W / 2, H / 2], [W, H], W, H,
        {mean: [0, 0, 0], std: [1, 1, 1], channelOrder: 'rgb'});
    for (let y = 0; y < H; ++y) {
        for (let x = 0; x < W; ++x) {
            for (let c = 0; c < 3; ++c) {
                assert.equal(t[c * W * H + y * W + x], data[(y * W + x) * 3 + c]);
            }
        }
    }
});

test('SimCC decoding: argmax / split ratio / box mapping, invalid when max <= 0', () => {
    const inW = 288, inH = 384, split = 2;
    const K = 2;
    const sx = new Float32Array(K * inW * split);
    const sy = new Float32Array(K * inH * split);
    sx[100] = 0.9;          // k0 x bin 100 → 50 px in input
    sy[200] = 0.7;          // k0 y bin 200 → 100 px
    sx[inW * split + 10] = -0.5;
    sy[inH * split + 10] = -0.1;
    const center: [number, number] = [500, 400];
    const scale: [number, number] = [576, 768]; // 2x the input size
    const {keypoints, scores} = decodeSimcc(sx, [1, K, inW * split], sy, [1, K, inH * split], center, scale, inW, inH, split, 'min');
    close(scores[0], 0.7, 1e-6);
    const mean = decodeSimcc(sx, [1, K, inW * split], sy, [1, K, inH * split], center, scale, inW, inH, split);
    close(mean.scores[0], 0.8, 1e-6); // rtmlib 0.0.16 default
    close(keypoints[0][0], 50 * 2 + 500 - 288, 1e-6);
    close(keypoints[0][1], 100 * 2 + 400 - 384, 1e-6);
    assert.ok(scores[1] <= 0);
    close(keypoints[1][0], -1 / split / inW * scale[0] + center[0] - scale[0] / 2, 1e-6);
});
