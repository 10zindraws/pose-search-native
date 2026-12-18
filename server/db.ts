/*
 * Per-folder SQLite store (<folder>/.pose_search/data.db).
 *
 * Schema history
 *   v1 (no meta table): records(filename PK, width, height, landmarks, <features>), discard(filename PK)
 *   v2: meta(key, value); records keyed by (filename, person_idx) with engine, engine_version,
 *       bbox, agreement, quality; discard keyed by (filename, engine).
 *
 * Migration from v1 always writes a backup (data.db.bak-<timestamp>) first and runs in one
 * transaction, so a failure leaves the original file untouched. The 33x7 landmark blob and the
 * feature blobs are copied byte for byte.
 */
import fs from 'fs';
import path from 'path';
import type BetterSqlite3 from 'better-sqlite3';
import {requireNative} from './native';

type Database = BetterSqlite3.Database;

export const SCHEMA_VERSION = 2;
export const LEGACY_ENGINE = 'mediapipe-legacy-cpu';
/** Feature version written into migrated v1 databases (features computed with visibility gating). */
export const LEGACY_FEATURE_VERSION = 1;

export const FEATURE_COLUMNS = ['chest', 'face', 'upper_arm', 'lower_arm', 'crotch', 'thigh', 'calf', 'hand', 'foot'] as const;
/** JSON field name used by the client for each feature column. */
export const FEATURE_JSON_NAMES: Record<typeof FEATURE_COLUMNS[number], string> = {
    chest: 'chest', face: 'face', upper_arm: 'upperArm', lower_arm: 'lowerArm', crotch: 'crotch',
    thigh: 'thigh', calf: 'calf', hand: 'hand', foot: 'foot',
};

const CREATE_V2 = `
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS records (
        filename TEXT NOT NULL,
        person_idx INTEGER NOT NULL DEFAULT 0,
        width INTEGER,
        height INTEGER,
        landmarks BLOB,
        chest BLOB, face BLOB, upper_arm BLOB, lower_arm BLOB, crotch BLOB, thigh BLOB, calf BLOB, hand BLOB, foot BLOB,
        engine TEXT,
        engine_version TEXT,
        bbox TEXT,
        agreement REAL,
        quality TEXT,
        PRIMARY KEY (filename, person_idx)
    );
    CREATE TABLE IF NOT EXISTS discard (
        filename TEXT NOT NULL,
        engine TEXT NOT NULL,
        PRIMARY KEY (filename, engine)
    );
`;

export type DbRecordJson = {
    filename: string;
    personIdx: number;
    width: number;
    height: number;
    landmarks: string | null;
    engine: string | null;
    engineVersion: string | null;
    bbox: [number, number, number, number] | null;
    agreement: number | null;
    quality: string | null;
    [feature: string]: any;
};

export type SaveImagePayload = {
    filename: string;
    persons: Partial<DbRecordJson>[];
};

export type SavePayload = {
    /** Each listed image has all of its rows replaced by `persons`. */
    images?: SaveImagePayload[];
    discards?: { filename: string, engine: string }[];
    /** Set meta.feature_version after a successful save (client sends it once all features are current). */
    featureVersion?: number;
    // Legacy (pre-v2 client) shape:
    records?: Partial<DbRecordJson>[];
    discard?: string[];
};

function tableExists(db: Database, name: string) {
    return !!db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name=?`).get(name);
}

function columnsOf(db: Database, table: string): Set<string> {
    return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as any[]).map(c => c.name));
}

export function getMeta(db: Database, key: string): string | null {
    if (!tableExists(db, 'meta')) return null;
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as any;
    return row ? row.value : null;
}

export function setMeta(db: Database, key: string, value: string | number) {
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(key, String(value));
}

export function getSchemaVersion(db: Database): number {
    if (tableExists(db, 'meta')) {
        const v = getMeta(db, 'schema_version');
        return v ? parseInt(v, 10) : SCHEMA_VERSION;
    }
    if (tableExists(db, 'records')) return 1;
    return 0; // empty database
}

function timestamp() {
    const d = new Date();
    const p = (n: number, w = 2) => String(n).padStart(w, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${p(d.getMilliseconds(), 3)}`;
}

