/*
 * Golden evaluation set (guide §3): run engines over tools/golden/images, dump per-image JSON,
 * review overlays side by side and record correct / partly / wrong verdicts.
 * The numbers (parity §4.4, per-category verdict shares) come from tools/golden/*.mjs.
 */
import {computed, defineComponent, nextTick, onMounted, reactive, ref, watch} from 'vue';
import {packLandmarks} from '../pose/landmarks';
import {createEngine, fileUrl, ScanEngine} from '../scan/engines';
import {StageTimer} from '../scan/timing';
import {featureBuffers} from '../search/feature/feature-buffers';
import {FeatureBuffers} from '../search/matcher/PoseMatcher';
import {GatedFeatureView} from '../search/reliability';
import PhotoPoseLandmarks from '../utils/PhotoPoseLandmarks';
import {request} from '../utils/request';
import {GoldenPerson, GoldenResult, isLeft, POSE_CONNECTIONS, PRESETS, presetSettings} from './presets';

type ImageEntry = { file: string, path: string, categories: string[] };
type Verdict = 'correct' | 'partly' | 'wrong';

async function postJson(url: string, body: unknown) {
    const res = await request(url, {method: 'post', body: JSON.stringify(body), headers: {'Content-Type': 'application/json'}});
    if (!res.ok) throw new Error(`${url}: ${res.status} ${await res.text()}`);
}

function personFeatures(p: PhotoPoseLandmarks) {
    const raw: Record<string, Float32Array> = {};
    for (const name in featureBuffers) raw[name] = (featureBuffers as any)[name].create([p]);
    const gated = new GatedFeatureView(0.01).load(raw as unknown as FeatureBuffers, 0, p);
    const toArr = (o: Record<string, Float32Array>) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, Array.from(v)]));
    return {features: toArr(raw), featuresLegacyGate: toArr(gated as unknown as Record<string, Float32Array>)};
}

