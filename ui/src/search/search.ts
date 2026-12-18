import SkeletonModel from '../components/SkeletonModelCanvas/model/SkeletonModel';
import {DATASET_CHUNK_SIZE, useDataset} from '../dataset';
import PhotoPoseLandmarks from '../utils/PhotoPoseLandmarks';
import {BASE_PATH} from '../utils/request';
import PoseMatcher, {FeatureBuffers, MatchResult} from './matcher/PoseMatcher';
import {GatedFeatureView} from './reliability';
import {useSearchSettings} from './settings';

export type SearchResult = {
    url: string;
    width: number;
    height: number;
    score: number;
    flipped: boolean;
    center: [number, number, number];
    related: [number, number, number][];
    personIdx: number;
    quality: 'ok' | 'low' | null;
};

const dataset = useDataset();

export type SearchOptions = {
    strictness?: number;
    hideLowQuality?: boolean;
};

export async function search(
    model: SkeletonModel,
    path: string,
    matcher: PoseMatcher,
    options: SearchOptions = {},
) {
    const settings = useSearchSettings();
    const strictness = options.strictness ?? settings.strictness;
    const hideLowQuality = options.hideLowQuality ?? settings.hideLowQuality;

    matcher.prepare(model);
    const matchResult: MatchResult = {score: 0, flipped: false, accepted: false, center: [0, 0, 0], related: []};
    const gated = new GatedFeatureView(strictness);
    // One result per photo: its best-scoring person.
    const best = new Map<string, SearchResult>();
    await dataset.loadFolderLandmarks(path);
    const folder = dataset.getFolder(path);
    if (!folder.path.endsWith('/')) {
        folder.path += '/';
    }
    const len = folder.records.length;
    for (let chunkIdx = 0, chunks = Math.ceil(len / DATASET_CHUNK_SIZE); chunkIdx < chunks; ++chunkIdx) {
        const chunk: PhotoPoseLandmarks[] = [];
        for (let j = 0; j < DATASET_CHUNK_SIZE; ++j) {
            const i = chunkIdx * DATASET_CHUNK_SIZE + j;
            const record = folder.records[i];
            if (!record) {
                break;
            }
            chunk.push(record);
        }
        const buffers = folder.features[chunkIdx] as FeatureBuffers;
        if (!buffers) continue;
        for (let i = 0, len = chunk.length; i < len; ++i) {
            const photo = chunk[i];
            if (hideLowQuality && photo.quality === 'low') continue;
            matchResult.score = 0;
            matchResult.accepted = false;
            matchResult.flipped = false;
            matcher.match(matchResult, photo, gated.load(buffers, i, photo), 0);
            if (matchResult.accepted) {
                const prev = best.get(photo.filename);
                if (prev && prev.score >= matchResult.score) continue;
                best.set(photo.filename, {
                    url: BASE_PATH + '/fs/file?path=' + folder.path + photo.filename,
                    width: photo.width,
                    height: photo.height,
                    score: matchResult.score,
                    flipped: matchResult.flipped,
                    center: matchResult.center,
                    related: matchResult.related,
                    personIdx: photo.personIdx,
                    quality: photo.quality,
                });
            }
        }
    }
    return Array.from(best.values());
}
