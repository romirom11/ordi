#!/usr/bin/env node
/**
 * Draws every raster of the ordi mark from its one source,
 * apps/web/src/assets/ordi-mark.svg: the desktop icons (macOS, Windows, Linux),
 * the tray images and docs/images/logo.png. The web app uses the SVG itself.
 *
 *   node scripts/gen-icons.mjs
 *
 * The outputs are committed, so neither CI nor the desktop bundler runs this.
 * Chromium does the drawing – the one the e2e suite installs (`pnpm --filter
 * @ordi/web exec playwright install chromium`).
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ICONS = join(ROOT, 'apps/desktop/src-tauri/icons');
const { chromium } = createRequire(join(ROOT, 'apps/web/package.json'))('@playwright/test');

const MARK = readFileSync(join(ROOT, 'apps/web/src/assets/ordi-mark.svg'), 'utf8').trim();
const pick = (re) => {
  const m = MARK.match(re);
  if (!m) throw new Error(`ordi-mark.svg no longer has ${re}; update gen-icons.mjs`);
  return m;
};
const RING = pick(/<path d="M([\d.]+) ([\d.]+)A([\d.]+) [\d.]+ 0 1 1 ([\d.]+) ([\d.]+)"[^>]*stroke="([^"]+)" stroke-width="([\d.]+)"[^>]*\/>/);
const DOT = pick(/<circle cx="([\d.]+)" cy="([\d.]+)" r="([\d.]+)" fill="([^"]+)"\/>/);
const C = 16; // the ring's centre, and the middle of the 32×32 grid
const R = Number(RING[3]);

// ── Small sizes ──
// Below about 24 px the gap between the ring and the dot closes, so there each
// end of the ring steps back by this many degrees. Nothing else changes.
const SMALL_GAP = 9;
const turned = (x, y, degrees) => {
  const a = Math.atan2(y - C, x - C) + (degrees * Math.PI) / 180;
  return `${(C + R * Math.cos(a)).toFixed(3)} ${(C + R * Math.sin(a)).toFixed(3)}`;
};
const openRing = (colour) =>
  `<path d="M${turned(+RING[1], +RING[2], SMALL_GAP)}A${R} ${R} 0 1 1 ${turned(+RING[4], +RING[5], -SMALL_GAP)}" fill="none" stroke="${colour}" stroke-width="${RING[7]}" stroke-linecap="round"/>`;
const dot = (colour) => `<circle cx="${DOT[1]}" cy="${DOT[2]}" r="${DOT[3]}" fill="${colour}"/>`;
const svg = (viewBox, body) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}">${body}</svg>`;

/** The mark's background with another ring on it, enlarged to fill the tile. */
const onTile = (body) =>
  MARK.replace(RING[0], '').replace(DOT[0], '')
    .replace('</svg>', `<g transform="translate(${C} ${C}) scale(1.3) translate(-${C} -${C})">${body}</g></svg>`);
const SMALL = onTile(openRing(RING[6]) + dot(DOT[4]));

// ── The tray: always the mark, so the app can be told apart in the bar ──
// What waits in the Inbox is said beside the picture, not by changing its
// shape. macOS writes the number next to the icon (the tray title), so it has
// one picture. Windows and Linux have no such number: there the dot is the
// mark's own colour while something waits and the ring's colour otherwise.
const TRAY_BOX = '5 5 22 22';
const TRAY = {
  // macOS: black and transparency; the system picks the colour.
  'tray-template.png': [36, svg(TRAY_BOX, openRing('#000') + dot('#000'))],
  // Windows and Linux: on the mark's own background, for light and dark bars.
  'tray.png': [32, onTile(openRing(RING[6]) + dot(RING[6]))],
  'tray-waiting.png': [32, SMALL],
};

