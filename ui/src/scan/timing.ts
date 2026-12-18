/*
 * Per-stage timing for the scan dialog and the golden runner.
 * Stages of concurrent images overlap, so their averages add up to more than the wall time;
 * images/sec is measured on the wall clock.
 */
export type StageSummary = { name: string, avgMs: number, totalMs: number, count: number };

export class StageTimer {
    private totals = new Map<string, { ms: number, count: number }>();
    private started = performance.now();
    images = 0;

    reset() {
        this.totals.clear();
        this.started = performance.now();
        this.images = 0;
    }

    add(stage: string, ms: number) {
        const t = this.totals.get(stage) || {ms: 0, count: 0};
        t.ms += ms;
        t.count++;
        this.totals.set(stage, t);
    }

    async time<T>(stage: string, fn: () => Promise<T>): Promise<T> {
        const t0 = performance.now();
        try {
            return await fn();
        } finally {
            this.add(stage, performance.now() - t0);
        }
    }

    imageDone() {
        this.images++;
    }

    get elapsedSec() {
        return (performance.now() - this.started) / 1000;
    }

    get imagesPerSec() {
        const s = this.elapsedSec;
        return s > 0 ? this.images / s : 0;
    }

    /** Average ms per processed image for each stage, in first-seen order. */
    summary(): StageSummary[] {
        const n = Math.max(1, this.images);
        return Array.from(this.totals.entries()).map(([name, t]) => ({
            name, totalMs: t.ms, count: t.count, avgMs: t.ms / n,
        }));
    }
}
