/*
 * Developer-only endpoints for the golden evaluation set (tools/golden/).
 * Enabled when GOLDEN_DIR is set, or in development when ../tools/golden exists.
 *
 *   tools/golden/images/                  the ~300 chosen photos
 *   tools/golden/manifest.json            { "images": { "<file>": ["normal", "inverted", ...] } }
 *   tools/golden/results/<engine>/<file>.json   per-image dumps written by the golden runner page
 *   tools/golden/verdicts.json            { "<engine>": { "<file>": "correct" | "partly" | "wrong" } }
 */
import express from 'express';
import fs from 'fs';
import path from 'path';
import {APP_DIR, IS_PACKAGED} from './native';

const IMAGE_EXT = new Set(['jpg', 'jpeg', 'jfif', 'png', 'webp', 'bmp', 'gif', 'avif', 'tif', 'tiff']);
export const CATEGORIES = ['normal', 'yoga/floor', 'inverted', 'occluded', 'small-subject', 'multi-person', 'high-res'];

export function goldenDir(): string | null {
    if (process.env.GOLDEN_DIR) return path.resolve(process.env.GOLDEN_DIR);
    if (IS_PACKAGED) return null;
    const dev = path.join(APP_DIR, '..', 'tools', 'golden');
    return fs.existsSync(dev) ? dev : null;
}

function safeName(s: string) {
    if (!/^[A-Za-z0-9._@+-]+$/.test(s) || s.includes('..')) throw new Error('Invalid name: ' + s);
    return s;
}

function safeImageRel(dir: string, rel: string) {
    const abs = path.resolve(dir, 'images', rel);
    if (!abs.startsWith(path.resolve(dir, 'images') + path.sep)) throw new Error('Invalid image path');
    return abs;
}

function listImages(root: string): string[] {
    const out: string[] = [];
    const walk = (dir: string, rel: string) => {
        if (!fs.existsSync(dir)) return;
        for (const d of fs.readdirSync(dir, {withFileTypes: true})) {
            if (d.isDirectory()) walk(path.join(dir, d.name), rel + d.name + '/');
            else if (IMAGE_EXT.has(d.name.split('.').pop()!.toLowerCase())) out.push(rel + d.name);
        }
    };
    walk(root, '');
    return out.sort();
}

function readJson(file: string, fallback: any) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf-8'));
    } catch (e) {
        return fallback;
    }
}

export function goldenRouter(): express.Router | null {
    const dir = goldenDir();
    if (!dir) return null;
    const router = express.Router();

    router.get('/manifest', (req, res) => {
        const manifest = readJson(path.join(dir, 'manifest.json'), {images: {}});
        const tags: Record<string, string[]> = manifest.images || {};
        const images = listImages(path.join(dir, 'images')).map(file => ({
            file,
            path: path.join(dir, 'images', file).replace(/\\/g, '/'),
            categories: tags[file] || [],
        }));
        res.json({dir: dir.replace(/\\/g, '/'), categories: CATEGORIES, images});
    });

    router.post('/manifest/tags', (req, res) => {
        try {
            const {file, categories} = req.body as { file: string, categories: string[] };
            safeImageRel(dir, file);
            const mfile = path.join(dir, 'manifest.json');
            const manifest = readJson(mfile, {images: {}});
            manifest.images = manifest.images || {};
            manifest.images[file] = (categories || []).filter(c => CATEGORIES.includes(c));
            fs.writeFileSync(mfile, JSON.stringify(manifest, null, 2));
            res.status(200).end();
        } catch (e) {
            res.status(400).send(String(e));
        }
    });

    router.post('/result', (req, res) => {
        try {
            const {engine, file, data} = req.body as { engine: string, file: string, data: any };
            safeImageRel(dir, file);
            const out = path.join(dir, 'results', safeName(engine), file + '.json');
            fs.mkdirSync(path.dirname(out), {recursive: true});
            fs.writeFileSync(out, JSON.stringify(data));
            res.status(200).end();
        } catch (e) {
            res.status(400).send(String(e));
        }
    });

    /** Per-run summary (images/sec, stage timing, engine status) → results/<engine>/_run.json */
    router.post('/run-summary', (req, res) => {
        try {
            const {engine, data} = req.body as { engine: string, data: any };
            const out = path.join(dir, 'results', safeName(engine), '_run.json');
            fs.mkdirSync(path.dirname(out), {recursive: true});
            fs.writeFileSync(out, JSON.stringify(data, null, 2));
            res.status(200).end();
        } catch (e) {
            res.status(400).send(String(e));
        }
    });

    router.get('/engines', (req, res) => {
        const rdir = path.join(dir, 'results');
        const engines = fs.existsSync(rdir)
            ? fs.readdirSync(rdir, {withFileTypes: true}).filter(d => d.isDirectory()).map(d => d.name)
            : [];
        res.json(engines);
    });

    router.get('/results', (req, res) => {
        try {
            const engine = safeName(String(req.query.engine || ''));
            const rdir = path.join(dir, 'results', engine);
            const out: Record<string, any> = {};
            for (const file of listImages(path.join(dir, 'images'))) {
                const f = path.join(rdir, file + '.json');
                if (fs.existsSync(f)) out[file] = readJson(f, null);
            }
            res.json(out);
        } catch (e) {
            res.status(400).send(String(e));
        }
    });

    router.get('/verdicts', (req, res) => {
        res.json(readJson(path.join(dir, 'verdicts.json'), {}));
    });

    router.post('/verdicts', (req, res) => {
        try {
            const {engine, file, verdict} = req.body as { engine: string, file: string, verdict: string | null };
            safeName(engine);
            safeImageRel(dir, file);
            if (verdict != null && !['correct', 'partly', 'wrong'].includes(verdict)) throw new Error('bad verdict');
            const vfile = path.join(dir, 'verdicts.json');
            const all = readJson(vfile, {});
            all[engine] = all[engine] || {};
            if (verdict == null) delete all[engine][file];
            else all[engine][file] = verdict;
            fs.writeFileSync(vfile, JSON.stringify(all, null, 2));
            res.status(200).end();
        } catch (e) {
            res.status(400).send(String(e));
        }
    });

    console.log(`[golden] evaluation endpoints enabled for ${dir}`);
    return router;
}
