#!/usr/bin/env node
// Share of "correct" verdicts per preset and category (acceptance 3), with the change against a
// baseline preset, and images/sec of each run (guide §11).
//
//   node tools/golden/report.mjs [--baseline legacy-cpu] [--dir tools/golden]
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = (k, d) => {
    const i = argv.indexOf('--' + k);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const dir = path.resolve(arg('dir', process.env.GOLDEN_DIR || here));
const baseline = arg('baseline', 'legacy-cpu');
const HARD = ['yoga/floor', 'inverted', 'occluded', 'small-subject', 'multi-person', 'high-res'];
const CATEGORIES = ['normal', ...HARD];

const read = (f, d) => fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf-8')) : d;
const manifest = read(path.join(dir, 'manifest.json'), {images: {}});
const verdicts = read(path.join(dir, 'verdicts.json'), {});
const tags = manifest.images || {};

function share(engine, category) {
    const files = Object.keys(tags).filter(f => !category || (tags[f] || []).includes(category));
    const vs = files.map(f => verdicts[engine]?.[f]).filter(Boolean);
    if (!vs.length) return null;
    return {n: vs.length, correct: vs.filter(v => v === 'correct').length};
}

const engines = Object.keys(verdicts).sort((a, b) => (a === baseline ? -1 : b === baseline ? 1 : a.localeCompare(b)));
if (!engines.length) {
    console.log('No verdicts yet: review the dumps on /golden.html first.');
    process.exit(0);
}
const fmt = s => s ? `${(100 * s.correct / s.n).toFixed(1).padStart(5)} % (${s.correct}/${s.n})` : '      –        ';
console.log(`Correct share per category (baseline: ${baseline})\n`);
console.log('category'.padEnd(15) + engines.map(e => e.padEnd(26)).join(''));
for (const c of [...CATEGORIES, null]) {
    const row = engines.map(e => {
        const s = share(e, c);
        const b = share(baseline, c);
        let delta = '';
        if (s && b && e !== baseline) {
            const d = 100 * (s.correct / s.n - b.correct / b.n);
            delta = ` ${d >= 0 ? '+' : ''}${d.toFixed(1)}`;
        }
        return (fmt(s) + delta).padEnd(26);
    });
    console.log((c || '(all)').padEnd(15) + row.join(''));
}

console.log('\nSpeed (from results/<preset>/_run.json):');
for (const e of engines) {
    const s = read(path.join(dir, 'results', e, '_run.json'), null);
    console.log(`  ${e.padEnd(22)} ${s ? s.imagesPerSec.toFixed(3) + ' images/sec, BlazePose ' + s.status?.delegate + ', server ' + (s.status?.serverEp || '-') : 'no run summary'}`);
}
