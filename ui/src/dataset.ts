import {reactive} from 'vue';
import {FEATURE_VERSION} from './search/constants';
import {featureBuffers} from './search/feature/feature-buffers';
import PhotoPoseLandmarks, {NUM_OF_LANDMARKS} from './utils/PhotoPoseLandmarks';
import {request} from './utils/request';

export const DATASET_CHUNK_SIZE = 5000;

// ─── Gender category types ────────────────────────────────────────────────────

export type GenderCategory = 'Female' | 'Male';
export type GenderFilter = 'Female' | 'Male' | 'Both';

export type AttireCategory = 'Nude/Undies' | 'Clothed';
export type AttireFilter = 'Nude/Undies' | 'Clothed' | 'Both';

// ─── DatasetFolder (unchanged internal structure) ────────────────────────────

export type DiscardEntry = { filename: string, engine: string };

export class DatasetFolder {
    path: string = '';
    /** One entry per detected person (several per photo with the multi-person engine). */
    records: PhotoPoseLandmarks[] = [];
    features: {[name: string]: Float32Array }[] =[];
    recordsLoaded: boolean = false;
    landmarksLoaded: boolean = false;
    /** Every discarded filename, whatever engine discarded it (for counts). */
    discard?: string[];
    /** Discards keyed by engine: an image is only skipped by the engine that discarded it. */
    discards: DiscardEntry[] = [];
    /** Discards not yet written to data.db. */
    pendingDiscards: DiscardEntry[] = [];
    /** meta.feature_version of the stored feature buffers (null: unknown / empty folder). */
    featureVersion: number | null = null;
    disabled?: boolean;
}

/** Photos with at least one pose, people found and photos scanned (with or without a pose). */
export function folderStats(folder: DatasetFolder) {
    const photos = new Set(folder.records.map(r => r.filename));
    const scanned = new Set(photos);
    for (const f of folder.discard || []) scanned.add(f);
    return {photos: photos.size, people: folder.records.length, scanned: scanned.size};
}

function packLandmarks(record: PhotoPoseLandmarks) {
    const landmarks = new Float32Array(NUM_OF_LANDMARKS * 7);
    for (let j = 0; j < NUM_OF_LANDMARKS; ++j) {
        const offset = j * 7;
        landmarks[offset] = record.normalized[j][0];
        landmarks[offset + 1] = record.normalized[j][1];
        landmarks[offset + 2] = record.normalized[j][2];
        landmarks[offset + 3] = record.world[j][0];
        landmarks[offset + 4] = record.world[j][1];
        landmarks[offset + 5] = record.world[j][2];
        landmarks[offset + 6] = record.visibility[j];
    }
    return landmarks;
}

function recordPayload(record: PhotoPoseLandmarks) {
    const features: any = {};
    for (let name in featureBuffers) {
        const featureBuffer = featureBuffers[name as keyof typeof featureBuffers];
        features[name] = arrayBufferToBase64(featureBuffer.create([record]).buffer);
    }
    return {
        filename: record.filename,
        personIdx: record.personIdx,
        width: record.width,
        height: record.height,
        landmarks: arrayBufferToBase64(packLandmarks(record).buffer),
        engine: record.engine || null,
        engineVersion: record.engineVersion,
        bbox: record.bbox,
        agreement: record.agreement,
        quality: record.quality,
        ...features
    };
}

/** Groups records into whole images (saving an image replaces all of its rows). */
function imagesPayload(records: PhotoPoseLandmarks[]) {
    const byFile = new Map<string, PhotoPoseLandmarks[]>();
    for (const r of records) {
        if (!byFile.has(r.filename)) byFile.set(r.filename, []);
        byFile.get(r.filename)!.push(r);
    }
    return Array.from(byFile.entries()).map(([filename, persons]) => ({
        filename,
        persons: persons.sort((a, b) => a.personIdx - b.personIdx).map(recordPayload),
    }));
}

// ─── Dataset JSON shape ──────────────────────────────────────────────────────

