import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export function pwa() {
    return {
        name: 'flight-tracker-pwa',
        apply: 'build',
        async generateBundle(_, bundle) {
            const icon = await readFile(new URL('../public/airplane-icon.svg', import.meta.url), 'utf8');
            const sizes = [192, 512];
            const icons = sizes.map((size) => ({ src: `icon-${size}.png`, sizes: `${size}x${size}`, type: 'image/png' }));
            const manifest = {
                id: './', start_url: './', scope: './', display: 'standalone',
                name: 'Global Real-Time Flight Tracker', short_name: 'Flight Tracker',
                theme_color: '#0f172a', background_color: '#0f172a', icons,
            };
            const assets = ['./', 'index.html', 'airplane-icon.svg', 'manifest.webmanifest',
                ...icons.map(({ src }) => src), ...Object.keys(bundle)];
            const worker = await readFile(new URL('./service-worker.js', import.meta.url), 'utf8');
            const version = createHash('sha256').update(JSON.stringify([assets, manifest, icon, worker])).digest('hex').slice(0, 16);
            this.emitFile({ type: 'asset', fileName: 'manifest.webmanifest', source: JSON.stringify(manifest) });
            this.emitFile({
                type: 'asset', fileName: 'sw.js',
                source: `const VERSION = ${JSON.stringify(version)};\nconst ASSETS = ${JSON.stringify(assets)};\n${worker}`,
            });
        },
    };
}
