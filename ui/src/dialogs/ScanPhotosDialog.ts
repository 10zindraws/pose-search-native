import {computed, defineComponent, onBeforeUnmount, PropType, ref, watch} from 'vue';
import NormalizedLandmarksCanvas from '../components/NormalizedLandmarksCanvas/NormalizedLandmarksCanvas.vue';
import PopupDialog from '../components/popup/PopupDialog/PopupDialog.vue';
import {DiscardEntry, useDataset} from '../dataset';
import {createEngine, EngineStatus, fileUrl, ScanEngine, ScannedImage} from '../scan/engines';
import {useScanSettings} from '../scan/settings';
import {StageSummary, StageTimer} from '../scan/timing';
import PhotoPoseLandmarks from '../utils/PhotoPoseLandmarks';
import {request} from '../utils/request';
import {showAlertDialog} from './dialogs';

/*
 * Scanning runs through a ScanEngine (see scan/engines.ts):
 *  - workers are recycled every N images (MediaPipe WASM leaks memory; the old ~3200-image hang),
 *  - every worker task, image load and bitmap creation has a timeout so the queue always progresses,
 *  - per-stage timing and images/sec are shown live.
 *
 * Skip logic: an image is skipped if it already has records, or if the *current* engine discarded
 * it. Images discarded by another engine are scanned again. With `rescan`, images whose records
 * all come from another engine are scanned again too (their rows are replaced when a pose is found).
 */

type Landmark = { point: [number, number, number], visibility: number };

function isImage(fileName: string) {
    fileName = fileName.toLowerCase();
    const ext = fileName.substring(fileName.lastIndexOf('.') + 1);
    return ['jpg', 'jpeg', 'jfif', 'pjpeg', 'pjp', 'png', 'apng', 'gif', 'avif', 'webp', 'bmp'].includes(ext);
}

function toRecords(filename: string, image: ScannedImage, engine: ScanEngine): PhotoPoseLandmarks[] {
    const version = engine.version();
    return image.persons.map((person, idx) => {
        const r = new PhotoPoseLandmarks();
        r.filename = filename;
        r.personIdx = idx;
        r.width = image.width;
        r.height = image.height;
        r.normalized = person.candidate.normalized.map(p => [p[0], p[1], p[2]]);
        r.world = person.candidate.world.map(p => [p[0], p[1], p[2]]);
        r.visibility = [...person.candidate.visibility];
        r.engine = engine.id;
        r.engineVersion = version;
        r.bbox = person.bbox;
        r.agreement = person.agreement;
        r.quality = person.quality;
        return r;
    });
}

