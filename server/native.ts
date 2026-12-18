/*
 * Loading of native modules (better-sqlite3, sharp, onnxruntime-node).
 *
 * In development these resolve from server/node_modules as usual.
 * In the packaged exe (pkg), native binaries can't live inside the snapshot:
 * they (and the DLLs they depend on, such as onnxruntime.dll, DirectML.dll and
 * libvips) must sit next to the exe. scripts/stage-native.mjs installs them into
 * <exe dir>/native/node_modules, and this module requires them from there.
 */
import {createRequire} from 'module';
import path from 'path';

export const IS_PACKAGED = !!(process as any).pkg;

/** Folder that holds the exe (packaged) or the server project (development). */
export const APP_DIR = IS_PACKAGED
    ? path.dirname(process.execPath)
    // Compiled code runs from server/dist; tests run the .ts sources from server/.
    : (path.basename(__dirname) === 'dist' ? path.join(__dirname, '..') : __dirname);

const NATIVE_ROOT = IS_PACKAGED ? path.join(APP_DIR, 'native') : APP_DIR;

const nativeRequire = createRequire(path.join(NATIVE_ROOT, 'package.json'));

export function requireNative<T = any>(name: string): T {
    try {
        return nativeRequire(name);
    } catch (e) {
        const hint = IS_PACKAGED
            ? `Expected it in ${path.join(NATIVE_ROOT, 'node_modules')}. Re-run "npm run pack" (it stages native modules next to the exe).`
            : 'Run "npm install" in /server.';
        throw new Error(`Failed to load native module "${name}": ${(e as Error).message}\n${hint}`);
    }
}

/** Optional native module: returns null instead of throwing. */
export function tryRequireNative<T = any>(name: string): { module: T | null, error: string | null } {
    try {
        return {module: requireNative<T>(name), error: null};
    } catch (e) {
        return {module: null, error: (e as Error).message};
    }
}

export type NativeCheck = { name: string, ok: boolean, detail: string };

/**
 * Loads every native module the way the server uses it. better-sqlite3 loads its binary only when a
 * database is opened, so a ':memory:' database is created. A module built for another Node.js
 * version fails here with "compiled against a different Node.js version".
 */
export function checkNativeModules(): NativeCheck[] {
    const run = (name: string, fn: () => string): NativeCheck => {
        try {
            return {name, ok: true, detail: fn()};
        } catch (e) {
            return {name, ok: false, detail: (e as Error).message.split('\n').slice(0, 4).join(' ')};
        }
    };
    return [
        run('better-sqlite3', () => {
            const Sqlite = requireNative('better-sqlite3');
            const db = new Sqlite(':memory:');
            const v = db.prepare('SELECT sqlite_version() AS v').get().v;
            db.close();
            return 'SQLite ' + v;
        }),
        run('sharp', () => 'libvips ' + requireNative('sharp').versions.vips),
        run('onnxruntime-node', () => {
            const ort = requireNative('onnxruntime-node');
            return 'onnxruntime ' + (ort.env?.versions?.common || 'loaded');
        }),
    ];
}

export function logNativeChecks(checks: NativeCheck[]) {
    for (const c of checks) {
        if (c.ok) console.log(`[native] ${c.name}: ok (${c.detail})`);
        else console.error(`[native] ${c.name}: FAILED: ${c.detail}`);
    }
    if (checks.some(c => !c.ok)) {
        console.error(`[native] Node.js ${process.version} (ABI ${process.versions.modules}). ` +
            (IS_PACKAGED
                ? 'Rebuild with "npm run pack" in /server: it stages modules built for this exe\'s Node.js version.'
                : 'Run "npm install" (or "npm rebuild") in /server with this Node.js version.'));
    }
}
