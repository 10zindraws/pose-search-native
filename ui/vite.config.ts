import vue from '@vitejs/plugin-vue';
import {resolve} from 'path';
import {defineConfig} from 'vite';
import string from 'vite-plugin-string';

export default defineConfig({
    plugins: [
        vue(),
        string({
            include: [
                '**/*.vert',
                '**/*.frag',
                '**/*.obj',
            ],
            compress: false,
        }),
    ],
    build: {
        outDir: '../server/public',
        rollupOptions: {
            input: {
                main: resolve(__dirname, 'index.html'),
                // Developer page for the golden evaluation set (needs the server's /golden endpoints).
                golden: resolve(__dirname, 'golden.html'),
            },
        },
    },
    server: {
        host: '0.0.0.0',
        port: 1141,
        https: false,
        proxy: {
        },
        cors: true
      }
});