export default defineComponent({
    components: {PopupDialog, NormalizedLandmarksCanvas},
    props: {
        paths: Array as PropType<string[]>,
        visible: Boolean,
        /** Also rescan images whose records come from another engine. */
        rescan: Boolean,
    },
    emits: ['update:visible'],
    setup(props, ctx) {
        const dataset = useDataset();
        const settings = useScanSettings();
        const total = ref(0);
        const progress = ref(0);
        const percent = computed(function () {
            return total.value ? Math.round(progress.value / total.value * 100) : 0;
        });
        const progressText = computed(function () {
            return `${progress.value} / ${total.value}`;
        });
        const currFile = ref('');
        const prevImgUrl = ref('');
        const landmarks = ref<Landmark[]>([]);
        const currImgUrl = ref('');
        const remainingSecs = ref(0);
        const remaining = computed(function () {
            function padZero(val: number) {
                return val < 10 ? '0' + val : val + '';
            }

            let dt = Math.round(remainingSecs.value);
            const secs = dt % 60;
            dt = Math.floor(dt / 60);
            const mins = dt % 60;
            dt = Math.floor(dt / 60);
            const hours = dt;
            return `${padZero(hours)}:${padZero(mins)}:${padZero(secs)}`;
        });
        const stop = ref(false);
        const status = ref<EngineStatus | null>(null);
        const stages = ref<StageSummary[]>([]);
        const imagesPerSec = ref(0);
        const errors = ref(0);
        const peopleFound = ref(0);
        const lowQuality = ref(0);
        const SAVE_EVERY_N = 10;

        let engine: ScanEngine | null = null;

        watch(() => props.visible, function (visible) {
            if (!visible || !props.paths?.length) {
                return;
            }
            start();
        });

        let tid: number = 0;

        function startCountdown() {
            if (!tid) {
                tid = window.setInterval(function () {
                    remainingSecs.value = Math.max(0, remainingSecs.value - 1);
                }, 1000);
            }
        }

        function stopCountdown() {
            if (tid) {
                clearInterval(tid);
                tid = 0;
            }
        }

        async function disposeEngine() {
            if (engine) {
                const e = engine;
                engine = null;
                await e.dispose().catch(err => console.error(err));
            }
        }

        onBeforeUnmount(function () {
            stopCountdown();
            disposeEngine();
        });

        async function start() {
            const timer = new StageTimer();
            try {
                total.value = 0;
                progress.value = 0;
                remainingSecs.value = 0;
                stop.value = false;
                currFile.value = '';
                currImgUrl.value = '';
                prevImgUrl.value = '';
                landmarks.value = [];
                status.value = null;
                stages.value = [];
                imagesPerSec.value = 0;
                errors.value = 0;
                peopleFound.value = 0;
                lowQuality.value = 0;

                const engineId = settings.engine;
                const jobs: { folder: string, images: string[] }[] = [];
                for (let path of props.paths!) {
                    const res = await request('/fs/files?path=' + encodeURIComponent(path));
                    const json: string[] = await res.json();
                    await dataset.loadFolderRecords(path);
                    const folder = dataset.getFolder(path);
                    const enginesByFile = new Map<string, Set<string>>();
                    for (const r of folder.records) {
                        if (!enginesByFile.has(r.filename)) enginesByFile.set(r.filename, new Set());
                        enginesByFile.get(r.filename)!.add(r.engine);
                    }
                    const discardedByThisEngine = new Set(folder.discards.filter(d => d.engine === engineId).map(d => d.filename));
                    const images = json.filter(file => {
                        if (!isImage(file) || discardedByThisEngine.has(file)) return false;
                        const engines = enginesByFile.get(file);
                        if (!engines) return true;
                        return props.rescan && !engines.has(engineId);
                    });
                    total.value += images.length;
                    jobs.push({folder: path, images});
                }
                if (!total.value) {
                    showAlertDialog(props.rescan ? 'Every photo was already scanned with the current engine.' : 'No new photo found.');
                    ctx.emit('update:visible', false);
                    return;
                }

                engine = createEngine(settings);
                status.value = engine.status();
                status.value = await engine.init();
                timer.reset();
                startCountdown();

                for (let job of jobs) {
                    if (stop.value || !engine) break;
                    const eng: ScanEngine = engine;
                    const folderPath = job.folder + (job.folder.endsWith('/') ? '' : '/');
                    let pendingImages: { filename: string, persons: PhotoPoseLandmarks[] }[] = [];
                    let pendingDiscards: DiscardEntry[] = [];
                    let saving: Promise<void> = Promise.resolve();

                    const flush = () => {
                        const images = pendingImages;
                        const discards = pendingDiscards;
                        pendingImages = [];
                        pendingDiscards = [];
                        if (!images.length && !discards.length) return saving;
                        saving = saving.then(() => timer.time('save', () => dataset.saveImageResults(job.folder, images, discards)))
                            .catch(e => {
                                console.error('Failed to save records:', e);
                                errors.value++;
                            });
                        return saving;
                    };

                    const processOne = async (img: string) => {
                        if (stop.value) return;
                        const path = folderPath + img;
                        let result: ScannedImage | null = null;
                        try {
                            result = await eng.process(path, timer);
                        } catch (e) {
                            console.error('Detection failed for', path, e);
                            errors.value++;
                        }
                        if (result) {
                            if (result.persons.length) {
                                pendingImages.push({filename: img, persons: toRecords(img, result, eng)});
                                peopleFound.value += result.persons.length;
                                lowQuality.value += result.persons.filter(p => p.quality === 'low').length;
                            } else {
                                pendingDiscards.push({filename: img, engine: eng.id});
                            }
                            const first = result.persons[0];
                            landmarks.value = first
                                ? first.candidate.normalized.map((point, i) => ({point, visibility: first.candidate.visibility[i]}))
                                : [];
                            prevImgUrl.value = fileUrl(path);
                        }
                        currFile.value = path;
                        currImgUrl.value = fileUrl(path);

                        timer.imageDone();
                        progress.value += 1;
                        imagesPerSec.value = timer.imagesPerSec;
                        stages.value = timer.summary();
                        status.value = eng.status();
                        if (imagesPerSec.value > 0) {
                            remainingSecs.value = Math.round((total.value - progress.value) / imagesPerSec.value);
                        }
                        if (pendingImages.length + pendingDiscards.length >= SAVE_EVERY_N) flush();
                    };

                    const MAX_IN_FLIGHT = eng.imagesInFlight;
                    const executing = new Set<Promise<void>>();
                    for (const img of job.images) {
                        if (stop.value) break;
                        const p = processOne(img);
                        executing.add(p);
                        const clean = () => executing.delete(p);
                        p.then(clean).catch(clean);
                        if (executing.size >= MAX_IN_FLIGHT) {
                            await Promise.race(executing);
                        }
                    }
                    await Promise.all(executing);
                    await flush();
                    // Reload so the in-memory records, features and person indices match data.db.
                    await dataset.reloadFolder(job.folder);
                }
            } catch (e) {
                console.error(e);
                showAlertDialog('An error occurred: ' + e);
            }
            stopCountdown();
            await disposeEngine();
            if (!stop.value && total.value) {
                console.info('[scan] images/sec', timer.imagesPerSec.toFixed(2), timer.summary());
                if ('Notification' in window && Notification.permission === 'granted') {
                    new Notification('Pose Search Native', {
                        body: `Scanning complete! Processed ${total.value} photos (${timer.imagesPerSec.toFixed(2)} images/sec).`,
                        icon: '/favicon.ico',
                        silent: false
                    });
                }
            }
            ctx.emit('update:visible', false);
        }

        return {
            percent,
            progressText,
            currFile,
            prevImgUrl,
            landmarks,
            currImgUrl,
            remaining,
            stop,
            status,
            stages,
            imagesPerSec,
            errors,
            peopleFound,
            lowQuality,
            settings,
        };
    }
});