export default defineComponent({
    setup() {
        const tab = ref<'run' | 'review' | 'report'>('run');
        const manifestError = ref('');
        const categories = ref<string[]>([]);
        const images = ref<ImageEntry[]>([]);
        const presetNames = Object.keys(PRESETS);

        // ── Runner ──────────────────────────────────────────────────────────
        const preset = ref('legacy-cpu');
        const runCategory = ref('');
        const running = ref(false);
        const stopRequested = ref(false);
        const runProgress = ref(0);
        const runTotal = ref(0);
        const runLog = ref<string[]>([]);
        const runStatus = ref<any>(null);
        const runStages = ref<any[]>([]);
        const runIps = ref(0);

        async function loadManifest() {
            try {
                const res = await request('/golden/manifest');
                if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
                const json = await res.json();
                categories.value = json.categories;
                images.value = json.images;
                manifestError.value = images.value.length ? '' : `No images in ${json.dir}/images`;
            } catch (e) {
                manifestError.value = 'Golden endpoints unavailable (start the server in development or set GOLDEN_DIR): ' + e;
            }
        }

        const filtered = (cat: string) => images.value.filter(i => !cat || i.categories.includes(cat));

        async function run() {
            running.value = true;
            stopRequested.value = false;
            runLog.value = [];
            const list = filtered(runCategory.value);
            runTotal.value = list.length;
            runProgress.value = 0;
            const timer = new StageTimer();
            let engine: ScanEngine | null = null;
            try {
                engine = createEngine(presetSettings(preset.value));
                runStatus.value = await engine.init();
                timer.reset();
                // Sequential on purpose: per-image ms is then comparable between engines.
                for (const img of list) {
                    if (stopRequested.value) break;
                    const t0 = performance.now();
                    let out: GoldenResult;
                    try {
                        const r = await engine.process(img.path, timer);
                        out = {
                            file: img.file, preset: preset.value, engine: engine.id, engineVersion: engine.version(),
                            ok: true, width: r.width, height: r.height, detected: r.persons.length > 0,
                            persons: r.persons.map(person => {
                                const rec = new PhotoPoseLandmarks();
                                rec.width = r.width;
                                rec.height = r.height;
                                rec.normalized = person.candidate.normalized;
                                rec.world = person.candidate.world;
                                rec.visibility = person.candidate.visibility;
                                const gp: GoldenPerson = {
                                    landmarks: Array.from(packLandmarks(person.candidate)),
                                    ...personFeatures(rec),
                                    bbox: person.bbox,
                                    agreement: person.agreement,
                                    quality: person.quality,
                                    chosen: person.decision?.chosen,
                                    scores: person.decision?.scores,
                                    variantsRun: person.decision?.variantsRun,
                                    swapped: person.decision?.swapped,
                                    disputed: person.decision?.disputed,
                                    referee: person.referee ?? null,
                                };
                                return gp;
                            }),
                            ms: performance.now() - t0,
                        };
                    } catch (e) {
                        out = {
                            file: img.file, preset: preset.value, engine: engine.id, engineVersion: engine.version(),
                            ok: false, error: String(e), width: 0, height: 0, detected: false, persons: [], ms: performance.now() - t0,
                        };
                        runLog.value.push(`${img.file}: ${e}`);
                    }
                    timer.imageDone();
                    await postJson('/golden/result', {engine: preset.value, file: img.file, data: out});
                    runProgress.value++;
                    runIps.value = timer.imagesPerSec;
                    runStages.value = timer.summary();
                    runStatus.value = engine.status();
                }
                await postJson('/golden/run-summary', {
                    engine: preset.value,
                    data: {
                        preset: preset.value, settings: presetSettings(preset.value), engineVersion: engine.version(),
                        status: engine.status(), images: timer.images, imagesPerSec: timer.imagesPerSec,
                        stages: timer.summary(), finishedAt: new Date().toISOString(), userAgent: navigator.userAgent,
                    },
                });
            } catch (e) {
                runLog.value.push(String(e));
            } finally {
                if (engine) await engine.dispose();
                running.value = false;
            }
        }

        // ── Review ──────────────────────────────────────────────────────────
        const engines = ref<string[]>([]);
        const engineA = ref('');
        const engineB = ref('');
        const reviewCategory = ref('');
        const showReferee = ref(false);
        const page = ref(0);
        const PAGE = 12;
        const results = reactive<Record<string, Record<string, GoldenResult>>>({});
        const verdicts = ref<Record<string, Record<string, Verdict>>>({});

        async function loadEngines() {
            const res = await request('/golden/engines');
            engines.value = res.ok ? await res.json() : [];
            if (!engineA.value && engines.value.length) engineA.value = engines.value[0];
            const v = await request('/golden/verdicts');
            verdicts.value = v.ok ? await v.json() : {};
        }

        async function loadResults(engine: string) {
            if (!engine || results[engine]) return;
            const res = await request('/golden/results?engine=' + encodeURIComponent(engine));
            results[engine] = res.ok ? await res.json() : {};
        }

        watch([engineA, engineB], async () => {
            await Promise.all([loadResults(engineA.value), loadResults(engineB.value)]);
            await nextTick();
            drawAll();
        });

        const reviewList = computed(() => filtered(reviewCategory.value));
        const pageItems = computed(() => reviewList.value.slice(page.value * PAGE, (page.value + 1) * PAGE));
        const pages = computed(() => Math.max(1, Math.ceil(reviewList.value.length / PAGE)));

        async function setVerdict(engine: string, file: string, verdict: Verdict) {
            const current = verdicts.value[engine]?.[file];
            const next = current === verdict ? null : verdict;
            await postJson('/golden/verdicts', {engine, file, verdict: next});
            verdicts.value[engine] = verdicts.value[engine] || {};
            if (next) verdicts.value[engine][file] = next;
            else delete verdicts.value[engine][file];
        }

        async function toggleCategory(img: ImageEntry, cat: string) {
            const set = new Set(img.categories);
            if (set.has(cat)) set.delete(cat);
            else set.add(cat);
            img.categories = categories.value.filter(c => set.has(c));
            await postJson('/golden/manifest/tags', {file: img.file, categories: img.categories});
        }

        const canvases = new Map<string, HTMLCanvasElement>();
        const imageCache = new Map<string, Promise<HTMLImageElement>>();

        function canvasRef(key: string) {
            return (el: any) => {
                if (el) canvases.set(key, el as HTMLCanvasElement);
                else canvases.delete(key);
            };
        }

        function getImage(url: string) {
            let p = imageCache.get(url);
            if (!p) {
                p = new Promise((resolve, reject) => {
                    const img = new Image();
                    img.onload = () => resolve(img);
                    img.onerror = reject;
                    img.src = url;
                });
                imageCache.set(url, p);
            }
            return p;
        }

        async function draw(engine: string, img: ImageEntry) {
            const canvas = canvases.get(engine + '|' + img.file);
            const result = results[engine]?.[img.file];
            if (!canvas) return;
            const image = await getImage(fileUrl(img.path));
            const W = 360;
            const scale = W / image.width;
            canvas.width = W;
            canvas.height = Math.round(image.height * scale);
            const ctx = canvas.getContext('2d')!;
            ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
            if (!result) return;
            for (const person of result.persons) {
                const pts = Array.from({length: 33}, (_, j) => [
                    person.landmarks[j * 7] * canvas.width,
                    person.landmarks[j * 7 + 1] * canvas.height,
                    person.landmarks[j * 7 + 6],
                ]);
                if (person.bbox) {
                    ctx.strokeStyle = 'rgba(255,255,255,0.7)';
                    ctx.setLineDash([4, 3]);
                    ctx.strokeRect(person.bbox[0] * scale, person.bbox[1] * scale, person.bbox[2] * scale, person.bbox[3] * scale);
                    ctx.setLineDash([]);
                }
                ctx.lineWidth = 2;
                for (const [a, b] of POSE_CONNECTIONS) {
                    ctx.strokeStyle = isLeft(a) && isLeft(b) ? '#FF8C00' : (!isLeft(a) && !isLeft(b) && a !== 0 ? '#1E90FF' : '#DDDDDD');
                    ctx.beginPath();
                    ctx.moveTo(pts[a][0], pts[a][1]);
                    ctx.lineTo(pts[b][0], pts[b][1]);
                    ctx.stroke();
                }
                const disputed = new Set(person.disputed || []);
                pts.forEach(([x, y, v], j) => {
                    ctx.fillStyle = disputed.has(j) ? '#FF0000' : (isLeft(j) ? '#FF8C00' : '#1E90FF');
                    ctx.beginPath();
                    ctx.arc(x, y, v >= 0.3 ? 3 : 2, 0, Math.PI * 2);
                    if (v >= 0.3) ctx.fill();
                    else ctx.stroke();
                });
                if (showReferee.value && person.referee) {
                    ctx.font = '9px sans-serif';
                    person.referee.points.forEach((p, j) => {
                        if (!p || person.referee!.scores[j] < 0.4) return;
                        ctx.fillStyle = '#00FF66';
                        ctx.fillRect(p[0] * scale - 2, p[1] * scale - 2, 4, 4);
                        ctx.fillText(String(j), p[0] * scale + 3, p[1] * scale - 3);
                    });
                }
            }
        }

        async function drawAll() {
            await nextTick();
            for (const img of pageItems.value) {
                if (engineA.value) draw(engineA.value, img);
                if (engineB.value) draw(engineB.value, img);
            }
        }

        watch([page, reviewCategory, showReferee], drawAll);
        watch(tab, async t => {
            if (t !== 'run') {
                await loadEngines();
                await Promise.all([loadResults(engineA.value), loadResults(engineB.value)]);
                drawAll();
            }
        });

        // ── Report ──────────────────────────────────────────────────────────
        const report = computed(() => {
            const rows: { engine: string, category: string, reviewed: number, correct: number, share: string }[] = [];
            for (const engine of Object.keys(verdicts.value)) {
                for (const cat of ['(all)', ...categories.value]) {
                    const files = filtered(cat === '(all)' ? '' : cat).map(i => i.file);
                    const vs = files.map(f => verdicts.value[engine]?.[f]).filter(Boolean);
                    if (!vs.length) continue;
                    const correct = vs.filter(v => v === 'correct').length;
                    rows.push({engine, category: cat, reviewed: vs.length, correct, share: (100 * correct / vs.length).toFixed(1) + ' %'});
                }
            }
            return rows;
        });

        onMounted(loadManifest);

        return {
            tab, manifestError, categories, images, presetNames,
            preset, runCategory, running, stopRequested, runProgress, runTotal, runLog, runStatus, runStages, runIps, run,
            engines, engineA, engineB, reviewCategory, showReferee, page, pages, pageItems, results, verdicts,
            setVerdict, toggleCategory, canvasRef, report, filtered,
        };
    }
});
