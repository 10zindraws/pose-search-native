/*
 * Pool of BlazePose workers (Tasks PoseLandmarker or the legacy solution) with
 *  - per-worker init handshake that reports the delegate actually in use (GPU / CPU),
 *  - a timeout per task (a hung worker is terminated and replaced),
 *  - recycling after N images (MediaPipe WASM workers leak memory; see the old ~3200-image hang),
 *    calling landmarker.close() before terminating.
 */
import {PoseCandidate} from '../pose/landmarks';

export type Delegate = 'GPU' | 'CPU';

export type PoolOptions = {
    url: string;
    type: 'classic' | 'module';
    size: number;
    recycleEvery: number;
    initMessage: Record<string, unknown>;
    taskTimeoutMs?: number;
    initTimeoutMs?: number;
    onDelegate?: (delegate: Delegate, warning: string | null) => void;
};

type Task = {
    bitmap: ImageBitmap;
    resolve: (poses: PoseCandidate[]) => void;
    reject: (e: Error) => void;
};

type Slot = {
    worker: Worker;
    ready: Promise<void>;
    count: number;
    busy: boolean;
};

let nextId = 1;

export class WorkerPool {
    private slots: Slot[] = [];
    private queue: Task[] = [];
    private disposed = false;
    delegate: Delegate | null = null;
    warnings: string[] = [];

    constructor(private opts: PoolOptions) {
        for (let i = 0; i < Math.max(1, opts.size); ++i) this.slots.push(this.spawn());
    }

    /** Resolves once the first worker is ready (or rejects if it can't start at all). */
    async ready() {
        await Promise.race(this.slots.map(s => s.ready));
    }

    private spawn(): Slot {
        const worker = new Worker(this.opts.url, {type: this.opts.type});
        const slot: Slot = {worker, ready: Promise.resolve(), count: 0, busy: true};
        slot.ready = new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(new Error('Pose worker did not start in time'));
            }, this.opts.initTimeoutMs ?? 120000);
            worker.onmessage = (e: MessageEvent) => {
                const msg = e.data || {};
                if (msg.type === 'ready') {
                    clearTimeout(timer);
                    this.noteDelegate(msg.delegate, msg.warning || null);
                    slot.busy = false;
                    resolve();
                    this.pump();
                } else if (msg.type === 'init-error') {
                    clearTimeout(timer);
                    reject(new Error(msg.message));
                }
            };
            worker.onerror = (err) => {
                clearTimeout(timer);
                reject(new Error(err.message || 'Pose worker failed to load'));
            };
        });
        slot.ready.catch(e => {
            this.warnings.push(String(e.message || e));
            this.remove(slot);
            if (!this.slots.length) {
                // Nothing can run: fail everything queued.
                for (const t of this.queue.splice(0)) {
                    t.bitmap.close();
                    t.reject(e);
                }
            }
        });
        worker.postMessage({type: 'init', ...this.opts.initMessage});
        return slot;
    }

    private noteDelegate(delegate: Delegate, warning: string | null) {
        if (warning && !this.warnings.includes(warning)) this.warnings.push(warning);
        // Report the weakest delegate in use across workers.
        if (this.delegate !== 'CPU') this.delegate = delegate;
        this.opts.onDelegate?.(this.delegate!, warning);
    }

    private remove(slot: Slot) {
        const i = this.slots.indexOf(slot);
        if (i >= 0) this.slots.splice(i, 1);
        try {
            slot.worker.terminate();
        } catch (e) {
            // ignore
        }
    }

    private async retire(slot: Slot) {
        // Graceful: let the worker close the landmarker (frees the WebGL context and model).
        const w = slot.worker;
        await new Promise<void>(resolve => {
            const t = setTimeout(resolve, 2000);
            w.onmessage = (e: MessageEvent) => {
                if (e.data?.type === 'closed') {
                    clearTimeout(t);
                    resolve();
                }
            };
            try {
                w.postMessage({type: 'close'});
            } catch (e) {
                clearTimeout(t);
                resolve();
            }
        });
        w.terminate();
    }

    private replace(slot: Slot, graceful: boolean) {
        const i = this.slots.indexOf(slot);
        if (i >= 0) this.slots.splice(i, 1);
        if (graceful) this.retire(slot);
        else slot.worker.terminate();
        if (!this.disposed) this.slots.push(this.spawn());
    }

    detect(bitmap: ImageBitmap): Promise<PoseCandidate[]> {
        if (this.disposed) {
            bitmap.close();
            return Promise.reject(new Error('Pool disposed'));
        }
        if (!this.slots.length) {
            bitmap.close();
            return Promise.reject(new Error('No pose worker could start: ' + this.warnings.join('; ')));
        }
        return new Promise((resolve, reject) => {
            this.queue.push({bitmap, resolve, reject});
            this.pump();
        });
    }

    private pump() {
        while (this.queue.length) {
            const slot = this.slots.find(s => !s.busy);
            if (!slot) return;
            const task = this.queue.shift()!;
            this.run(slot, task);
        }
    }

    private run(slot: Slot, task: Task) {
        slot.busy = true;
        const id = nextId++;
        const w = slot.worker;
        let done = false;
        const timer = setTimeout(() => {
            if (done) return;
            done = true;
            this.replace(slot, false);
            task.reject(new Error('Pose worker timeout'));
            this.pump();
        }, this.opts.taskTimeoutMs ?? 30000);

        const finish = () => {
            done = true;
            clearTimeout(timer);
            slot.count++;
            if (slot.count >= this.opts.recycleEvery) {
                this.replace(slot, true);
            } else {
                slot.busy = false;
            }
            this.pump();
        };

        w.onmessage = (e: MessageEvent) => {
            const msg = e.data || {};
            if (msg.type === 'delegate-changed') {
                this.delegate = msg.delegate;
                this.noteDelegate(msg.delegate, msg.warning || null);
                return;
            }
            if (msg.id !== id || done) return;
            if (msg.type === 'result') {
                finish();
                task.resolve(msg.poses || []);
            } else if (msg.type === 'error') {
                finish();
                task.reject(new Error(msg.message || 'Pose worker error'));
            }
        };
        w.onerror = (err) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            this.replace(slot, false);
            task.reject(new Error(err.message || 'Pose worker crashed'));
            this.pump();
        };
        w.postMessage({type: 'detect', id, bitmap: task.bitmap}, [task.bitmap]);
    }

    async dispose() {
        this.disposed = true;
        for (const t of this.queue.splice(0)) {
            t.bitmap.close();
            t.reject(new Error('Pool disposed'));
        }
        const slots = this.slots.splice(0);
        await Promise.all(slots.map(s => this.retire(s)));
    }
}
