// OWNER: PWA/deploy agent. Generates PNG icons into public/ from an original SVG (no Jellyfin artwork).
// Usage: npm run generate-icons
import sharp from 'sharp';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const out = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');
await mkdir(out, { recursive: true });

// `pad` shrinks the glyph inside the canvas (maskable icons need a ~80% safe zone).
// `rounded` draws the squircle tile; maskable/apple icons are full-bleed squares.
function svg({ size = 512, rounded = true, scale = 1 }) {
  const r = rounded ? 112 : 0;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#2a1b6e"/><stop offset="0.55" stop-color="#16407a"/><stop offset="1" stop-color="#0fa3a3"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.28" cy="0.18" r="0.75">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.35"/><stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="glass" x1="0" y1="0" x2="0.4" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.95"/><stop offset="1" stop-color="#d6f7ff" stop-opacity="0.55"/>
    </linearGradient>
    <linearGradient id="rim" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.9"/><stop offset="1" stop-color="#ffffff" stop-opacity="0.15"/>
    </linearGradient>
    <filter id="sh" x="-30%" y="-30%" width="160%" height="160%"><feDropShadow dx="0" dy="14" stdDeviation="16" flood-color="#021018" flood-opacity="0.45"/></filter>
  </defs>
  <rect width="512" height="512" rx="${r}" fill="url(#bg)"/>
  <rect width="512" height="512" rx="${r}" fill="url(#glow)"/>
  <g transform="translate(256 256) scale(${scale}) translate(-256 -256)">
    <path filter="url(#sh)" d="M196 142 C196 124 215 114 230 123 L378 227 C392 237 392 275 378 285 L230 389 C215 398 196 388 196 370 Z"
      transform="translate(2 0)" fill="url(#glass)" stroke="url(#rim)" stroke-width="5" stroke-linejoin="round"/>
    <path d="M214 150 C214 140 224 136 232 141 L340 218 C300 196 250 188 214 200 Z" fill="#fff" fill-opacity="0.35"/>
  </g>
</svg>`;
}

const png = async (name, opts, px) => {
  await sharp(Buffer.from(svg(opts))).resize(px, px).png({ compressionLevel: 9 }).toFile(path.join(out, name));
  console.log('wrote', name);
};

await png('pwa-192x192.png', { rounded: false, scale: 0.92 }, 192);
await png('pwa-512x512.png', { rounded: false, scale: 0.92 }, 512);
await png('pwa-maskable-512x512.png', { rounded: false, scale: 0.72 }, 512);
await png('apple-touch-icon.png', { rounded: false, scale: 0.9 }, 180);
await png('favicon-32x32.png', { rounded: true, scale: 1.05 }, 32);
await writeFile(path.join(out, 'favicon.svg'), svg({ size: 64, rounded: true, scale: 1.05 }));
console.log('wrote favicon.svg');
