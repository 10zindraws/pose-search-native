import path from 'path';
import bodyParser from 'body-parser';
import cors from 'cors';
import dotenv from 'dotenv';
import express from 'express';
import fs from 'fs';
import os from 'os';
import {clearDiscard, getDb, loadFolder, saveToFolder} from './db';
import {getFileSystemRoot} from './get-file-system-root';
import {goldenRouter} from './golden';
import {gpuNames} from './gpu-info';
import {crop, orientedSize} from './imaging';
import {checkNativeModules, IS_PACKAGED, logNativeChecks} from './native';
import {detectPersons, engineInfo, runReferee} from './pose/engine';

dotenv.config();

// `PoseSearch.exe` with POSE_SEARCH_SELFTEST=1 only checks the native modules (npm run pack does this).
if (process.env.POSE_SEARCH_SELFTEST === '1') {
    const checks = checkNativeModules();
    logNativeChecks(checks);
    process.exit(checks.every(c => c.ok) ? 0 : 1);
}

const app = express();
const port = process.env.PORT || 11419;

app.use(cors({exposedHeaders: ['X-Width', 'X-Height', 'X-Crop', 'X-Image-Size']}));
app.use(bodyParser.json({limit: '200mb'}));
app.use(bodyParser.urlencoded({limit: '50mb', extended: true}));
app.use(express.static(path.join(__dirname, '../public')));

app.get('/fs/homedir', async (req, res) => {
    res.send(os.homedir());
});

app.get('/fs/root', async (req, res) => {
    res.json(await getFileSystemRoot());
});

app.get('/fs/dir', async (req, res) => {
    const path = req.query.path as string;
    if (!path) {
        res.status(400).send();
        return;
    }
    try {
        const files = await fs.promises.readdir(path, {withFileTypes: true});
        res.json(files.filter(dirent => dirent.isDirectory()).map(dirent => dirent.name));
    } catch (err) {
        res.json([]);
    }
});

app.get('/fs/files', async (req, res) => {
    let path = req.query.path as string;
    if (!path) return res.status(400).send();
    if (!path.endsWith('/')) path += '/';

    try {
        const stack: [string, string][] = [[path, '']];
        const ret: string[] = [];
        while (stack.length) {
            const pair = stack.pop();
            if (!pair) break;
            const dir = pair[0];
            const midPath = pair[1];

            let dirents;
            try {
                dirents = await fs.promises.readdir(dir, {withFileTypes: true});
            } catch (err) {
                console.warn(`Skipping directory ${dir} due to access error.`);
                continue;
            }

            for (let dirent of dirents) {
                if (dirent.isDirectory()) {
                    if (dirent.name.startsWith('.')) continue;
                    stack.push([dir + dirent.name + '/', midPath + dirent.name + '/']);
                } else {
                    ret.push(midPath + dirent.name);
                }
            }
        }
        res.json(ret);
    } catch (err) {
        res.status(500).send(err);
    }
});

const MIME: { [ext: string]: string } = {
    'jpg': 'image/jpeg', 'jpeg': 'image/jpeg', 'jfif': 'image/jpeg', 'pjpeg': 'image/jpeg', 'pjp': 'image/jpeg',
    'png': 'image/png', 'apng': 'image/apng', 'webp': 'image/webp', 'bmp': 'image/bmp', 'gif': 'image/gif',
    'avif': 'image/avif',
};

app.get('/fs/file', async (req, res) => {
    const path = req.query.path as string;
    try {
        const file = await fs.promises.readFile(path);
        const ext = path.substring(path.lastIndexOf('.') + 1).toLowerCase();
        res.writeHead(200, {'Content-Type': MIME[ext] || 'application/octet-stream'});
        res.end(file, 'binary');
    } catch (err) {
        res.status(404).send(err);
    }
});

/** Oriented (EXIF-applied) size of an image. */
app.get('/fs/image-info', async (req, res) => {
    const file = req.query.path as string;
    if (!file) return res.status(400).end();
    try {
        res.json(await orientedSize(file));
    } catch (e) {
        res.status(422).send(String(e));
    }
});

/**
 * Crop from the full-resolution, EXIF-oriented image.
 * format=raw (default) answers RGBA bytes with X-Width / X-Height headers.
 */
