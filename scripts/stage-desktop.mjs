// SONORA desktop staging script (packaging only, not a bundler).
// Copies ONLY the maintained web player files into the generated
// desktop/dist directory that Tauri packages. The web root stays
// the single source of truth: never edit desktop/dist by hand.
// Run: node scripts/stage-desktop.mjs
// Tauri runs it via beforeBuildCommand / beforeDevCommand.
import { cp, mkdir, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'desktop', 'dist');
const entries = [
  'index.html',
  'css',
  'js',
  'icons',
  'audio/manifest.json',
  'manifest.webmanifest',
  'sw.js',
];

await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
for (const entry of entries) {
  await cp(join(root, entry), join(out, entry), { recursive: true });
}
console.log(`Staged ${entries.length} entries into desktop/dist`);
