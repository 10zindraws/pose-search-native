/*
 * ONNX Runtime sessions for the extra models (person detector, RTMW referee).
 *
 * On Windows the DirectML execution provider is used (any DirectX 12 GPU, no CUDA toolkit,
 * no cuDNN, no PyTorch). The GTX 1080 Ti (Pascal) is not supported by CUDA 13 builds of
 * onnxruntime-gpu, so DirectML is the GPU path here. The CPU EP is the fallback.
 * All models are expected to be FP32 (Pascal runs FP16 maths at 1/64 rate).
 */
import type * as OrtNs from 'onnxruntime-node';
import {tryRequireNative} from './native';

export type EpName = 'dml' | 'cpu';

let ortCache: { module: typeof OrtNs | null, error: string | null } | null = null;

export function getOrt() {
    if (!ortCache) ortCache = tryRequireNative<typeof OrtNs>('onnxruntime-node');
    return ortCache;
}

export class SerialSession {
    private chain: Promise<unknown> = Promise.resolve();

    constructor(
        readonly session: OrtNs.InferenceSession,
        readonly ep: EpName,
        readonly warning: string | null,
    ) {
    }

    get inputNames() {
        return this.session.inputNames;
    }

    get outputNames() {
        return this.session.outputNames;
    }

    /** DirectML doesn't support concurrent Run() on one session, so runs are queued. */
    run(feeds: Record<string, OrtNs.Tensor>): Promise<OrtNs.InferenceSession.OnnxValueMapType> {
        const next = this.chain.then(() => this.session.run(feeds));
        this.chain = next.catch(() => undefined);
        return next;
    }

    async release() {
        await this.chain;
        await this.session.release();
    }
}

export async function createSession(modelPath: string, opts: { preferGpu: boolean }): Promise<SerialSession> {
    const {module: ort, error} = getOrt();
    if (!ort) throw new Error('onnxruntime-node is not available: ' + error);

    const wantDml = opts.preferGpu && process.platform === 'win32' && process.env.POSE_DISABLE_DML !== '1';
    let dmlError: string | null = null;
    if (wantDml) {
        try {
            const deviceId = parseInt(process.env.DML_DEVICE_ID || '0', 10) || 0;
            const session = await ort.InferenceSession.create(modelPath, {
                executionProviders: [{name: 'dml', deviceId} as any],
                graphOptimizationLevel: 'all',
                // Required by the DirectML EP: no memory pattern, sequential execution.
                enableMemPattern: false,
                executionMode: 'sequential',
            });
            return new SerialSession(session, 'dml', null);
        } catch (e) {
            dmlError = 'DirectML failed, using the CPU (scanning will be slow): ' + (e as Error).message;
            console.warn('[onnx]', dmlError);
        }
    }
    const session = await ort.InferenceSession.create(modelPath, {
        executionProviders: ['cpu'],
        graphOptimizationLevel: 'all',
    });
    const warning = dmlError || (opts.preferGpu && process.platform !== 'win32'
        ? 'DirectML is only available on Windows; using the CPU.'
        : null);
    return new SerialSession(session, 'cpu', warning);
}

export function makeTensor(data: Float32Array, dims: number[]): OrtNs.Tensor {
    const {module: ort} = getOrt();
    if (!ort) throw new Error('onnxruntime-node is not available');
    return new ort.Tensor('float32', data, dims);
}
