// Renders the Money Follows mark into the app icons in public/icons: a chrome-gold dollar sign on a
// rich black tile. Run with `npm run icons` after changing it. src/app/Brand.tsx shows mark.png.
//
// The dollar sign's outline is DM Serif Display's (SIL Open Font License 1.1), drawn as a path so
// no font is needed. The gold reads as chrome from a sharp dark "horizon" band across its middle,
// a bevel (a light copy above, a dark copy below, peeking out at the edges), a fine diagonal sheen
// and a soft shadow; a faint warm glow sits behind it.

import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';

const OUT = fileURLToPath(new URL('../public/icons/', import.meta.url));

/** The glyph in font units, top-left at the origin. */
const DOLLAR = 'M211 754Q115 754 57.5 720.5Q0 687 0 627Q0 598 17.5 580.5Q35 563 60 563Q85 563 103 578Q121 593 126 632L129 648Q136 694 156.5 714Q177 734 212 734V487L182 476Q97 447 50.5 399.5Q4 352 4 280Q4 200 59.5 147Q115 94 213 90V0H237V90Q325 92 374.5 129.5Q424 167 424 218Q424 248 408.5 264Q393 280 366 280Q343 280 324.5 264Q306 248 298 204L294 181Q288 150 276 134.5Q264 119 237 116V351L255 357Q360 391 402.5 442Q445 493 445 561Q445 614 419.5 655.5Q394 697 347 723Q300 749 236 753V854H212V754ZM110 220Q110 266 135.5 296Q161 326 213 344V115Q189 117 165 129Q141 141 125.5 163.5Q110 186 110 220ZM335 612Q335 567 313 542Q291 517 236 495V733Q282 726 308.5 694Q335 662 335 612Z';
const GW = 445;
const GH = 854;

const S = 1024;
/** The sign fills 64% of the tile's height (inside the maskable safe zone), centred. */
const k = (S * 0.64) / GH;
const gx = (S - GW * k) / 2;
const gy = (S - GH * k) / 2;
const at = (dx, dy) => `translate(${(gx + dx).toFixed(1)} ${(gy + dy).toFixed(1)}) scale(${k.toFixed(4)})`;

const defs = `
  <defs>
    <radialGradient id="tile" cx="0.5" cy="0.18" r="0.95">
      <stop offset="0" stop-color="#2b2723"/>
      <stop offset="0.45" stop-color="#121110"/>
      <stop offset="1" stop-color="#030303"/>
    </radialGradient>
    <radialGradient id="glow" cx="0.5" cy="0.5" r="0.5">
      <stop offset="0" stop-color="#e7b84f" stop-opacity="0.26"/>
      <stop offset="0.55" stop-color="#b98522" stop-opacity="0.08"/>
      <stop offset="1" stop-color="#b98522" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="gloss" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#fff" stop-opacity="0.09"/>
      <stop offset="0.5" stop-color="#fff" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="chrome" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#fff8dd"/>
      <stop offset="0.1" stop-color="#fbe5a0"/>
      <stop offset="0.28" stop-color="#e2b24a"/>
      <stop offset="0.43" stop-color="#a8721b"/>
      <stop offset="0.495" stop-color="#4f3408"/>
      <stop offset="0.51" stop-color="#f0cc6e"/>
      <stop offset="0.58" stop-color="#fff1bd"/>
      <stop offset="0.74" stop-color="#e3b04a"/>
      <stop offset="0.9" stop-color="#b17b22"/>
      <stop offset="1" stop-color="#7d5514"/>
    </linearGradient>
    <linearGradient id="sheen" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0.18" stop-color="#fff" stop-opacity="0"/>
      <stop offset="0.27" stop-color="#fff" stop-opacity="0.38"/>
      <stop offset="0.33" stop-color="#fff" stop-opacity="0"/>
      <stop offset="0.66" stop-color="#fff" stop-opacity="0"/>
      <stop offset="0.71" stop-color="#fff" stop-opacity="0.2"/>
      <stop offset="0.76" stop-color="#fff" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="rim" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#f2cf78" stop-opacity="0.7"/>
      <stop offset="0.5" stop-color="#a87a26" stop-opacity="0.35"/>
      <stop offset="1" stop-color="#6b4a12" stop-opacity="0.55"/>
    </linearGradient>
    <filter id="shadow" x="-0.3" y="-0.3" width="1.6" height="1.6">
      <feGaussianBlur stdDeviation="18"/>
    </filter>
  </defs>`;

const sign = `
  <ellipse cx="${S / 2}" cy="${S / 2}" rx="${S * 0.42}" ry="${S * 0.42}" fill="url(#glow)"/>
  <path d="${DOLLAR}" transform="${at(0, 22)}" fill="#000" opacity="0.75" filter="url(#shadow)"/>
  <path d="${DOLLAR}" transform="${at(0, -5)}" fill="#fff6d8"/>
  <path d="${DOLLAR}" transform="${at(0, 6)}" fill="#3a2605"/>
  <path d="${DOLLAR}" transform="${at(0, 0)}" fill="url(#chrome)"/>
  <path d="${DOLLAR}" transform="${at(0, 0)}" fill="url(#sheen)"/>`;

/** A fine gold rim on the rounded tiles, so the black tile still has an edge on a dark canvas. */
const rim = (rx) => {
  const w = 12;
  return rx ? `<rect x="${w / 2}" y="${w / 2}" width="${S - w}" height="${S - w}" rx="${rx - w / 2}" fill="none" stroke="url(#rim)" stroke-width="${w}"/>` : '';
};

/** `rx` 0 gives a full-bleed square for platforms that apply their own mask (iOS, maskable). */
const mark = (rx) =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${S} ${S}">${defs}<rect width="${S}" height="${S}" rx="${rx}" fill="url(#tile)"/><rect width="${S}" height="${S * 0.5}" rx="${rx}" fill="url(#gloss)"/>${sign}${rim(rx)}</svg>`;

function png(svg, size, name) {
  const image = new Resvg(svg, { fitTo: { mode: 'width', value: size } }).render();
  writeFileSync(OUT + name, image.asPng());
  console.log(`${name.padEnd(24)} ${size}×${size}`);
}

/** iOS-like corner radius for the rounded variants (22.5% of the side). */
const R = S * 0.225;

mkdirSync(OUT, { recursive: true });
writeFileSync(OUT + 'favicon.svg', mark(R) + '\n');
console.log('favicon.svg');

// iOS masks the touch icon itself, so it must be an opaque square.
png(mark(0), 180, 'apple-touch-icon.png');
png(mark(R), 192, 'icon-192.png');
png(mark(R), 512, 'icon-512.png');
// The sign reaches about 37% of the side from the centre, inside the 40% maskable safe zone.
png(mark(0), 512, 'icon-maskable-512.png');
// In-app mark (BrandMark): sharp up to about 85px at 3x.
png(mark(R), 256, 'mark.png');