// ── macOS ──
// Apple's grid: an 824 px tile on a 1024 px canvas with a soft shadow under it.
// The mark's tile is 31.5 of its 32 units wide.
const macIcon = () => {
  const side = (824 / 31.5) * 32;
  const at = (1024 - side) / 2;
  const nested = MARK.replace('<svg ', `<svg x="${at}" y="${at}" width="${side}" height="${side}" `);
  return svg('0 0 1024 1024',
    `<defs><filter id="shadow" filterUnits="userSpaceOnUse" x="0" y="0" width="1024" height="1024"><feDropShadow dx="0" dy="10" stdDeviation="10" flood-opacity=".3"/></filter></defs><g filter="url(#shadow)">${nested}</g>`);
};
const MAC = macIcon();

// ── Drawing ──
const browser = await chromium.launch();
const page = await browser.newPage();
/** Draw at exactly this many pixels, antialiased, on transparency. */
async function png(size, source) {
  const url = await page.evaluate(async ([s, text]) => {
    const image = new Image();
    // Sized in the markup too: without it the browser scales a 150 px bitmap.
    image.src = `data:image/svg+xml,${encodeURIComponent(text.replace('<svg ', `<svg width="${s}" height="${s}" `))}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = s;
    canvas.getContext('2d').drawImage(image, 0, 0, s, s);
    return canvas.toDataURL('image/png');
  }, [size, source]);
  return Buffer.from(url.split(',')[1], 'base64');
}
/** Windows and Linux: edge to edge, with the small drawing where it is needed. */
const plain = (size) => png(size, size <= 24 ? SMALL : MARK);

// ── ICO (PNG-compressed entries) ──
async function ico(sizes) {
  const images = [];
  for (const s of sizes) images.push({ s, data: await plain(s) });
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2); // type icon
  header.writeUInt16LE(images.length, 4);
  let offset = 6 + 16 * images.length;
  const entries = images.map(({ s, data }) => {
    const e = Buffer.alloc(16);
    e[0] = e[1] = s >= 256 ? 0 : s;
    e.writeUInt16LE(1, 4);
    e.writeUInt16LE(32, 6);
    e.writeUInt32LE(data.length, 8);
    e.writeUInt32LE(offset, 12);
    offset += data.length;
    return e;
  });
  return Buffer.concat([header, ...entries, ...images.map((i) => i.data)]);
}

// ── ICNS (PNG payload chunks) ──
// No 16 and 32 px at 1x: their chunk types do not take PNG, and macOS scales
// the retina ones down for them.
async function icns() {
  const types = [
    ['ic11', 32], ['ic12', 64], ['ic07', 128], ['ic13', 256], ['ic08', 256], ['ic14', 512],
    ['ic09', 512], ['ic10', 1024],
  ];
  const chunks = [];
  for (const [type, size] of types) {
    const data = await png(size, MAC);
    const head = Buffer.alloc(8);
    head.write(type, 0, 'latin1');
    head.writeUInt32BE(data.length + 8, 4);
    chunks.push(head, data);
  }
  const head = Buffer.alloc(8);
  head.write('icns', 0, 'latin1');
  head.writeUInt32BE(chunks.reduce((n, c) => n + c.length, 8), 4);
  return Buffer.concat([head, ...chunks]);
}

const write = (path, data) => writeFileSync(path, data);
write(join(ICONS, '32x32.png'), await plain(32));
write(join(ICONS, '128x128.png'), await plain(128));
write(join(ICONS, '128x128@2x.png'), await plain(256));
write(join(ICONS, 'icon.png'), await plain(512));
// The first entry is the one Tauri gives the window itself.
write(join(ICONS, 'icon.ico'), await ico([32, 16, 20, 24, 40, 48, 64, 256]));
write(join(ICONS, 'icon.icns'), await icns());
for (const [name, [size, source]] of Object.entries(TRAY)) write(join(ICONS, name), await png(size, source));
write(join(ROOT, 'docs/images/logo.png'), await plain(512));
await browser.close();
console.log('✓ icons written from ordi-mark.svg');
