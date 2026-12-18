import {defineComponent, ref, watch} from 'vue';
import PopupDialog from '../components/popup/PopupDialog/PopupDialog.vue';
import {ENGINE_LEGACY, ENGINE_TASKS, resetScanSettings, useScanSettings} from '../scan/settings';
import {request} from '../utils/request';

export default defineComponent({
    components: {PopupDialog},
    props: {
        visible: Boolean,
    },
    emits: ['update:visible'],
    setup(props, ctx) {
        const settings = useScanSettings();
        const engineInfo = ref<any>(null);
        const engineInfoError = ref('');

        async function refreshEngineInfo() {
            engineInfoError.value = '';
            try {
                const res = await request('/pose/engine-info');
                if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
                engineInfo.value = await res.json();
            } catch (e) {
                engineInfoError.value = String(e);
            }
        }

        // Querying engine-info loads the server models, so only do it when the dialog is opened.
        watch(() => props.visible, visible => {
            if (visible) refreshEngineInfo();
        }, {immediate: true});

        return {
            settings,
            engineInfo,
            engineInfoError,
            refreshEngineInfo,
            ENGINE_TASKS,
            ENGINE_LEGACY,
            reset: resetScanSettings,
            close: () => ctx.emit('update:visible', false),
        };
    }
});
