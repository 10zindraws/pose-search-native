import {execFile} from 'child_process';

let cached: Promise<string[]> | null = null;

/** Names of the display adapters (Windows only; empty elsewhere). Used for the engine-info report. */
export function gpuNames(): Promise<string[]> {
    if (!cached) {
        cached = new Promise(resolve => {
            if (process.platform !== 'win32') return resolve([]);
            execFile('powershell.exe', [
                '-NoProfile', '-NonInteractive', '-Command',
                'Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name',
            ], {timeout: 10000, windowsHide: true}, (err, stdout) => {
                if (err) return resolve([]);
                resolve(stdout.split(/\r?\n/).map(s => s.trim()).filter(Boolean));
            });
        });
    }
    return cached;
}
