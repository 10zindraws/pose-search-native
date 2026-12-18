#!/usr/bin/env node
// Parity and reproduction checks on golden-set dumps (tools/golden/results/<preset>/*.json).
//
//   Parity test (guide §4.4), every pair of the listed presets:
//     node tools/golden/parity.mjs --engines tasks-gpu-full,tasks-cpu-full,legacy-cpu
//       median 2D landmark difference < 0.5 % of the image diagonal
//       median angle difference of every feature buffer < 3°
//       detection rate within ±1 percentage point
//
//   Exact reproduction (acceptance 1): landmarks and pre-v2 (gated) features within 1e-5
//     node tools/golden/parity.mjs --exact legacy-cpu --baseline legacy-cpu-phase1
//     node tools/golden/parity.mjs --exact legacy-cpu --db "<folder>/.pose_search/data.db.bak-..."
//       (--db reads features stored by the previous app version; needs server/node_modules)
//
// Exit code 1 when a check fails.
import fs from 'node:fs';
import path from 'node:path';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, a, i, all) => {
    if (a.startsWith('--')) acc.push([a.slice(2), all[i + 1] && !all[i + 1].startsWith('--') ? all[i + 1] : true]);
    return acc;
}, []));
const goldenDir = path.resolve(args.dir || process.env.GOLDEN_DIR || here);
const resultsDir = path.join(goldenDir, 'results');

const LAYOUT = {
    chest: [['q', 0]], face: [['q', 0]], crotch: [['q', 0]],
    upperArm: [['v', 0], ['v', 3]], lowerArm: [['v', 0], ['v', 3]],
    thigh: [['v', 0], ['v', 3]], calf: [['v', 0], ['v', 3]],
    hand: [['q', 0], ['q', 4]], foot: [['q', 0], ['q', 4]],
};
const DB_COLUMN = {upperArm: 'upper_arm', lowerArm: 'lower_arm'};

function loadRun(name) {
    const dir = path.join(resultsDir, name);
    if (!fs.existsSync(dir)) throw new Error(`No results for "${name}" in ${resultsDir}`);
    const out = {};
    const walk = (d, rel) => {
        for (const e of fs.readdirSync(d, {withFileTypes: true})) {
            if (e.isDirectory()) walk(path.join(d, e.name), rel + e.name + '/');
            else if (e.name.endsWith('.json') && e.name !== '_run.json') {
                const r = JSON.parse(fs.readFileSync(path.join(d, e.name), 'utf-8'));
                out[r.file || rel + e.name.slice(0, -5)] = r;
            }
        }
    };
    walk(dir, '');
    const summaryFile = path.join(dir, '_run.json');
    const summary = fs.existsSync(summaryFile) ? JSON.parse(fs.readFileSync(summaryFile, 'utf-8')) : null;
    return {name, results: out, summary};
}

const median = v => {
    if (!v.length) return NaN;
    const s = [...v].sort((a, b) => a - b);
    const m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const pct = (v, p) => {
    if (!v.length) return NaN;
    const s = [...v].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(p * s.length))];
};
const isZero = (a, o, n) => {
    for (let i = 0; i < n; ++i) if (a[o + i] !== 0) return false;
    return true;
};
function quatAngleDeg(a, b) {
    const na = Math.hypot(...a), nb = Math.hypot(...b);
    const d = Math.abs(a.reduce((s, v, i) => s + v * b[i], 0)) / (na * nb);
    return 2 * Math.acos(Math.min(1, d)) * 180 / Math.PI;
}
function vecAngleDeg(a, b) {
    const d = a.reduce((s, v, i) => s + v * b[i], 0) / (Math.hypot(...a) * Math.hypot(...b));
    return Math.acos(Math.max(-1, Math.min(1, d))) * 180 / Math.PI;
}

function compare(A, B) {
    const files = Object.keys(A.results).filter(f => B.results[f]);
    const lm = [];
    const perImage = [];
    const feat = Object.fromEntries(Object.keys(LAYOUT).map(k => [k, []]));
    let detA = 0, detB = 0;
    for (const f of files) {
        const a = A.results[f], b = B.results[f];
        if (a.detected) detA++;
        if (b.detected) detB++;
        if (!a.detected || !b.detected) continue;
        const pa = a.persons[0], pb = b.persons[0];
        const W = a.width || b.width, H = a.height || b.height;
        const diag = Math.hypot(W, H);
        const d = [];
        for (let j = 0; j < 33; ++j) {
            const dx = (pa.landmarks[j * 7] - pb.landmarks[j * 7]) * W;
            const dy = (pa.landmarks[j * 7 + 1] - pb.landmarks[j * 7 + 1]) * H;
            d.push(100 * Math.hypot(dx, dy) / diag);
        }
        lm.push(...d);
        perImage.push(median(d));
        for (const [name, slots] of Object.entries(LAYOUT)) {
            const fa = pa.features?.[name], fb = pb.features?.[name];
            if (!fa || !fb) continue;
            for (const [kind, o] of slots) {
                const n = kind === 'q' ? 4 : 3;
                if (isZero(fa, o, n) || isZero(fb, o, n)) continue;
                const va = fa.slice(o, o + n), vb = fb.slice(o, o + n);
                feat[name].push(kind === 'q' ? quatAngleDeg(va, vb) : vecAngleDeg(va, vb));
            }
        }
    }
    const rateA = 100 * detA / Math.max(1, files.length);
    const rateB = 100 * detB / Math.max(1, files.length);
    const lmMedian = median(lm);
    const featMedians = Object.fromEntries(Object.entries(feat).map(([k, v]) => [k, median(v)]));
    const featOk = Object.values(featMedians).every(m => isNaN(m) || m < 3);
    const pass = lmMedian < 0.5 && featOk && Math.abs(rateA - rateB) <= 1;
    console.log(`\n== ${A.name} vs ${B.name}  (${files.length} common images, ${perImage.length} detected by both)`);
    console.log(`  landmark 2D diff, % of diagonal: median ${lmMedian.toFixed(3)} (limit 0.5), p90 per-image median ${pct(perImage, 0.9).toFixed(3)}  ${lmMedian < 0.5 ? 'PASS' : 'FAIL'}`);
    for (const [k, m] of Object.entries(featMedians)) {
        console.log(`  feature ${k.padEnd(9)} median angle ${isNaN(m) ? '   n/a' : m.toFixed(2).padStart(6)}° (limit 3°) over ${feat[k].length}  ${isNaN(m) || m < 3 ? 'PASS' : 'FAIL'}`);
    }
    console.log(`  detection rate ${rateA.toFixed(1)} % vs ${rateB.toFixed(1)} % (Δ ${(rateA - rateB).toFixed(1)}, limit ±1)  ${Math.abs(rateA - rateB) <= 1 ? 'PASS' : 'FAIL'}`);
    console.log(`  => ${pass ? 'PASS' : 'FAIL'}`);
    return pass;
}

