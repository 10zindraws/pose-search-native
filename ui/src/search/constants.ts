/**
 * Default visibility gates (strictness 0.01 reproduces the behaviour before match-time gating).
 * Since FEATURE_VERSION 2 they are applied when matching (search/reliability.ts), not when the
 * feature buffers are computed.
 */
export const LANDMARK_VISIBILITY_ACCEPTABLE_THRESHOLD = 0.01;
export const EXTREMITY_VISIBILITY_ACCEPTABLE_THRESHOLD = 0.02;

/**
 * Version of the feature-buffer maths stored in data.db (meta.feature_version).
 *  1: features gated by visibility when computed (0.01 / 0.02)
 *  2: features computed without visibility gating; gating happens at match time
 * Folders with an older version are recomputed from their landmarks on load and saved back.
 */
export const FEATURE_VERSION = 2;