/** Consistent copy of the open database next to it. Returns the backup path. */
export function backupDatabase(db: Database, dbPath: string): string {
    let backupPath = `${dbPath}.bak-${timestamp()}`;
    let n = 1;
    while (fs.existsSync(backupPath)) backupPath = `${dbPath}.bak-${timestamp()}-${n++}`;
    db.exec(`VACUUM INTO '${backupPath.replace(/'/g, "''")}'`);
    if (!fs.existsSync(backupPath)) throw new Error('Backup was not written: ' + backupPath);
    return backupPath;
}

function migrateV1ToV2(db: Database) {
    const recordCols = columnsOf(db, 'records');
    const select = (col: string) => recordCols.has(col) ? col : 'NULL';
    const featureSelect = FEATURE_COLUMNS.map(select).join(', ');
    const discardCols = tableExists(db, 'discard') ? columnsOf(db, 'discard') : new Set<string>();

    db.transaction(() => {
        db.exec(`
            CREATE TABLE records_v2 (
                filename TEXT NOT NULL,
                person_idx INTEGER NOT NULL DEFAULT 0,
                width INTEGER, height INTEGER, landmarks BLOB,
                chest BLOB, face BLOB, upper_arm BLOB, lower_arm BLOB, crotch BLOB, thigh BLOB, calf BLOB, hand BLOB, foot BLOB,
                engine TEXT, engine_version TEXT, bbox TEXT, agreement REAL, quality TEXT,
                PRIMARY KEY (filename, person_idx)
            );
        `);
        db.prepare(`
            INSERT INTO records_v2 (filename, person_idx, width, height, landmarks, ${FEATURE_COLUMNS.join(', ')}, engine)
            SELECT filename, 0, ${select('width')}, ${select('height')}, ${select('landmarks')}, ${featureSelect}, ?
            FROM records
        `).run(LEGACY_ENGINE);
        db.exec(`DROP TABLE records; ALTER TABLE records_v2 RENAME TO records;`);

        db.exec(`CREATE TABLE discard_v2 (filename TEXT NOT NULL, engine TEXT NOT NULL, PRIMARY KEY (filename, engine));`);
        if (discardCols.has('filename')) {
            db.prepare(`INSERT OR IGNORE INTO discard_v2 (filename, engine) SELECT filename, ? FROM discard`).run(LEGACY_ENGINE);
            db.exec(`DROP TABLE discard;`);
        }
        db.exec(`ALTER TABLE discard_v2 RENAME TO discard;`);

        db.exec(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);`);
        setMeta(db, 'schema_version', SCHEMA_VERSION);
        setMeta(db, 'feature_version', LEGACY_FEATURE_VERSION);
    })();
}

/**
 * Bring an open database to the current schema.
 * Returns the backup path if a migration with backup happened.
 */
export function ensureSchema(db: Database, dbPath: string): { backup: string | null, fromVersion: number } {
    const version = getSchemaVersion(db);
    if (version === 0) {
        db.exec(CREATE_V2);
        setMeta(db, 'schema_version', SCHEMA_VERSION);
        return {backup: null, fromVersion: 0};
    }
    if (version === 1) {
        const backup = backupDatabase(db, dbPath);
        migrateV1ToV2(db);
        return {backup, fromVersion: 1};
    }
    if (version > SCHEMA_VERSION) {
        throw new Error(`data.db schema v${version} is newer than this app supports (v${SCHEMA_VERSION}). Update the app.`);
    }
    db.exec(CREATE_V2);
    return {backup: null, fromVersion: version};
}

/** Pre-SQLite format (summary.json + *.dat chunks) → v2 rows. */
function migrateDatFiles(folderPath: string, db: Database) {
    const searchDir = path.join(folderPath, '.pose_search');
    const summaryPath = path.join(searchDir, 'summary.json');
    if (!fs.existsSync(summaryPath)) return;

    try {
        console.log(`Migrating old .dat files to SQLite for: ${folderPath}`);
        const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf-8'));
        const discardPath = path.join(searchDir, 'discard.json');
        let discard: string[] = [];
        if (fs.existsSync(discardPath)) discard = JSON.parse(fs.readFileSync(discardPath, 'utf-8'));

        const insertRecord = db.prepare(`INSERT OR IGNORE INTO records (filename, person_idx, width, height, landmarks, chest, face, upper_arm, lower_arm, crotch, thigh, calf, hand, foot, engine) VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        const insertDiscard = db.prepare(`INSERT OR IGNORE INTO discard (filename, engine) VALUES (?, ?)`);

        db.transaction(() => {
            for (const filename of discard) insertDiscard.run(filename, LEGACY_ENGINE);

            const CHUNK_SIZE = 5000;
            const chunks = Math.ceil(summary.length / CHUNK_SIZE);
            for (let chunkIdx = 0; chunkIdx < chunks; chunkIdx++) {
                const landmarksPath = path.join(searchDir, `landmarks_${chunkIdx}.dat`);
                if (!fs.existsSync(landmarksPath)) continue;

                const landmarksBuf = fs.readFileSync(landmarksPath);
                const features: any = {};
                for (const feat of ['chest', 'face', 'upper_arm', 'lower_arm', 'crotch', 'thigh', 'calf', 'hand', 'foot']) {
                    const featPath = path.join(searchDir, `${feat}_${chunkIdx}.dat`);
                    if (fs.existsSync(featPath)) features[feat] = fs.readFileSync(featPath);
                }

                for (let j = 0; j < CHUNK_SIZE; j++) {
                    const i = chunkIdx * CHUNK_SIZE + j;
                    if (i >= summary.length) break;
                    const [filename, width, height] = summary[i];

                    const lmStart = j * 33 * 7 * 4;
                    const lm = landmarksBuf.subarray(lmStart, lmStart + 33 * 7 * 4);

                    const getFeat = (name: string, step: number) => {
                        if (!features[name]) return null;
                        const start = j * step * 4;
                        return features[name].subarray(start, start + step * 4);
                    };

                    insertRecord.run(
                        filename, width, height, lm,
                        getFeat('chest', 4), getFeat('face', 4), getFeat('upper_arm', 6),
                        getFeat('lower_arm', 6), getFeat('crotch', 4), getFeat('thigh', 6), getFeat('calf', 6), null, null,
                        LEGACY_ENGINE,
                    );
                }
            }
            setMeta(db, 'feature_version', LEGACY_FEATURE_VERSION);
        })();

        fs.unlinkSync(summaryPath);
        if (fs.existsSync(discardPath)) fs.unlinkSync(discardPath);
        for (const file of fs.readdirSync(searchDir)) {
            if (file.endsWith('.dat')) fs.unlinkSync(path.join(searchDir, file));
        }
    } catch (e) {
        console.error('Migration failed:', e);
    }
}

const dbCache: { [path: string]: Database } = {};

export function openDatabase(dbPath: string): Database {
    const Sqlite: typeof BetterSqlite3 = requireNative('better-sqlite3');
    return new Sqlite(dbPath);
}

export function getDb(folderPath: string): Database {
    if (dbCache[folderPath]) return dbCache[folderPath];

    const searchDir = path.join(folderPath, '.pose_search');
    if (!fs.existsSync(searchDir)) fs.mkdirSync(searchDir, {recursive: true});

    const dbPath = path.join(searchDir, 'data.db');
    const db = openDatabase(dbPath);
    const {backup, fromVersion} = ensureSchema(db, dbPath);
    if (backup) console.log(`[db] Migrated ${dbPath} from schema v${fromVersion} to v${SCHEMA_VERSION}. Backup: ${backup}`);
    if (fromVersion === 0) migrateDatFiles(folderPath, db);

    dbCache[folderPath] = db;
    return db;
}

function blobToBase64(b: Buffer | null) {
    return b ? b.toString('base64') : null;
}

function base64ToBlob(s: string | null | undefined) {
    return s ? Buffer.from(s, 'base64') : null;
}

export function loadFolder(db: Database) {
    const rows = db.prepare('SELECT * FROM records ORDER BY filename, person_idx').all() as any[];
    const discardRows = db.prepare('SELECT filename, engine FROM discard').all() as any[];
    const records: DbRecordJson[] = rows.map(r => {
        const rec: DbRecordJson = {
            filename: r.filename,
            personIdx: r.person_idx,
            width: r.width,
            height: r.height,
            landmarks: blobToBase64(r.landmarks),
            engine: r.engine,
            engineVersion: r.engine_version,
            bbox: r.bbox ? JSON.parse(r.bbox) : null,
            agreement: r.agreement,
            quality: r.quality,
        };
        for (const col of FEATURE_COLUMNS) rec[FEATURE_JSON_NAMES[col]] = blobToBase64(r[col]);
        return rec;
    });
    const fv = getMeta(db, 'feature_version');
    return {
        records,
        discards: discardRows as { filename: string, engine: string }[],
        // Legacy field: every discarded filename, regardless of engine.
        discard: Array.from(new Set(discardRows.map(d => d.filename))),
        meta: {
            schemaVersion: SCHEMA_VERSION,
            featureVersion: fv == null ? null : parseInt(fv, 10),
        },
    };
}

export function saveToFolder(db: Database, body: SavePayload) {
    const images: SaveImagePayload[] = body.images ? [...body.images] : [];
    if (body.records && body.records.length) {
        // Legacy client: group flat records by filename.
        const byFile = new Map<string, Partial<DbRecordJson>[]>();
        for (const r of body.records) {
            if (!r.filename) continue;
            if (!byFile.has(r.filename)) byFile.set(r.filename, []);
            byFile.get(r.filename)!.push(r);
        }
        for (const [filename, persons] of byFile) images.push({filename, persons});
    }
    const discards = [...(body.discards || [])];
    for (const filename of body.discard || []) discards.push({filename, engine: LEGACY_ENGINE});

    const deleteRows = db.prepare('DELETE FROM records WHERE filename = ?');
    const deleteDiscards = db.prepare('DELETE FROM discard WHERE filename = ?');
    const insertRecord = db.prepare(`
        INSERT INTO records (filename, person_idx, width, height, landmarks, ${FEATURE_COLUMNS.join(', ')},
                             engine, engine_version, bbox, agreement, quality)
        VALUES (?, ?, ?, ?, ?, ${FEATURE_COLUMNS.map(() => '?').join(', ')}, ?, ?, ?, ?, ?)
    `);
    const insertDiscard = db.prepare('INSERT OR IGNORE INTO discard (filename, engine) VALUES (?, ?)');

    db.transaction(() => {
        for (const image of images) {
            if (!image.persons || !image.persons.length) continue;
            deleteRows.run(image.filename);
            deleteDiscards.run(image.filename);
            image.persons.forEach((r, i) => {
                insertRecord.run(
                    image.filename,
                    r.personIdx ?? i,
                    r.width ?? null,
                    r.height ?? null,
                    base64ToBlob(r.landmarks),
                    ...FEATURE_COLUMNS.map(col => base64ToBlob(r[FEATURE_JSON_NAMES[col]])),
                    r.engine ?? LEGACY_ENGINE,
                    r.engineVersion ?? null,
                    r.bbox ? JSON.stringify(r.bbox) : null,
                    r.agreement ?? null,
                    r.quality ?? null,
                );
            });
        }
        for (const d of discards) {
            if (d && d.filename) insertDiscard.run(d.filename, d.engine || LEGACY_ENGINE);
        }
        if (typeof body.featureVersion === 'number') setMeta(db, 'feature_version', body.featureVersion);
    })();
}

export function clearDiscard(db: Database) {
    db.prepare('DELETE FROM discard').run();
}
