// Self-hosts MediaPipe Tasks Vision under public/assets/tasks-vision/ (the app must work offline):
//   vision_bundle.mjs, wasm/*            copied from node_modules/@mediapipe/tasks-vision (pinned in package.json)
//   pose_landmarker_heavy.task           downloaded once from Google's model bucket (versioned URL)
// The SHA-256 of every file is pinned in tasks-vision.lock.json. If the lock has no hash yet, the
// first download records it (trust on first use); later runs refuse a mismatch.
//
//   node scripts/fetch-tasks-vision.mjs              copy + download + verify
//   node scripts/fetch-tasks-vision.mjs --if-missing skip when everything is present and verified
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const uiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkgDir = path.join(uiDir, 'node_modules', '@mediapipe', 'tasks-vision');
const outDir = path.join(uiDir, 'public', 'assets', 'tasks-vision');
const lockFile = path.join(uiDir, 'tasks-vision.lock.json');
const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_heavy/float16/1/pose_landmarker_heavy.task';
const ifMissing = process.argv.includes('--if-missing');

const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const lock = fs.existsSync(lockFile) ? JSON.parse(fs.readFileSync(lockFile, 'utf-8')) : {files: {}};
lock.files = lock.files || {};

const installed = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf-8')).version;
const pinned = JSON.parse(fs.readFileSync(path.join(uiDir, 'package.json'), 'utf-8')).dependencies['@mediapipe/tasks-vision'];
if (installed !== pinned) {
    console.error(`@mediapipe/tasks-vision ${installed} is installed but package.json pins ${pinned}. Run npm install.`);
    process.exit(1);
}

const wanted = [
    'vision_bundle.mjs',
    ...fs.readdirSync(path.join(pkgDir, 'wasm')).map(f => 'wasm/' + f),
    'pose_landmarker_heavy.task',
];

function verifyAll() {
    for (const rel of wanted) {
        const f = path.join(outDir, rel);
        if (!fs.existsSync(f)) return false;
        const want = lock.files[rel];
        if (want && sha256(f) !== want) return false;
    }
    return lock.tasksVision === installed;
}

if (ifMissing && verifyAll()) process.exit(0);

fs.mkdirSync(path.join(outDir, 'wasm'), {recursive: true});
for (const rel of wanted) {
    if (rel === 'pose_landmarker_heavy.task') continue;
    fs.copyFileSync(path.join(pkgDir, rel), path.join(outDir, rel));
}

const modelPath = path.join(outDir, 'pose_landmarker_heavy.task');
if (!fs.existsSync(modelPath) || (lock.files['pose_landmarker_heavy.task'] && sha256(modelPath) !== lock.files['pose_landmarker_heavy.task'])) {
    console.log('Downloading', MODEL_URL);
    let res;
    try {
        res = await fetch(MODEL_URL);
    } catch (e) {
        console.error(`Download failed (${e.cause?.code || e.message}). Download it manually into ${modelPath}.`);
        process.exit(1);
    }
    if (!res.ok) {
        console.error(`Download failed: ${res.status} ${res.statusText}. Download it manually into ${modelPath}.`);
        process.exit(1);
    }
    fs.writeFileSync(modelPath, Buffer.from(await res.arrayBuffer()));
}

let changed = lock.tasksVision !== installed;
for (const rel of wanted) {
    const actual = sha256(path.join(outDir, rel));
    const want = lock.files[rel];
    if (want && want !== actual) {
        // Copied package files change with the pinned version; the model must never change silently.
        if (rel === 'pose_landmarker_heavy.task' || lock.tasksVision === installed) {
            console.error(`SHA-256 mismatch for ${rel}: lock has ${want}, file is ${actual}.`);
            process.exit(1);
        }
    }
    if (want !== actual) {
        lock.files[rel] = actual;
        changed = true;
    }
}
lock.tasksVision = installed;
lock.modelUrl = MODEL_URL;
if (changed) {
    fs.writeFileSync(lockFile, JSON.stringify(lock, null, 2) + '\n');
    console.log('Updated', path.relative(uiDir, lockFile), '— commit it to pin these hashes.');
}
console.log(`MediaPipe Tasks Vision ${installed} ready in ${path.relative(uiDir, outDir)}`);
