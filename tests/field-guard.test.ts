// The living field keeps text on the canvas at AA by holding every colour it draws inside a band
// (src/ui/fx/fieldEngine.ts). These check the guard on every colour the field can be given.
import { describe, expect, it } from 'vitest';
import { guard } from '@/ui/fx/fieldEngine';

type RGB = [number, number, number];
const hex = (h: string): RGB => [0, 2, 4].map((i) => parseInt(h.slice(i + 1, i + 3), 16)) as RGB;
const lin = (v: number) => {
  const s = v / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
};
const lum = ([r, g, b]: RGB) => 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
const contrast = (a: RGB, b: RGB) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
};
/** Hue in degrees, from sRGB (HSV hue is enough to see it didn't turn). */
const hue = ([r, g, b]: RGB) => {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  if (max === min) return null;
  const d = max - min;
  const h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return (h * 60 + 360) % 360;
};

// Light / dark values of the category colours, tint fills and field tones (src/styles/index.css).
const SOURCES: Array<[string, string, string]> = [
  ['red', '#ff3b30', '#ff453a'], ['orange', '#ff9500', '#ff9f0a'], ['yellow', '#ffcc00', '#ffd60a'],
  ['green', '#34c759', '#30d158'], ['mint', '#00c7be', '#63e6e2'], ['teal', '#30b0c7', '#40cbe0'],
  ['cyan', '#32ade6', '#64d2ff'], ['blue', '#007aff', '#0a84ff'], ['indigo', '#5856d6', '#5e5ce6'],
  ['purple', '#af52de', '#bf5af2'], ['pink', '#ff2d55', '#ff375f'], ['brown', '#a2845e', '#ac8e68'],
  ['gray', '#8e8e93', '#98989d'], ['tint mint', '#0b7a75', '#0b7a75'], ['tint blue', '#0a6be0', '#0a6be0'],
  ['tint ink', '#0b0b0f', '#ffffff'], ['good', '#1f7a37', '#32d74b'],
  // The field's own warm tones (--field-*).
  ['ivory', '#fdfaf3', '#1b1713'], ['linen', '#f5ede2', '#221d17'], ['sand', '#efe2cd', '#2b2219'],
  ['honey', '#f4e7c8', '#2c2414'], ['blush', '#f6e6de', '#2a1d19'], ['stone', '#ebe6dc', '#1f1c18'],
];
// Text that may sit on the canvas: ink-2, ink-3, every tint's text colour, good, warn.
const LIGHT_TEXT = ['#55555b', '#6c6c71', '#4f4bd0', '#0062d1', '#0b7570', '#0b0b0f', '#1f7a37', '#a35a00'].map(hex);
const DARK_TEXT = ['#aeaeb2', '#8e8e93', '#ffffff', '#8d8aff', '#4da3ff', '#4fd8cc', '#32d74b', '#ffb340'].map(hex);

describe('living field colours', () => {
  for (const [name, light, dark] of SOURCES) {
    it(`${name}: inside the band in both schemes, same hue`, () => {
      const l = guard(hex(light), false);
      const d = guard(hex(dark), true);
      expect(lum(l)).toBeGreaterThanOrEqual(0.865 - 1e-3);
      expect(lum(d)).toBeLessThanOrEqual(0.021 + 1e-4);
      for (const t of LIGHT_TEXT) expect(contrast(t, l)).toBeGreaterThanOrEqual(4.5);
      for (const t of DARK_TEXT) expect(contrast(t, d)).toBeGreaterThanOrEqual(4.5);
      const h0 = hue(hex(light));
      const h1 = hue(l);
      if (h0 !== null && h1 !== null && name !== 'gray') {
        const turn = Math.min(Math.abs(h0 - h1), 360 - Math.abs(h0 - h1));
        expect(turn).toBeLessThan(30);
      }
    });
  }

  // The canvas blends in gamma-encoded sRGB, so a blend can be a little darker than its parts in
  // light mode. Every mix of guarded colours, white (the pointer light) and the canvas must still pass.
  it('blends of field colours stay in the band', () => {
    const light = SOURCES.map(([, l]) => guard(hex(l), false)).concat([[255, 255, 255], hex('#f6f2eb')]);
    const dark = SOURCES.map(([, , d]) => guard(hex(d), true)).concat([hex('#0d0b09')]);
    let seed = 7;
    const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const blend = (pool: RGB[]) => {
      const k = 2 + Math.floor(rand() * 4);
      const w = Array.from({ length: k }, rand);
      const sum = w.reduce((a, b) => a + b, 0);
      const cs = w.map(() => pool[Math.floor(rand() * pool.length)]!);
      return [0, 1, 2].map((ch) => cs.reduce((acc, c, i) => acc + (c[ch]! * w[i]!) / sum, 0)) as RGB;
    };
    let lightWorst = 1;
    let darkWorst = 0;
    for (let n = 0; n < 40000; n++) {
      lightWorst = Math.min(lightWorst, lum(blend(light)));
      darkWorst = Math.max(darkWorst, lum(blend(dark)));
    }
    expect(lightWorst).toBeGreaterThanOrEqual(0.855);
    expect(darkWorst).toBeLessThanOrEqual(0.021 + 1e-4);
  });

  it('keeps colour: a vivid source stays visibly coloured, not grey', () => {
    for (const name of ['mint', 'cyan', 'yellow', 'orange', 'pink']) {
      const [, light, dark] = SOURCES.find((s) => s[0] === name)!;
      const l = guard(hex(light), false);
      const d = guard(hex(dark), true);
      expect(Math.max(...l) - Math.min(...l)).toBeGreaterThan(18);
      expect(Math.max(...d) - Math.min(...d)).toBeGreaterThan(18);
    }
  });
});
