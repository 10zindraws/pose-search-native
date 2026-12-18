export const NUM_OF_LANDMARKS = 33;

export type PoseQuality = 'ok' | 'low' | null;

export default class PhotoPoseLandmarks {
    filename: string = '';
    /** Person index within the photo (0 = the largest person; legacy records are always 0). */
    personIdx: number = 0;
    width: number = 0;
    height: number = 0;
    normalized: [number, number, number][] = [];
    world: [number, number, number][] = [];
    visibility: number[] = [];
    /** Engine that produced the landmarks, e.g. 'blazepose-tasks' or 'mediapipe-legacy-cpu'. */
    engine: string = '';
    engineVersion: string | null = null;
    /** Person box [x, y, w, h] in oriented full-image pixels (null for whole-image detections). */
    bbox: [number, number, number, number] | null = null;
    /** Agreement with the RTMW referee (OKS-style, 0–1), null if not refereed. */
    agreement: number | null = null;
    quality: PoseQuality = null;
    saved: boolean = false;
}
