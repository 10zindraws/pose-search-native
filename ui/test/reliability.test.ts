import assert from 'node:assert/strict';
import {test} from 'node:test';
import {featureBuffers} from '../src/search/feature/feature-buffers';
import {FeatureBuffers} from '../src/search/matcher/PoseMatcher';
import {FEATURE_LAYOUTS, GatedFeatureView, gateThresholds} from '../src/search/reliability';
import PhotoPoseLandmarks from '../src/utils/PhotoPoseLandmarks';

function photo(vis: number): PhotoPoseLandmarks {
    const p = new PhotoPoseLandmarks();
    p.width = 800;
    p.height = 600;
    let s = 3;
    const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
    for (let j = 0; j < 33; ++j) {
        p.normalized.push([0.2 + rnd() * 0.6, 0.2 + rnd() * 0.6, rnd() - 0.5]);
        p.world.push([rnd() - 0.5, rnd() - 0.5, rnd() - 0.5]);
        p.visibility.push(vis);
    }
    return p;
}

function features(p: PhotoPoseLandmarks): FeatureBuffers {
    const out: any = {};
    for (const k in featureBuffers) out[k] = (featureBuffers as any)[k].create([p]);
    return out;
}

test('layouts match the feature buffer sizes', () => {
    const f = features(photo(1));
    for (const k in FEATURE_LAYOUTS) {
        assert.equal(f[k as keyof FeatureBuffers].length, FEATURE_LAYOUTS[k as keyof FeatureBuffers].step, k);
    }
});

test('strictness 0.01 reproduces the old gates (0.01 body / 0.02 hands and feet)', () => {
    assert.deepEqual(gateThresholds(0.01), {body: 0.01, extremity: 0.02});
    assert.deepEqual(gateThresholds(0.3), {body: 0.3, extremity: 0.3});
});

test('visible joints pass through unchanged; invisible ones are zeroed per side', () => {
    const p = photo(0.9);
    const f = features(p);
    const view = new GatedFeatureView(0.3);
    const all = view.load(f, 0, p);
    for (const k in f) assert.deepEqual(Array.from(all[k as keyof FeatureBuffers]), Array.from(f[k as keyof FeatureBuffers]));

    // Left wrist/hand points disputed → left hand gated, right side kept. The left forearm uses
    // min(avg(shoulder, elbow), avg(elbow, wrist)) = 0.475 ≥ 0.3, so it stays.
    for (const i of [15, 17, 19, 21]) p.visibility[i] = 0.05;
    const g = new GatedFeatureView(0.3).load(f, 0, p);
    assert.ok(Array.from(g.hand.subarray(0, 4)).every(v => v === 0));
    assert.deepEqual(Array.from(g.hand.subarray(4, 8)), Array.from(f.hand.subarray(4, 8)));
    assert.deepEqual(Array.from(g.lowerArm), Array.from(f.lowerArm));
    assert.ok(Array.from(f.hand.subarray(0, 4)).some(v => v !== 0), 'source buffers are not modified');
    assert.deepEqual(Array.from(g.chest), Array.from(f.chest));

    // The same photo at strictness 0.01 keeps everything (0.05 ≥ 0.02).
    const loose = new GatedFeatureView(0.01).load(f, 0, p);
    assert.deepEqual(Array.from(loose.hand), Array.from(f.hand));
});
