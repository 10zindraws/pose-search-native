<template>
    <popup-dialog :visible="visible"
                  modal
                  closable
                  title="Scan Settings"
                  @update:visible="$emit('update:visible', $event)"
    >
        <div class="settings rows" style="width: 560px; max-width: 100%;">
            <label class="row">
                <span class="name">Engine</span>
                <select v-model="settings.engine">
                    <option :value="ENGINE_TASKS">BlazePose (MediaPipe Tasks, person crops)</option>
                    <option :value="ENGINE_LEGACY">Legacy BlazePose (whole image, CPU)</option>
                </select>
            </label>

            <template v-if="settings.engine === ENGINE_TASKS">
                <label class="row">
                    <span class="name">Accuracy mode</span>
                    <select v-model="settings.accuracyMode">
                        <option value="fast">Fast — base crop only</option>
                        <option value="balanced">Balanced — base + flip + referee</option>
                        <option value="max">Max — adds scale and rotations when needed</option>
                    </select>
                </label>
                <label class="row">
                    <span class="name">Use the GPU for BlazePose</span>
                    <input type="checkbox" v-model="settings.preferGpu">
                </label>
                <label class="row">
                    <span class="name">GPU workers</span>
                    <select v-model.number="settings.gpuWorkers">
                        <option :value="1">1</option>
                        <option :value="2">2</option>
                    </select>
                    <span class="hint">More rarely helps on one GPU.</span>
                </label>
                <label class="row">
                    <span class="name">Detector input</span>
                    <select v-model.number="settings.detectorInput">
                        <option :value="640">640 px</option>
                        <option :value="960">960 px (finds smaller people; needs a 960 model)</option>
                    </select>
                </label>
                <label class="row">
                    <span class="name">Referee (RTMW)</span>
                    <input type="checkbox" v-model="settings.referee" :disabled="settings.accuracyMode === 'fast'">
                    <span class="hint">Off skips RTMW; candidates are then not scored.</span>
                </label>

                <details>
                    <summary>Advanced</summary>
                    <label class="row">
                        <span class="name">Min person score</span>
                        <input type="number" min="0" max="1" step="0.05" v-model.number="settings.minPersonScore">
                    </label>
                    <label class="row">
                        <span class="name">Min person area (vs largest)</span>
                        <input type="number" min="0" max="1" step="0.05" v-model.number="settings.minPersonAreaRatio">
                    </label>
                    <label class="row">
                        <span class="name">Good agreement</span>
                        <input type="number" min="0" max="1" step="0.05" v-model.number="settings.agreementGood">
                    </label>
                    <label class="row">
                        <span class="name">Low-quality floor</span>
                        <input type="number" min="0" max="1" step="0.05" v-model.number="settings.agreementFloor">
                    </label>
                    <label class="row">
                        <span class="name">Crop long side</span>
                        <input type="number" min="256" max="2048" step="64" v-model.number="settings.cropMaxSide">
                    </label>
                    <label class="row">
                        <span class="name">Recycle workers every</span>
                        <input type="number" min="50" max="5000" step="50" v-model.number="settings.recycleEvery">
                        <span class="hint">images</span>
                    </label>
                </details>
            </template>

            <template v-else>
                <label class="row">
                    <span class="name">GPU experiment (§4.1)</span>
                    <input type="checkbox" v-model="settings.legacyGpuExperiment">
                    <span class="hint">useCpuInference: false, {{ settings.gpuWorkers }} worker(s)</span>
                </label>
            </template>

            <div class="engine-info">
                <div class="cols" style="align-items: center;">
                    <b class="fill">Server engine</b>
                    <button class="link" @click="refreshEngineInfo">Refresh</button>
                </div>
                <div v-if="engineInfoError" class="warn-text">{{ engineInfoError }}</div>
                <template v-else-if="engineInfo">
                    <div>Execution provider: <b>{{ engineInfo.ep }}</b>
                        <span v-if="engineInfo.gpuNames.length"> · {{ engineInfo.gpuNames.join(', ') }}</span>
                    </div>
                    <div>Detector: {{ engineInfo.detector.loaded ? `${engineInfo.detector.file} (${engineInfo.detector.ep})` : (engineInfo.detector.error || 'not loaded') }}</div>
                    <div v-if="engineInfo.detectorInputSides.length">Detector inputs available: {{ engineInfo.detectorInputSides.join(', ') }} px</div>
                    <div>Referee: {{ engineInfo.referee.loaded ? `${engineInfo.referee.file} (${engineInfo.referee.ep})` : (engineInfo.referee.error || 'not loaded') }}</div>
                    <div v-for="w in engineInfo.warnings" :key="w" class="warn-text">⚠ {{ w }}</div>
                </template>
                <div v-else>Loading…</div>
            </div>
        </div>
        <template #buttons>
            <div class="cols fill" style="width: 100%;">
                <button class="link" @click="reset">Reset to defaults</button>
                <div class="fill"></div>
                <button class="primary" @click="close">Done</button>
            </div>
        </template>
    </popup-dialog>
</template>

<script src="./ScanSettingsDialog.ts"></script>

<style lang="scss" scoped>
.settings {
    font-size: 13px;
    gap: 6px;

    .row {
        display: flex;
        align-items: center;
        gap: 8px;

        .name {
            width: 200px;
            flex-shrink: 0;
        }

        input[type="number"] {
            width: 80px;
        }
    }

    details {
        margin: 4px 0;

        summary {
            cursor: pointer;
            margin-bottom: 4px;
        }

        .row {
            margin-bottom: 4px;
        }
    }

    .hint {
        color: #999;
        font-size: 12px;
    }

    .engine-info {
        margin-top: 8px;
        padding: 6px 8px;
        font-size: 12px;
        line-height: 1.6em;
        border: solid 1px #D9D9D9;
        border-radius: 3px;
        background: #FAFAFA;
    }

    .warn-text {
        color: #B26A00;
    }
}
</style>
