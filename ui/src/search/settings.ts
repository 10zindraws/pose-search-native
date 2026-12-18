import {reactive, watch} from 'vue';

export type SearchSettings = {
    /**
     * Minimum landmark visibility a matcher needs for the joints it uses (0.01–0.9).
     * 0.01 reproduces the behaviour before match-time gating; hands and feet use max(strictness, 0.02).
     */
    strictness: number;
    /** Hide persons whose agreement with the referee was below the floor (quality = 'low'). */
    hideLowQuality: boolean;
};

export const DEFAULT_SEARCH_SETTINGS: SearchSettings = {
    strictness: 0.3,
    hideLowQuality: false,
};

const KEY = 'pose-search-search-settings';

function load(): SearchSettings {
    try {
        return {...DEFAULT_SEARCH_SETTINGS, ...JSON.parse(localStorage.getItem(KEY) || '{}')};
    } catch (e) {
        return {...DEFAULT_SEARCH_SETTINGS};
    }
}

const settings = reactive<SearchSettings>(load());

watch(settings, value => {
    try {
        localStorage.setItem(KEY, JSON.stringify(value));
    } catch (e) {
        // ignore
    }
}, {deep: true});

export function useSearchSettings() {
    return settings;
}
