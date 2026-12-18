import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {
    ensureSchema,
    getMeta,
    getSchemaVersion,
    LEGACY_ENGINE,
    loadFolder,
    openDatabase,
    saveToFolder,
    SCHEMA_VERSION,
} from '../db';

function tmpDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'pose-db-'));
}

function v1Database(dbPath: string) {
    const db = openDatabase(dbPath);
    db.exec(`
        CREATE TABLE records (
            filename TEXT PRIMARY KEY, width INTEGER, height INTEGER, landmarks BLOB,
            chest BLOB, face BLOB, upper_arm BLOB, lower_arm BLOB, crotch BLOB, thigh BLOB, calf BLOB, hand BLOB, foot BLOB
        );
        CREATE TABLE discard (filename TEXT PRIMARY KEY);
    `);
    const lm = Buffer.from(new Float32Array(33 * 7).map((_, i) => i * 0.5).buffer);
    const chest = Buffer.from(new Float32Array([0.1, 0.2, 0.3, 0.9]).buffer);
    const ins = db.prepare('INSERT INTO records VALUES (?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)');
    ins.run('a.jpg', 640, 480, lm, chest);
    ins.run('sub/b.png', 1000, 2000, lm, null);
    db.prepare('INSERT INTO discard VALUES (?)').run('nobody.jpg');
    return {db, lm, chest};
}

test('v1 → v2 migration keeps every row, writes a backup and tags the legacy engine', () => {
    const dir = tmpDir();
    const dbPath = path.join(dir, 'data.db');
    const {db, lm, chest} = v1Database(dbPath);
    assert.equal(getSchemaVersion(db), 1);

    const {backup, fromVersion} = ensureSchema(db, dbPath);
    assert.equal(fromVersion, 1);
    assert.ok(backup && fs.existsSync(backup), 'backup file exists');
    assert.match(path.basename(backup!), /^data\.db\.bak-\d{8}-\d{6}-\d{3}/);
    assert.equal(getSchemaVersion(db), SCHEMA_VERSION);
    assert.equal(getMeta(db, 'feature_version'), '1');

    const out = loadFolder(db);
    assert.equal(out.records.length, 2);
    const a = out.records.find(r => r.filename === 'a.jpg')!;
    assert.equal(a.personIdx, 0);
    assert.equal(a.engine, LEGACY_ENGINE);
    assert.equal(a.width, 640);
    assert.deepEqual(Buffer.from(a.landmarks!, 'base64'), lm);
    assert.deepEqual(Buffer.from(a.chest, 'base64'), chest);
    assert.equal(a.face, null);
    assert.deepEqual(out.discards, [{filename: 'nobody.jpg', engine: LEGACY_ENGINE}]);
    assert.deepEqual(out.discard, ['nobody.jpg']);
    assert.equal(out.meta.featureVersion, 1);

    // The backup is still a readable v1 database with the original rows.
    const old = openDatabase(backup!);
    assert.equal(getSchemaVersion(old), 1);
    assert.equal((old.prepare('SELECT COUNT(*) c FROM records').get() as any).c, 2);
    old.close();

    // Running again is a no-op (no second backup).
    const again = ensureSchema(db, dbPath);
    assert.equal(again.backup, null);
    db.close();
    assert.equal(fs.readdirSync(dir).filter(f => f.includes('.bak-')).length, 1);
});

test('fresh database gets the v2 schema directly', () => {
    const dir = tmpDir();
    const dbPath = path.join(dir, 'data.db');
    const db = openDatabase(dbPath);
    const res = ensureSchema(db, dbPath);
    assert.equal(res.fromVersion, 0);
    assert.equal(res.backup, null);
    assert.equal(getSchemaVersion(db), SCHEMA_VERSION);
    assert.equal(loadFolder(db).meta.featureVersion, null);
    db.close();
});

test('saving an image replaces all of its rows and clears its discards', () => {
    const dir = tmpDir();
    const dbPath = path.join(dir, 'data.db');
    const {db} = v1Database(dbPath);
    ensureSchema(db, dbPath);

    const lm = Buffer.from(new Float32Array(33 * 7).fill(1).buffer).toString('base64');
    saveToFolder(db, {
        images: [{
            filename: 'a.jpg',
            persons: [
                {personIdx: 0, width: 640, height: 480, landmarks: lm, engine: 'blazepose-tasks', engineVersion: 'x', bbox: [1, 2, 3, 4], agreement: 0.8, quality: 'ok'},
                {personIdx: 1, width: 640, height: 480, landmarks: lm, engine: 'blazepose-tasks', engineVersion: 'x', bbox: [5, 6, 7, 8], agreement: 0.2, quality: 'low'},
            ],
        }, {
            filename: 'nobody.jpg',
            persons: [{personIdx: 0, width: 10, height: 10, landmarks: lm, engine: 'blazepose-tasks'}],
        }],
        discards: [{filename: 'c.jpg', engine: 'blazepose-tasks'}],
        featureVersion: 2,
    });
    let out = loadFolder(db);
    const a = out.records.filter(r => r.filename === 'a.jpg');
    assert.equal(a.length, 2);
    assert.deepEqual(a.map(r => r.personIdx), [0, 1]);
    assert.deepEqual(a[1].bbox, [5, 6, 7, 8]);
    assert.equal(a[1].quality, 'low');
    assert.equal(a[0].engine, 'blazepose-tasks');
    assert.ok(out.records.find(r => r.filename === 'nobody.jpg'), 'previously discarded image now has a record');
    assert.deepEqual(out.discards, [{filename: 'c.jpg', engine: 'blazepose-tasks'}]);
    assert.equal(out.meta.featureVersion, 2);

    // Re-saving with one person removes the second row.
    saveToFolder(db, {images: [{filename: 'a.jpg', persons: [{personIdx: 0, width: 640, height: 480, landmarks: lm, engine: 'blazepose-tasks'}]}]});
    out = loadFolder(db);
    assert.equal(out.records.filter(r => r.filename === 'a.jpg').length, 1);

    // Same filename discarded by two engines → two rows.
    saveToFolder(db, {discards: [{filename: 'c.jpg', engine: LEGACY_ENGINE}]});
    assert.equal(loadFolder(db).discards.length, 2);
    db.close();
});

test('legacy client payload (records + discard) still saves', () => {
    const dir = tmpDir();
    const dbPath = path.join(dir, 'data.db');
    const db = openDatabase(dbPath);
    ensureSchema(db, dbPath);
    saveToFolder(db, {records: [{filename: 'x.jpg', width: 1, height: 1, landmarks: null}], discard: ['y.jpg']});
    const out = loadFolder(db);
    assert.equal(out.records[0].engine, LEGACY_ENGINE);
    assert.deepEqual(out.discards, [{filename: 'y.jpg', engine: LEGACY_ENGINE}]);
    db.close();
});
