<template>
    <div class="golden">
        <h1>Golden set</h1>
        <div class="tabs">
            <button :class="{active: tab === 'run'}" @click="tab = 'run'">Run engine</button>
            <button :class="{active: tab === 'review'}" @click="tab = 'review'">Review</button>
            <button :class="{active: tab === 'report'}" @click="tab = 'report'">Verdict report</button>
        </div>
        <div v-if="manifestError" class="warn">{{ manifestError }}</div>
        <div class="hint">{{ images.length }} images ·
            <span v-for="c in categories" :key="c">{{ c }}: {{ filtered(c).length }} · </span>
            untagged: {{ images.filter(i => !i.categories.length).length }}
        </div>

        <!-- Runner -->
        <section v-show="tab === 'run'">
            <div class="row">
                <label>Preset
                    <select v-model="preset" :disabled="running">
                        <option v-for="p in presetNames" :key="p" :value="p">{{ p }}</option>
                    </select>
                </label>
                <label>Category
                    <select v-model="runCategory" :disabled="running">
                        <option value="">(all)</option>
                        <option v-for="c in categories" :key="c" :value="c">{{ c }}</option>
                    </select>
                </label>
                <button @click="run" :disabled="running || !images.length">Run</button>
                <button @click="stopRequested = true" :disabled="!running">Stop</button>
            </div>
            <p class="hint">Results go to tools/golden/results/&lt;preset&gt;/. Run <code>legacy-cpu</code> first: it is the Phase 1 baseline.</p>
            <div v-if="runTotal">{{ runProgress }} / {{ runTotal }} · {{ runIps.toFixed(2) }} images/sec</div>
            <div v-if="runStatus">
                {{ runStatus.engine }} · BlazePose {{ runStatus.delegate }} · server {{ runStatus.serverEp || '-' }}
                <span v-if="runStatus.gpuNames.length">· {{ runStatus.gpuNames.join(', ') }}</span>
                <div v-for="w in runStatus.warnings" :key="w" class="warn">⚠ {{ w }}</div>
            </div>
            <div v-if="runStages.length" class="hint">
                <span v-for="s in runStages" :key="s.name">{{ s.name }} {{ s.avgMs.toFixed(0) }} ms · </span>
            </div>
            <pre v-if="runLog.length" class="log">{{ runLog.join('\n') }}</pre>
        </section>

        <!-- Review -->
        <section v-show="tab === 'review'">
            <div class="row">
                <label>Engine A
                    <select v-model="engineA">
                        <option v-for="e in engines" :key="e" :value="e">{{ e }}</option>
                    </select>
                </label>
                <label>Engine B
                    <select v-model="engineB">
                        <option value="">(none)</option>
                        <option v-for="e in engines" :key="e" :value="e">{{ e }}</option>
                    </select>
                </label>
                <label>Category
                    <select v-model="reviewCategory" @change="page = 0">
                        <option value="">(all)</option>
                        <option v-for="c in categories" :key="c" :value="c">{{ c }}</option>
                    </select>
                </label>
                <label><input type="checkbox" v-model="showReferee"> show referee (green, mapped index)</label>
                <button @click="page = Math.max(0, page - 1)">‹</button>
                <span>{{ page + 1 }} / {{ pages }}</span>
                <button @click="page = Math.min(pages - 1, page + 1)">›</button>
            </div>
            <p class="hint">Orange = subject's left, blue = right, red = disputed joint, hollow = visibility &lt; 0.3.
                Use "show referee" to check the face and hand L/R mapping.</p>
            <div v-for="img in pageItems" :key="img.file" class="item">
                <div class="item-head">
                    <b>{{ img.file }}</b>
                    <label v-for="c in categories" :key="c" class="tag">
                        <input type="checkbox" :checked="img.categories.includes(c)" @change="toggleCategory(img, c)">{{ c }}
                    </label>
                </div>
                <div class="pair">
                    <div v-for="engine in [engineA, engineB].filter(Boolean)" :key="engine" class="side">
                        <div class="side-head">
                            {{ engine }}
                            <template v-if="results[engine] && results[engine][img.file]">
                                · {{ results[engine][img.file].persons.length }} person(s)
                                <span v-for="(p, i) in results[engine][img.file].persons" :key="i">
                                    · {{ p.chosen || '' }} {{ p.agreement != null ? 'agr ' + p.agreement.toFixed(2) : '' }} {{ p.quality === 'low' ? 'LOW' : '' }}
                                </span>
                            </template>
                            <span v-else class="warn"> · not run</span>
                        </div>
                        <canvas :ref="canvasRef(engine + '|' + img.file)"></canvas>
                        <div class="verdicts">
                            <button v-for="v in ['correct', 'partly', 'wrong']" :key="v"
                                    :class="['v-' + v, {active: verdicts[engine] && verdicts[engine][img.file] === v}]"
                                    @click="setVerdict(engine, img.file, v)">{{ v }}</button>
                        </div>
                    </div>
                </div>
            </div>
        </section>

        <!-- Report -->
        <section v-show="tab === 'report'">
            <p class="hint">Share of "correct" verdicts per engine and category. Parity (§4.4) and exact feature checks:
                <code>node tools/golden/parity.mjs</code>.</p>
            <table>
                <tr><th>Engine</th><th>Category</th><th>Reviewed</th><th>Correct</th><th>Share</th></tr>
                <tr v-for="r in report" :key="r.engine + r.category">
                    <td>{{ r.engine }}</td><td>{{ r.category }}</td><td>{{ r.reviewed }}</td><td>{{ r.correct }}</td><td>{{ r.share }}</td>
                </tr>
            </table>
        </section>
    </div>
</template>

<script src="./GoldenApp.ts"></script>

<style lang="scss">
body {
    margin: 0;
    font-family: sans-serif;
    font-size: 13px;
}

.golden {
    padding: 12px 16px;

    h1 {
        font-size: 18px;
        margin: 0 0 8px;
    }

    .tabs button {
        margin-right: 4px;

        &.active {
            font-weight: bold;
        }
    }

    .row {
        display: flex;
        flex-wrap: wrap;
        gap: 12px;
        align-items: center;
        margin: 8px 0;
    }

    .hint {
        color: #777;
        margin: 4px 0;
    }

    .warn {
        color: #B26A00;
    }

    .log {
        background: #f5f5f5;
        padding: 8px;
        max-height: 200px;
        overflow: auto;
    }

    .item {
        border-top: solid 1px #ddd;
        padding: 8px 0;
    }

    .item-head .tag {
        margin-left: 10px;
        color: #555;
    }

    .pair {
        display: flex;
        gap: 16px;
        margin-top: 4px;
    }

    .side-head {
        font-size: 12px;
        margin-bottom: 2px;
    }

    .verdicts button {
        margin-right: 4px;

        &.active.v-correct {
            background: #2E7D32;
            color: #fff;
        }

        &.active.v-partly {
            background: #F9A825;
        }

        &.active.v-wrong {
            background: #C62828;
            color: #fff;
        }
    }

    table {
        border-collapse: collapse;

        td, th {
            border: solid 1px #ddd;
            padding: 3px 8px;
        }
    }
}
</style>