type DatasetJson =
    | {
    folders: { Female?: string[]; Male?: string[] },
    attireFolders?: { 'Nude/Undies'?: string[]; Clothed?: string[] },
    disabledFolders?: string[]
}
    | { folders: string[] };

function arrayBufferToBase64(buffer: ArrayBufferLike): string {
    let binary = '';
    const bytes = new Uint8Array(buffer);
    const len = bytes.byteLength;
    for (let i = 0; i < len; i++) {
        binary += String.fromCharCode(bytes[i]);
    }
    return btoa(binary);
}

function base64ToArrayBuffer(base64: string): ArrayBuffer {
    const binary_string = atob(base64);
    const len = binary_string.length;
    const bytes = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
        bytes[i] = binary_string.charCodeAt(i);
    }
    return bytes.buffer;
}

// ─── Reactive dataset store ──────────────────────────────────────────────────

const dataset = reactive({
    /** All registered folders, regardless of gender. */
    folders: [] as DatasetFolder[],

    genderFolders: {
        Female: [] as string[],
        Male: [] as string[],
    } as Record<GenderCategory, string[]>,

    attireFolders: {
        'Nude/Undies':[] as string[],
        'Clothed': [] as string[],
    } as Record<AttireCategory, string[]>,

    promise: null as Promise<any> | null,

    // ── Persistence ──────────────────────────────────────────────────────────

    /** Serialise current state to dataset.json via the server. */
    async save() {
        const disabledFolders = this.folders
            .filter(f => f.disabled)
            .map(f => f.path);
        await request('/ds/dataset', {
            method: 'post',
            body: JSON.stringify({
                folders: {
                    Female: this.genderFolders.Female,
                    Male: this.genderFolders.Male,
                },
                attireFolders: {
                    'Nude/Undies': this.attireFolders['Nude/Undies'],
                    'Clothed': this.attireFolders.Clothed,
                },
                disabledFolders: disabledFolders
            }),
            headers: {'Content-Type': 'application/json'}
        });
    },

    /** Load dataset.json from the server and rebuild internal state. */
    async load() {
        if (this.promise) {
            return this.promise;
        }
        const res = await (this.promise = request('/ds/dataset'));
        const json: DatasetJson = await res.json();

        if (!json?.folders) {
            return;
        }

        if (Array.isArray(json.folders)) {
            this.genderFolders.Female = json.folders as string[];
            this.genderFolders.Male =[];
            this.attireFolders['Nude/Undies'] = json.folders as string[];
            this.attireFolders.Clothed =[];
        } else {
            this.genderFolders.Female = (json.folders as any).Female ??[];
            this.genderFolders.Male = (json.folders as any).Male ??[];
            this.attireFolders['Nude/Undies'] = (json as any).attireFolders?.['Nude/Undies'] ??[];
            this.attireFolders.Clothed = (json as any).attireFolders?.Clothed ??[];

            // For backward compatibility, if attireFolders is missing, populate it with all paths as Nude/Undies
            if (!(json as any).attireFolders) {
                this.attireFolders['Nude/Undies'] =[
                    ...this.genderFolders.Female,
                    ...this.genderFolders.Male
                ];
            }
        }

        this._rebuildFolders();

        if ('disabledFolders' in json && Array.isArray(json.disabledFolders)) {
            const disabledSet = new Set(json.disabledFolders);
            this.folders.forEach(folder => {
                if (disabledSet.has(folder.path)) {
                    folder.disabled = true;
                }
            });
        }
    },

    _rebuildFolders() {
        const allPaths = new Set([
            ...this.genderFolders.Female,
            ...this.genderFolders.Male,
            ...this.attireFolders['Nude/Undies'],
            ...this.attireFolders.Clothed,
        ]);

        const existing = new Map(this.folders.map(f =>[f.path, f]));

        this.folders = Array.from(allPaths).map(path => {
            if (!path.endsWith('/')) path += '/';
            const found = existing.get(path);
            if (found) return found;
            const folder = new DatasetFolder();
            folder.path = path;
            return folder;
        });
    },

    // ── Gender & Attire helpers ────────────────────────────────────────────────────────

    getGenderForPath(path: string): GenderCategory | null {
        if (!path.endsWith('/')) path += '/';
        if (this.genderFolders.Female.includes(path)) return 'Female';
        if (this.genderFolders.Male.includes(path)) return 'Male';
        return null;
    },

    getAttireForPath(path: string): AttireCategory | null {
        if (!path.endsWith('/')) path += '/';
        if (this.attireFolders['Nude/Undies'].includes(path)) return 'Nude/Undies';
        if (this.attireFolders.Clothed.includes(path)) return 'Clothed';
        return null;
    },

    getPathsForFilter(genderFilter: GenderFilter, attireFilter: AttireFilter): string[] {
        let genderPaths = genderFilter === 'Both'
            ?[...this.genderFolders.Female, ...this.genderFolders.Male]
            :[...this.genderFolders[genderFilter]];

        let attirePaths = attireFilter === 'Both'
            ? [...this.attireFolders['Nude/Undies'], ...this.attireFolders.Clothed]
            : [...this.attireFolders[attireFilter]];

        const attireSet = new Set(attirePaths);
        const combinedPaths = genderPaths.filter(p => attireSet.has(p));

        const disabledSet = new Set(this.folders.filter(f => f.disabled).map(f => f.path));
        return combinedPaths.filter(p => !disabledSet.has(p));
    },

    assignGender(path: string, gender: GenderCategory) {
        if (!path.endsWith('/')) path += '/';
        const other: GenderCategory = gender === 'Female' ? 'Male' : 'Female';
        this.genderFolders[other] = this.genderFolders[other].filter(p => p !== path);
        if (!this.genderFolders[gender].includes(path)) {
            this.genderFolders[gender].push(path);
        }
        this._rebuildFolders();
    },

    assignAttire(path: string, attire: AttireCategory) {
        if (!path.endsWith('/')) path += '/';
        const other: AttireCategory = attire === 'Nude/Undies' ? 'Clothed' : 'Nude/Undies';
        this.attireFolders[other] = this.attireFolders[other].filter(p => p !== path);
        if (!this.attireFolders[attire].includes(path)) {
            this.attireFolders[attire].push(path);
        }
        this._rebuildFolders();
    },

    // ── Folder accessors (unchanged API) ─────────────────────────────────────

    getFolder(path: string) {
        if (!path.endsWith('/')) {
            path += '/';
        }
        let folder = this.folders.find(folder => folder.path === path);
        if (!folder) {
            folder = new DatasetFolder();
            folder.path = path;
            this.folders.push(folder);
        }
        return folder;
    },

    // ── Record I/O (unchanged) ────────────────────────────────────────────────

    async saveFolderRecords(path: string) {
        const folder = this.getFolder(path);
        if (!folder.landmarksLoaded) {
            await this.loadFolderLandmarks(path);
        }

        const unsavedFiles = new Set(folder.records.filter(r => !r.saved).map(r => r.filename));
        if (unsavedFiles.size === 0 && folder.pendingDiscards.length === 0) {
            return;
        }
        // Every person of an image is sent together: the server replaces all rows of that image.
        const toSave = folder.records.filter(r => unsavedFiles.has(r.filename));
        const discardToSend = folder.pendingDiscards.splice(0);
        const allCurrent = folder.featureVersion === FEATURE_VERSION || folder.records.every(r =>
            !r.saved || unsavedFiles.has(r.filename) || r.normalized.length !== NUM_OF_LANDMARKS);

        const CHUNK_IMAGES = 500;
        const DISCARD_CHUNK_SIZE = 10000;
        const images = imagesPayload(toSave);

        try {
            let imageIndex = 0;
            let discardIndex = 0;
            while (imageIndex < images.length || discardIndex < discardToSend.length) {
                const imageChunk = images.slice(imageIndex, imageIndex + CHUNK_IMAGES);
                const discardChunk = discardToSend.slice(discardIndex, discardIndex + DISCARD_CHUNK_SIZE);
                imageIndex += CHUNK_IMAGES;
                discardIndex += DISCARD_CHUNK_SIZE;
                const last = imageIndex >= images.length && discardIndex >= discardToSend.length;

                const res = await request('/ds/records_db?path=' + encodeURIComponent(folder.path), {
                    method: 'post',
                    body: JSON.stringify({
                        images: imageChunk,
                        discards: discardChunk,
                        // Only claim the new feature version once every record has been rewritten.
                        featureVersion: last && allCurrent ? FEATURE_VERSION : undefined,
                    }),
                    headers: { 'Content-Type': 'application/json' }
                });
                if (!res.ok) {
                    const detail = await res.text().catch(() => '');
                    throw new Error(`Server returned ${res.status} ${res.statusText}` + (detail ? `: ${detail}` : ''));
                }
            }
            toSave.forEach(r => r.saved = true);
            if (allCurrent) folder.featureVersion = FEATURE_VERSION;
        } catch (e) {
            folder.pendingDiscards.push(...discardToSend);
            throw e;
        }
    },

    /**
     * Writes scan results directly (used by the scanner). Each listed image has all of its rows
     * replaced; discards are recorded for the given engine.
     */
    async saveImageResults(path: string, images: { filename: string, persons: PhotoPoseLandmarks[] }[], discards: DiscardEntry[]) {
        const folder = this.getFolder(path);
        if (!folder.landmarksLoaded) {
            await this.loadFolderLandmarks(path);
        }
        const res = await request('/ds/records_db?path=' + encodeURIComponent(folder.path), {
            method: 'post',
            body: JSON.stringify({
                images: images.filter(i => i.persons.length).map(i => ({
                    filename: i.filename,
                    persons: i.persons.map(recordPayload),
                })),
                discards,
                featureVersion: folder.featureVersion === FEATURE_VERSION || !folder.records.length ? FEATURE_VERSION : undefined,
            }),
            headers: {'Content-Type': 'application/json'}
        });
        if (!res.ok) {
            const detail = await res.text().catch(() => '');
            throw new Error(`Server returned ${res.status} ${res.statusText}` + (detail ? `: ${detail}` : ''));
        }
        if (!folder.records.length) folder.featureVersion = FEATURE_VERSION;
        for (const d of discards) {
            folder.discards.push(d);
            if (!folder.discard) folder.discard = [];
            if (!folder.discard.includes(d.filename)) folder.discard.push(d.filename);
        }
    },

    /** Drops the in-memory copy and loads the folder again from data.db. */
    async reloadFolder(path: string) {
        const folder = this.getFolder(path);
        folder.recordsLoaded = false;
        folder.landmarksLoaded = false;
        await this.loadFolderRecords(path);
    },

    async loadFolderRecords(path: string) {
        const folder = this.getFolder(path);
        if (folder.recordsLoaded) {
            return;
        }

        const res = await request(`/ds/records_db?path=${encodeURIComponent(path)}`);
        if (!res.ok) {
            const detail = await res.text().catch(() => '');
            throw new Error(`Failed to load records: Server returned ${res.status} ${res.statusText}` + (detail ? `: ${detail}` : ''));
        }

        const json = await res.json();
        folder.records = [];
        folder.features =[];
        const storedFeatureVersion: number | null = json.meta?.featureVersion ?? null;
        // Old folders (feature version 1, or none recorded) are recomputed from their landmarks.
        const recomputeAll = json.records.length > 0 && storedFeatureVersion !== FEATURE_VERSION;
        folder.featureVersion = json.records.length ? storedFeatureVersion : FEATURE_VERSION;

        const featuresMap: { [name: string]: Float32Array[] } = {};
        for (let name in featureBuffers) {
            featuresMap[name] =[];
        }

        let needsSave = false;
        for (let i = 0; i < json.records.length; i++) {
            const r = json.records[i];
            const record = new PhotoPoseLandmarks();
            record.filename = r.filename;
            record.personIdx = r.personIdx ?? 0;
            record.width = r.width;
            record.height = r.height;
            record.engine = r.engine || 'mediapipe-legacy-cpu';
            record.engineVersion = r.engineVersion ?? null;
            record.bbox = r.bbox ?? null;
            record.agreement = r.agreement ?? null;
            record.quality = r.quality ?? null;
            record.saved = true;

            if (r.landmarks) {
                const lmBuf = new Float32Array(base64ToArrayBuffer(r.landmarks));
                for (let j = 0; j < NUM_OF_LANDMARKS; ++j) {
                    const offset = j * 7;
                    record.normalized.push([lmBuf[offset], lmBuf[offset + 1], lmBuf[offset + 2]]);
                    record.world.push([lmBuf[offset + 3], lmBuf[offset + 4], lmBuf[offset + 5]]);
                    record.visibility.push(lmBuf[offset + 6]);
                }
            }
            const hasLandmarks = record.normalized.length === NUM_OF_LANDMARKS;

            let missingFeature = recomputeAll && hasLandmarks;
            for (let name in featureBuffers) {
                if (!r[name]) {
                    missingFeature = true;
                    break;
                }
            }

            if (missingFeature && hasLandmarks) {
                record.saved = false;
                needsSave = true;
                for (let name in featureBuffers) {
                    if (recomputeAll || !r[name]) {
                        const featureBuffer = featureBuffers[name as keyof typeof featureBuffers];
                        const featBuf = featureBuffer.create([record]);
                        r[name] = arrayBufferToBase64(featBuf.buffer);
                    }
                }
            }

            folder.records.push(record);

            const chunkIdx = Math.floor(i / DATASET_CHUNK_SIZE);
            if (!folder.features[chunkIdx]) {
                folder.features[chunkIdx] = {};
            }

            for (let name in featureBuffers) {
                let featBuf: Float32Array;
                if (r[name]) {
                    featBuf = new Float32Array(base64ToArrayBuffer(r[name]));
                } else {
                    const featureBuffer = featureBuffers[name as keyof typeof featureBuffers];
                    if (hasLandmarks) {
                        featBuf = featureBuffer.create([record]);
                    } else {
                        const dummy = new PhotoPoseLandmarks();
                        dummy.normalized = new Array(NUM_OF_LANDMARKS).fill([0,0,0]);
                        dummy.world = new Array(NUM_OF_LANDMARKS).fill([0,0,0]);
                        dummy.visibility = new Array(NUM_OF_LANDMARKS).fill(0);
                        featBuf = featureBuffer.create([dummy]);
                    }
                    record.saved = false;
                }
                if (!featuresMap[name][chunkIdx]) {
                    const remaining = Math.min(DATASET_CHUNK_SIZE, json.records.length - chunkIdx * DATASET_CHUNK_SIZE);
                    featuresMap[name][chunkIdx] = new Float32Array(remaining * featBuf.length);
                    folder.features[chunkIdx][name] = featuresMap[name][chunkIdx];
                }
                const localIdx = i % DATASET_CHUNK_SIZE;
                featuresMap[name][chunkIdx].set(featBuf, localIdx * featBuf.length);
            }
        }

        folder.discards = json.discards || (json.discard || []).map((filename: string) => ({filename, engine: 'mediapipe-legacy-cpu'}));
        folder.discard = json.discard || Array.from(new Set(folder.discards.map(d => d.filename)));
        folder.pendingDiscards = [];
        folder.recordsLoaded = true;
        folder.landmarksLoaded = true;

        if (needsSave) {
            this.saveFolderRecords(path).catch(e => console.error('Failed to save recomputed features:', e));
        }
    },

    async loadFolderLandmarks(path: string) {
        await this.loadFolderRecords(path);
    }
});

export function useDataset() {
    return dataset;
}