function speed(run) {
    const s = run.summary;
    if (!s) return `${run.name}: no _run.json`;
    return `${run.name}: ${s.imagesPerSec.toFixed(3)} images/sec over ${s.images} images` +
        ` (BlazePose ${s.status?.delegate}, server ${s.status?.serverEp || '-'})`;
}

function exactAgainstRun(A, B) {
    let worst = 0, n = 0, missing = 0;
    for (const f of Object.keys(A.results)) {
        const a = A.results[f], b = B.results[f];
        if (!b) {
            missing++;
            continue;
        }
        if (a.detected !== b.detected) {
            console.log(`  ${f}: detected ${a.detected} vs ${b.detected}`);
            worst = Infinity;
            continue;
        }
        if (!a.detected) continue;
        const pa = a.persons[0], pb = b.persons[0];
        for (let i = 0; i < pa.landmarks.length; ++i) worst = Math.max(worst, Math.abs(pa.landmarks[i] - pb.landmarks[i]));
        for (const k of Object.keys(LAYOUT)) {
            const fa = pa.featuresLegacyGate[k], fb = pb.featuresLegacyGate[k];
            for (let i = 0; i < fa.length; ++i) worst = Math.max(worst, Math.abs(fa[i] - fb[i]));
        }
        n++;
    }
    return {worst, n, missing};
}

function exactAgainstDb(A, dbFile) {
    const req = createRequire(path.join(here, '..', '..', 'server', 'package.json'));
    const Database = req('better-sqlite3');
    const db = new Database(dbFile, {readonly: true});
    const cols = new Set(db.prepare('PRAGMA table_info(records)').all().map(c => c.name));
    const where = cols.has('person_idx') ? ' AND person_idx = 0' : '';
    const stmt = db.prepare(`SELECT * FROM records WHERE filename = ?${where}`);
    let worst = 0, n = 0, missing = 0;
    for (const f of Object.keys(A.results)) {
        const a = A.results[f];
        // Records are stored relative to the scanned folder; try the file name as is and its basename.
        const row = stmt.get(f) || stmt.get(path.basename(f));
        if (!row || !a.detected) {
            if (!row) missing++;
            continue;
        }
        const pa = a.persons[0];
        const lm = new Float32Array(row.landmarks.buffer, row.landmarks.byteOffset, row.landmarks.length / 4);
        for (let i = 0; i < lm.length; ++i) worst = Math.max(worst, Math.abs(lm[i] - pa.landmarks[i]));
        for (const k of Object.keys(LAYOUT)) {
            const blob = row[DB_COLUMN[k] || k];
            if (!blob) continue; // old rows may lack hand/foot
            const fb = new Float32Array(blob.buffer, blob.byteOffset, blob.length / 4);
            const fa = pa.featuresLegacyGate[k];
            for (let i = 0; i < fb.length; ++i) worst = Math.max(worst, Math.abs(fa[i] - fb[i]));
        }
        n++;
    }
    db.close();
    return {worst, n, missing};
}

let ok = true;
if (args.exact) {
    const A = loadRun(args.exact);
    const res = args.db ? exactAgainstDb(A, args.db) : exactAgainstRun(A, loadRun(args.baseline));
    const pass = res.worst <= 1e-5;
    console.log(`Exact reproduction ${args.exact} vs ${args.db || args.baseline}: ${res.n} images compared, ` +
        `${res.missing} missing, max |Δ| = ${res.worst.toExponential(2)} (limit 1e-5)  ${pass ? 'PASS' : 'FAIL'}`);
    ok = pass && res.n > 0;
} else {
    const names = String(args.engines || 'tasks-gpu-full,tasks-cpu-full,legacy-cpu').split(',').map(s => s.trim()).filter(Boolean);
    const runs = names.map(loadRun);
    console.log('Speed:');
    for (const r of runs) console.log('  ' + speed(r));
    for (let i = 0; i < runs.length; ++i) {
        for (let j = i + 1; j < runs.length; ++j) ok = compare(runs[i], runs[j]) && ok;
    }
}
process.exit(ok ? 0 : 1);
