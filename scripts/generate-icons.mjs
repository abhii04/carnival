// Generate PWA PNG icons from the SVG logo sources. The logo is just the
// ferris wheel emoji, embedded as a raster in the SVG so generation renders
// identically on every machine (emoji artwork varies by platform as text).
// Run automatically as part of `npm run build`, so a fresh clone/deploy
// always has icons even though the PNGs are generated artifacts.
import { mkdir } from 'node:fs/promises';
import sharp from 'sharp';

const jobs = [
  ['public/logo.svg', 'public/icons/icon-192.png', 192],
  ['public/logo.svg', 'public/icons/icon-512.png', 512],
  ['public/logo-maskable.svg', 'public/icons/maskable-512.png', 512],
  ['public/logo.svg', 'public/icons/apple-touch-icon.png', 180],
  ['public/logo.svg', 'public/icons/favicon.png', 64],
];

await mkdir('public/icons', { recursive: true });
for (const [src, dest, size] of jobs) {
  await sharp(src, { density: 300 }).resize(size, size).png().toFile(dest);
  console.log(`icon ${dest} (${size}x${size})`);
}