app.get('/fs/crop', async (req, res) => {
    const file = req.query.path as string;
    const num = (k: string) => parseFloat(req.query[k] as string);
    const x = num('x'), y = num('y'), w = num('w'), h = num('h');
    const max = parseInt(req.query.max as string, 10) || 1024;
    const format = ((req.query.format as string) || 'raw') as 'raw' | 'jpeg' | 'png';
    if (!file || ![x, y, w, h].every(isFinite) || w <= 0 || h <= 0 || !['raw', 'jpeg', 'png'].includes(format)) {
        return res.status(400).end();
    }
    try {
        const out = await crop(file, {x, y, w, h}, max, format);
        res.setHeader('X-Width', String(out.outWidth));
        res.setHeader('X-Height', String(out.outHeight));
        res.setHeader('X-Crop', [out.rect.x, out.rect.y, out.rect.w, out.rect.h].join(','));
        res.setHeader('X-Image-Size', `${out.imageWidth},${out.imageHeight}`);
        res.setHeader('Content-Type', format === 'raw' ? 'application/octet-stream' : `image/${format}`);
        res.end(out.buffer);
    } catch (e) {
        res.status(422).send(String(e));
    }
});

app.post('/pose/detect', async (req, res) => {
    const file = (req.query.path as string) || req.body?.path;
    const input = parseInt((req.query.input as string) || req.body?.input, 10) || 640;
    if (!file) return res.status(400).end();
    try {
        res.json(await detectPersons(file, input));
    } catch (e) {
        res.status(503).send(String((e as Error).message || e));
    }
});

app.post('/pose/referee', async (req, res) => {
    const {path: file, boxes} = req.body || {};
    if (!file || !Array.isArray(boxes)) return res.status(400).end();
    try {
        res.json(await runReferee(file, boxes));
    } catch (e) {
        res.status(503).send(String((e as Error).message || e));
    }
});

app.get('/pose/engine-info', async (req, res) => {
    try {
        res.json(await engineInfo(await gpuNames()));
    } catch (e) {
        res.status(500).send(String(e));
    }
});

app.get('/ds/dataset', async (req, res) => {
    try {
        if (!fs.existsSync('./dataset.json')) return res.json({});
        const json = await fs.promises.readFile('./dataset.json');
        res.send(json);
    } catch (e) {
        res.json({});
    }
});

app.post('/ds/dataset', async (req, res) => {
    try {
        await fs.promises.writeFile('./dataset.json', JSON.stringify(req.body));
        res.status(200).end();
    } catch (e) {
        res.status(500).send(e);
    }
});

function folderParam(req: express.Request) {
    let folderPath = req.query.path as string;
    if (!folderPath) return null;
    if (!folderPath.endsWith('/')) folderPath += '/';
    return folderPath;
}

app.get('/ds/records_db', async (req, res) => {
    const folderPath = folderParam(req);
    if (!folderPath) return res.status(400).end();
    try {
        res.json(loadFolder(getDb(folderPath)));
    } catch (e) {
        console.error('[records_db] load failed for', folderPath, e);
        res.status(500).send(String(e));
    }
});

app.post('/ds/records_db', async (req, res) => {
    const folderPath = folderParam(req);
    if (!folderPath) return res.status(400).end();
    try {
        saveToFolder(getDb(folderPath), req.body || {});
        res.status(200).end();
    } catch (e) {
        console.error('[records_db] save failed for', folderPath, e);
        res.status(500).send(String(e));
    }
});

app.post('/ds/clear_discard', async (req, res) => {
    const folderPath = folderParam(req);
    if (!folderPath) return res.status(400).end();
    try {
        clearDiscard(getDb(folderPath));
        res.status(200).end();
    } catch (e) {
        res.status(500).send(String(e));
    }
});

const golden = goldenRouter();
if (golden) app.use('/golden', golden);

app.listen(port, async () => {
    // Report broken native modules at startup instead of as a bare 500 on the first scan.
    if (IS_PACKAGED || process.env.NODE_ENV !== 'development') logNativeChecks(checkNativeModules());
    if (process.env.NODE_ENV === 'development') return;
    console.log(`[server]: Server is running at http://localhost:${port}`);
});
