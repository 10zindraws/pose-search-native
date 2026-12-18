// Stages native modules next to the packaged exe (run on the Windows build machine).
//
//   dist/PoseSearch.exe
//   dist/native/package.json
//   dist/native/node_modules/{better-sqlite3, sharp, @img/sharp-win32-x64, onnxruntime-node, ...}
//   dist/models/            (copied from server/models if present; checked by SHA-256 at runtime)
//
// The exe loads these with createRequire (see native.ts). They must not go into the pkg snapshot:
// onnxruntime.dll, DirectML.dll, libvips and better_sqlite3.node have to be real files on disk.
//
// sharp and onnxruntime-node use Node-API and run on any Node.js version. better-sqlite3 does not:
// its binary must match the Node.js inside the exe (pkg.config.json "targets", e.g. node22 → ABI 127),
// not the Node.js that runs this script. It is therefore re-fetched for the exe's Node.js version, and
// the exe's own self-test (POSE_SEARCH_SELFTEST=1) is run at the end when this machine can run it.
import {execFileSync, execSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(serverDir, 'package.json'), 'utf-8'));
const NATIVE = ['better-sqlite3', 'sharp', 'onnxruntime-node'];

const pkgConfig = JSON.parse(fs.readFileSync(path.join(serverDir, 'pkg.config.json'), 'utf-8'));
const target = String(pkgConfig.targets?.[0] || '');
const m = /^node(\d+)-(win|linux|macos|alpine|linuxstatic)-(x64|arm64)$/.exec(target);
if (!m) throw new Error(`Unsupported pkg target "${target}" in pkg.config.json (expected e.g. node22-win-x64)`);
const [, nodeMajor, os, arch] = m;
const platform = {win: 'win32', linux: 'linux', alpine: 'linux', linuxstatic: 'linux', macos: 'darwin'}[os];
const exePath = path.join(serverDir, 'dist', platform === 'win32' ? 'PoseSearch.exe' : 'PoseSearch');

const nativeDir = path.join(serverDir, 'dist', 'native');
fs.rmSync(nativeDir, {recursive: true, force: true});
fs.mkdirSync(nativeDir, {recursive: true});

const dependencies = {};
for (const name of NATIVE) {
    const version = pkg.dependencies[name];
    if (!version) throw new Error(`${name} missing from server/package.json dependencies`);
    if (/^[\^~]/.test(version)) throw new Error(`${name} must be pinned to an exact version (got ${version})`);
    dependencies[name] = version;
}
fs.writeFileSync(path.join(nativeDir, 'package.json'), JSON.stringify({
    name: 'pose-search-native-modules',
    private: true,
    dependencies,
}, null, 2));

if (process.platform !== platform || process.arch !== arch) {
    console.warn(`[stage-native] This machine is ${process.platform}-${process.arch} but the exe targets ${platform}-${arch}: ` +
        'sharp and onnxruntime-node would be installed for this machine. Run "npm run pack" on the target platform.');
}
execSync('npm install --omit=dev --no-audit --no-fund', {cwd: nativeDir, stdio: 'inherit'});

// better-sqlite3 for the exe's Node.js (major version → ABI), whatever Node.js runs this script.
const sqliteDir = path.join(nativeDir, 'node_modules', 'better-sqlite3');
const prebuildBin = path.join(nativeDir, 'node_modules', 'prebuild-install', 'bin.js');
const nodeTarget = `${nodeMajor}.0.0`;
console.log(`[stage-native] Fetching better-sqlite3 ${dependencies['better-sqlite3']} for Node.js ${nodeMajor} ` +
    `(${platform}-${arch}); this script runs on Node.js ${process.versions.node}.`);
try {
    execFileSync(process.execPath, [prebuildBin, '--runtime', 'node', '--target', nodeTarget,
        '--platform', platform, '--arch', arch, '--force', '--verbose'], {cwd: sqliteDir, stdio: 'inherit'});
} catch (e) {
    if (process.platform !== platform) throw new Error('No better-sqlite3 prebuild for the exe target, and it cannot be compiled from here.');
    console.warn('[stage-native] No prebuilt binary; compiling better-sqlite3 for Node.js ' + nodeTarget + ' with node-gyp.');
    execSync(`npx --yes node-gyp@11 rebuild --release --target=${nodeTarget} --arch=${arch}`, {cwd: sqliteDir, stdio: 'inherit'});
}

const modelsSrc = path.join(serverDir, 'models');
const modelsDst = path.join(serverDir, 'dist', 'models');
if (fs.existsSync(path.join(modelsSrc, 'manifest.json'))) {
    fs.rmSync(modelsDst, {recursive: true, force: true});
    fs.mkdirSync(modelsDst, {recursive: true});
    for (const f of fs.readdirSync(modelsSrc)) {
        if (f === 'manifest.json' || f.endsWith('.onnx')) fs.copyFileSync(path.join(modelsSrc, f), path.join(modelsDst, f));
    }
    console.log('[stage-native] Copied models to', modelsDst);
} else {
    console.warn('[stage-native] server/models/manifest.json not found: the exe will run without the detector/referee ' +
        '(BlazePose on whole images only). Run tools/fetch_models.py first.');
}
// Self-test: the exe loads every native module from dist/native and exits.
if (process.platform === platform && process.arch === arch && fs.existsSync(exePath)) {
    console.log('[stage-native] Self-test of', path.relative(serverDir, exePath));
    try {
        execFileSync(exePath, [], {cwd: path.dirname(exePath), stdio: 'inherit', env: {...process.env, POSE_SEARCH_SELFTEST: '1'}});
    } catch (e) {
        console.error('[stage-native] The packaged exe cannot load its native modules (see the lines above).');
        process.exit(1);
    }
} else {
    console.warn('[stage-native] Self-test skipped (exe missing or built for another platform).');
}
console.log('[stage-native] Done. Ship dist/PoseSearch.exe together with dist/native/ and dist/models/.');
