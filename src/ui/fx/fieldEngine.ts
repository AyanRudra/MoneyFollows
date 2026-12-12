// The living field: the slow light behind every screen.
//
// One engine draws it into a small canvas per screen (about 160px on the long side; the browser
// stretches it smoothly, and soft colour needs no more), so it costs almost nothing. Five clouds of
// warm tones (ivory, linen, sand, honey, blush, stone: white-beige in light mode, a warm glow on
// near-black in dark) drift on long loops that never line up, breathing a little. The field:
// - shifts its tones a touch with the section, easing over about a second;
// - rises a little as the screen scrolls (parallax, at most a fifth of the screen);
// - leans toward the pointer on the Mac, where a soft light follows it behind the cards (white in
//   light mode, warm honey in dark);
// - answers money moving: a ring spreads from where a record lands (in its category's colour, green
//   for income), and a glow comes down from the top when something arrives from another device or
//   a shared group. Both stir the field for a moment.
//
// Idle, it draws about 24 times a second (the drift is slow, so steps stay under a pixel); while
// something moves it follows the display. It stops when the app is hidden.
//
// Contrast: every colour comes from a token and is drawn with normal blending, so each pixel lies
// between the canvas colour and the palette's colours. `guard()` keeps every palette colour inside
// the band where any text on the field stays at AA (ink-3, tint links, green income, amber warnings
// are the dimmest): in light mode no darker than L 0.855, in dark mode no lighter than L 0.021.
// Blending happens in gamma-encoded sRGB, which can dip a light blend up to about 0.007 below its
// parts, so light colours are held at 0.865. (Dark blends only get darker.) It moves lightness in
// OKLCH and keeps as much chroma as the screen can show, so colours stay luminous, not washed out.
// tests/field-guard.test.ts checks single colours and blends.
//
// Reduce Motion, or Settings → Appearance → Moving background off: one still frame, no pulses.
// Increase Contrast, Reduce Transparency or forced colours: no field at all (CSS hides the canvas).

import type { ColorName } from '@core/types.ts';
import { onPulse, type Pulse } from '@/lib/pulse';
import { usePrefs } from '@/lib/prefs';

export type Scene = 'home' | 'activity' | 'plan' | 'insights' | 'people' | 'accounts' | 'settings' | 'welcome';

type RGB = [number, number, number];

/** The field's warm tones (`--field-*` in index.css): white-beige in light, warm near-black in dark. */
type Tone = 'ivory' | 'linen' | 'sand' | 'honey' | 'blush' | 'stone';

/** Four tones per section. They differ only a little, so a tab switch warms or cools the light a
 * touch rather than changing colour. */
const SCENES: Record<Scene, [Tone, Tone, Tone, Tone]> = {
  home: ['ivory', 'sand', 'linen', 'honey'],
  activity: ['ivory', 'stone', 'linen', 'sand'],
  plan: ['honey', 'ivory', 'sand', 'linen'],
  insights: ['blush', 'ivory', 'sand', 'stone'],
  people: ['blush', 'honey', 'ivory', 'sand'],
  accounts: ['stone', 'ivory', 'sand', 'linen'],
  settings: ['stone', 'linen', 'ivory', 'sand'],
  welcome: ['ivory', 'honey', 'blush', 'sand'],
};

interface Cloud {
  /** Home position, as a fraction of the width and height. */
  x: number;
  y: number;
  /** Radius as a fraction of the long side. */
  r: number;
  slot: number;
  /** Peak opacity. */
  a: number;
  /** Drift amplitude (fraction of width / height) and period in seconds. */
  ax: number;
  ay: number;
  tx: number;
  ty: number;
  /** Phases, so no two clouds move together. */
  px: number;
  py: number;
}

// Two clouds hold the top (behind the title and the hero), two the sides, one rises from under the
// tab bar. Periods are coprime-ish, so the pattern takes minutes to repeat.
const CLOUDS: Cloud[] = [
  { x: 0.14, y: 0.03, r: 0.5, slot: 0, a: 0.95, ax: 0.1, ay: 0.05, tx: 37, ty: 29, px: 0.4, py: 1.9 },
  { x: 0.9, y: 0.1, r: 0.46, slot: 1, a: 0.95, ax: 0.09, ay: 0.06, tx: 31, ty: 43, px: 2.3, py: 0.7 },
  { x: 0.04, y: 0.56, r: 0.4, slot: 2, a: 0.8, ax: 0.12, ay: 0.07, tx: 47, ty: 34, px: 4.1, py: 3.2 },
  { x: 0.97, y: 0.74, r: 0.44, slot: 3, a: 0.8, ax: 0.1, ay: 0.08, tx: 41, ty: 53, px: 1.2, py: 5 },
  { x: 0.42, y: 1.04, r: 0.42, slot: 1, a: 0.75, ax: 0.16, ay: 0.04, tx: 59, ty: 38, px: 3.4, py: 2.6 },
];

const TAU = Math.PI * 2;
/** The buffer's long side in px. */
const RES = 160;
/** Idle frame gap: the drift is slow enough that 24fps steps stay under a pixel. */
const IDLE_MS = 1000 / 24;
/** The contrast band (see the header). */
const LIGHT_MIN = 0.865;
/** Most chroma (OKLCH) a field colour keeps: luminous, never neon. */
const LIGHT_CHROMA = 0.06;
const DARK_CHROMA = 0.14;
const DARK_MAX = 0.021;

interface Entry {
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  /** 1 on tab roots, lower on detail screens. */
  intensity: number;
  /** True while this canvas's screen is the one on top. */
  active: () => boolean;
  /** The scroll offset the field was last drawn at (held while the screen is underneath). */
  scroll: number;
  shown: boolean;
  checkedAt: number;
}

interface Ring {
  kind: 'land' | 'arrive';
  /** Fraction of the viewport. */
  x: number;
  y: number;
  rgb: RGB;
  t0: number;
  dur: number;
}

const entries = new Set<Entry>();
let started = false;
let scene: Scene = 'home';
let dark = false;
let bg: RGB = [242, 242, 247];
let target: RGB[] = [];
let current: RGB[] = [];
/** The pointer's light: white on the light canvas, a warm honey glow on the dark one. */
let light: RGB = [255, 255, 255];
/** An arrival's glow: the tint, softened. */
let arrival: RGB = [200, 230, 225];
let W = 0;
let H = 0;
let raf = 0;
let last = 0;
/** Seconds of drift; starts deep into the loops so the first frame is already a composition. */
let clock = 140;
let energy = 0;
const rings: Ring[] = [];
const pointer = { x: 0.5, y: 0.3, tx: 0.5, ty: 0.3, on: 0, want: 0 };
let reduceQuery: MediaQueryList | null = null;
let fineQuery: MediaQueryList | null = null;

// ─── colour ────────────────────────────────────────────────────────────────

let probe: HTMLSpanElement | null = null;
let probeCtx: CanvasRenderingContext2D | null = null;

/** A CSS colour expression (tokens, light-dark()) as sRGB bytes, resolved for the current theme. */
function resolve(expr: string, c?: ColorName): RGB {
  if (!probe) {
    probe = document.createElement('span');
    probe.setAttribute('aria-hidden', 'true');
    probe.style.cssText = 'position:absolute;width:0;height:0;overflow:hidden;visibility:hidden;pointer-events:none';
    document.body.appendChild(probe);
    const cv = document.createElement('canvas');
    cv.width = cv.height = 1;
    probeCtx = cv.getContext('2d', { willReadFrequently: true });
  }
  if (c) probe.dataset.c = c;
  else delete probe.dataset.c;
  probe.style.color = expr;
  const css = getComputedStyle(probe).color;
  if (!probeCtx) return [128, 128, 128];
  probeCtx.clearRect(0, 0, 1, 1);
  probeCtx.fillStyle = '#808080';
  probeCtx.fillStyle = css;
  probeCtx.fillRect(0, 0, 1, 1);
  const d = probeCtx.getImageData(0, 0, 1, 1).data;
  return [d[0]!, d[1]!, d[2]!];
}

const mix = (a: RGB, b: RGB, t: number): RGB => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

function lin(v: number): number {
  const s = v / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function luminance([r, g, b]: RGB): number {
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

// sRGB ↔ OKLab (Björn Ottosson), for moving lightness without losing colour.
function toOklab([r, g, b]: RGB): [number, number, number] {
  const lr = lin(r);
  const lg = lin(g);
  const lb = lin(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
function fromOklab(L: number, a: number, b: number): [number, number, number] {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  const enc = (v: number) => 255 * (v <= 0.0031308 ? 12.92 * v : 1.055 * Math.sign(v) * Math.abs(v) ** (1 / 2.4) - 0.055);
  return [enc(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s), enc(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s), enc(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)];
}
/** The colour at OKLCH lightness `L`, hue `h`, with as much of `C` as fits in sRGB. */
function atLightness(L: number, C: number, h: number): RGB {
  let c = C;
  for (let i = 0; i < 24; i++) {
    const [r, g, b] = fromOklab(L, c * Math.cos(h), c * Math.sin(h));
    if (r > -0.5 && r < 255.5 && g > -0.5 && g < 255.5 && b > -0.5 && b < 255.5) return [clamp(r), clamp(g), clamp(b)];
    c *= 0.88;
  }
  const [r, g, b] = fromOklab(L, 0, 0);
  return [clamp(r), clamp(g), clamp(b)];
}
const clamp = (v: number) => Math.min(255, Math.max(0, v));

/** Bring a colour into the contrast band (see the header): same hue, lightness moved just far enough,
 * chroma capped so the field glows rather than shouts. */
export function guard(c: RGB, isDark: boolean): RGB {
  const ok = (x: RGB) => (isDark ? luminance(x) <= DARK_MAX : luminance(x) >= LIGHT_MIN);
  const [L, a, b] = toOklab(c);
  const h = Math.atan2(b, a);
  const C = Math.min(Math.hypot(a, b), isDark ? DARK_CHROMA : LIGHT_CHROMA);
  const here = atLightness(L, C, h);
  if (ok(here)) return here;
  // Light: the least lightness that passes; dark: the most.
  let lo = isDark ? 0 : L;
  let hi = isDark ? L : 1;
  for (let i = 0; i < 20; i++) {
    const m = (lo + hi) / 2;
    const pass = ok(atLightness(m, C, h));
    if (isDark ? pass : !pass) lo = m;
    else hi = m;
  }
  return atLightness(isDark ? lo : hi, C, h);
}

function toneColour(tone: Tone): RGB {
  return resolve(`var(--field-${tone})`);
}

/** Re-read the theme and tint; `snap` skips the ease (a light/dark flip changes the canvas at once). */
function readTheme(snap: boolean) {
  bg = resolve('var(--color-bg)');
  dark = luminance(bg) < 0.2;
  const tint = resolve('var(--color-tint-fill)');
  light = dark ? guard(toneColour('honey'), true) : [255, 255, 255];
  arrival = guard(tint, dark);
  target = SCENES[scene].map((n) => guard(toneColour(n), dark));
  if (snap || current.length !== target.length) current = target.map((c) => [...c] as RGB);
}

function ringColour(p: Extract<Pulse, { kind: 'land' }>): RGB {
  return guard(p.income ? resolve('var(--color-good)') : resolve('var(--c)', p.color), dark);
}

// ─── drawing ───────────────────────────────────────────────────────────────

function cloud(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, [R, G, B]: RGB, a: number) {
  if (a <= 0.003 || r <= 0) return;
  const g = ctx.createRadialGradient(x, y, 0, x, y, r);
  const rgb = `${R | 0},${G | 0},${B | 0}`;
  // A soft, roughly gaussian falloff.
  g.addColorStop(0, `rgba(${rgb},${a})`);
  g.addColorStop(0.38, `rgba(${rgb},${a * 0.74})`);
  g.addColorStop(0.72, `rgba(${rgb},${a * 0.24})`);
  g.addColorStop(1, `rgba(${rgb},0)`);
  ctx.fillStyle = g;
  ctx.fillRect(x - r, y - r, r * 2, r * 2);
}

function paint(e: Entry, now: number) {
  const { ctx } = e;
  const w = W;
  const h = H;
  const S = Math.max(w, h);
  ctx.globalCompositeOperation = 'source-over';
  ctx.clearRect(0, 0, w, h);
  const k = e.intensity;
  const vh = window.innerHeight || 1;
  const rise = (Math.min(Math.max(e.scroll, 0), 1.5 * vh) * 0.14 * h) / vh;
  const lean = 0.05 * pointer.on;

  for (const c of CLOUDS) {
    const sx = TAU / c.tx;
    const sy = TAU / c.ty;
    const x = (c.x + c.ax * Math.sin(clock * sx + c.px) + c.ax * 0.35 * Math.sin(clock * sx * 2.17 + c.py) + (pointer.x - 0.5) * lean) * w;
    const y = (c.y + c.ay * Math.sin(clock * sy + c.py) + (pointer.y - 0.5) * lean) * h - rise;
    const r = c.r * S * (1 + 0.09 * Math.sin((clock * sy) / 1.3 + c.px));
    cloud(ctx, x, y, r, current[c.slot] ?? bg, c.a * k);
  }

  if (pointer.on > 0.005) cloud(ctx, pointer.x * w, pointer.y * h, 0.3 * S, light, 0.75 * pointer.on * k);

  for (const ring of rings) {
    const p = Math.min(1, (now - ring.t0) / ring.dur);
    const ease = 1 - (1 - p) ** 3;
    if (ring.kind === 'land') {
      const R = (0.05 + 0.85 * ease) * S;
      const th = 0.24 * S;
      const a = 0.9 * (1 - p) ** 1.6 * k;
      const g = ctx.createRadialGradient(ring.x * w, ring.y * h, Math.max(0, R - th), ring.x * w, ring.y * h, R);
      const rgb = `${ring.rgb[0] | 0},${ring.rgb[1] | 0},${ring.rgb[2] | 0}`;
      g.addColorStop(0, `rgba(${rgb},0)`);
      g.addColorStop(0.55, `rgba(${rgb},${a})`);
      g.addColorStop(1, `rgba(${rgb},0)`);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, w, h);
      cloud(ctx, ring.x * w, ring.y * h, 0.24 * S * (0.6 + 0.4 * ease), ring.rgb, 0.8 * (1 - p) ** 2.2 * k);
    } else {
      // Comes down from the top edge, swells, then settles back into the field.
      const a = (p < 0.22 ? p / 0.22 : (1 - p) / 0.78) * 0.95 * k;
      cloud(ctx, 0.5 * w, (-0.06 + 0.12 * ease) * h, (0.5 + 0.25 * ease) * S, ring.rgb, a);
    }
  }
}

// ─── the loop ──────────────────────────────────────────────────────────────

const moving = () => usePrefs.getState().movingBackground && !(reduceQuery?.matches ?? false);

function refreshShown(e: Entry, now: number) {
  if (now - e.checkedAt < 300) return;
  e.checkedAt = now;
  const el = e.canvas as HTMLCanvasElement & { checkVisibility?: (o?: Record<string, boolean>) => boolean };
  e.shown = el.isConnected && (el.checkVisibility ? el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true }) : true);
}

function drawAll(now: number, force = false) {
  for (const e of entries) {
    refreshShown(e, force ? -1e9 : now);
    if (!e.shown) continue;
    if (e.active()) e.scroll = window.scrollY;
    paint(e, now);
  }
}

function step(dt: number, now: number) {
  energy *= Math.exp(-dt / 1.4);
  clock += dt * (1 + 1.8 * energy);
  const f = 1 - Math.exp(-dt / 0.35);
  for (let i = 0; i < current.length; i++) current[i] = mix(current[i]!, target[i]!, f);
  const pf = 1 - Math.exp(-dt / 0.22);
  pointer.x += (pointer.tx - pointer.x) * pf;
  pointer.y += (pointer.ty - pointer.y) * pf;
  pointer.on += (pointer.want - pointer.on) * (1 - Math.exp(-dt / 0.45));
  for (let i = rings.length - 1; i >= 0; i--) if (now - rings[i]!.t0 >= rings[i]!.dur) rings.splice(i, 1);
}

function settling(): boolean {
  if (rings.length || energy > 0.02 || Math.abs(pointer.on - pointer.want) > 0.01) return true;
  if (Math.abs(pointer.x - pointer.tx) > 0.002 || Math.abs(pointer.y - pointer.ty) > 0.002) return true;
  for (let i = 0; i < current.length; i++) {
    const a = current[i]!;
    const b = target[i]!;
    if (Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]) > 1.5) return true;
  }
  for (const e of entries) if (e.shown && e.active() && Math.abs(e.scroll - window.scrollY) > 0.5) return true;
  return false;
}

function tick(now: number) {
  raf = 0;
  if (!entries.size || document.hidden || !moving()) return;
  raf = requestAnimationFrame(tick);
  if (now - last < (settling() ? 0 : IDLE_MS) - 2) return;
  const dt = Math.min(0.1, Math.max(0, (now - last) / 1000));
  last = now;
  step(dt, now);
  drawAll(now);
}

function wake() {
  if (raf || !entries.size || document.hidden) return;
  if (!moving()) {
    // A still frame: colours settle at once.
    current = target.map((c) => [...c] as RGB);
    drawAll(performance.now(), true);
    return;
  }
  last = performance.now();
  raf = requestAnimationFrame(tick);
}

function redrawStill() {
  if (moving()) wake();
  else {
    current = target.map((c) => [...c] as RGB);
    drawAll(performance.now(), true);
  }
}

function size() {
  const vw = window.innerWidth || 1;
  const vh = window.innerHeight || 1;
  const k = RES / Math.max(vw, vh);
  const w = Math.max(8, Math.round(vw * k));
  const h = Math.max(8, Math.round(vh * k));
  if (w === W && h === H) return false;
  W = w;
  H = h;
  for (const e of entries) {
    e.canvas.width = W;
    e.canvas.height = H;
  }
  return true;
}

function start() {
  if (started) return;
  started = true;
  reduceQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  fineQuery = window.matchMedia('(hover: hover) and (pointer: fine)');
  size();
  readTheme(true);

  window.addEventListener('resize', () => {
    if (size()) redrawStill();
  });
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) wake();
  });
  reduceQuery.addEventListener('change', redrawStill);
  const scheme = window.matchMedia('(prefers-color-scheme: dark)');
  scheme.addEventListener('change', () => {
    readTheme(true);
    redrawStill();
  });
  // Settings → Appearance changes the theme (data-theme) and the tint (data-tint) on <html>.
  new MutationObserver(() => {
    const wasDark = dark;
    readTheme(false);
    if (dark !== wasDark) readTheme(true);
    redrawStill();
  }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'data-tint'] });
  usePrefs.subscribe((s, prev) => {
    if (s.movingBackground !== prev.movingBackground) redrawStill();
  });

  // The Mac: a soft light follows the pointer behind the cards.
  window.addEventListener(
    'pointermove',
    (ev) => {
      if (ev.pointerType !== 'mouse' || !fineQuery?.matches) return;
      pointer.tx = ev.clientX / (window.innerWidth || 1);
      pointer.ty = ev.clientY / (window.innerHeight || 1);
      if (pointer.want === 0) {
        pointer.x = pointer.tx;
        pointer.y = pointer.ty;
      }
      pointer.want = 1;
      wake();
    },
    { passive: true },
  );
  document.documentElement.addEventListener('mouseleave', () => {
    pointer.want = 0;
    wake();
  });
  window.addEventListener('scroll', wake, { passive: true });

  onPulse((p) => {
    if (!moving() || !entries.size) return;
    const now = performance.now();
    if (p.kind === 'land') {
      rings.push({ kind: 'land', x: p.x / (window.innerWidth || 1), y: p.y / (window.innerHeight || 1), rgb: ringColour(p), t0: now, dur: 1900 });
      energy = Math.min(1, energy + 0.75);
    } else {
      // Several rows arriving together are one arrival.
      if (rings.some((r) => r.kind === 'arrive' && now - r.t0 < 1500)) return;
      rings.push({ kind: 'arrive', x: 0.5, y: 0, rgb: arrival, t0: now, dur: 2200 });
      energy = Math.min(1, energy + 0.4);
    }
    wake();
  });
}

// ─── API ───────────────────────────────────────────────────────────────────

/** Draw the field into this canvas until the returned function is called. */
export function registerField(canvas: HTMLCanvasElement, opts: { intensity: number; active: () => boolean }): () => void {
  const ctx = canvas.getContext('2d', { alpha: true });
  if (!ctx) return () => {};
  start();
  canvas.width = W;
  canvas.height = H;
  const entry: Entry = { canvas, ctx, intensity: opts.intensity, active: opts.active, scroll: opts.active() ? window.scrollY : 0, shown: true, checkedAt: -1e9 };
  entries.add(entry);
  paint(entry, performance.now());
  wake();
  return () => {
    entries.delete(entry);
  };
}

/** Which section's colours the field shows. */
export function setFieldScene(next: Scene) {
  if (next === scene && target.length) return;
  scene = next;
  if (!started) return;
  target = SCENES[scene].map((n) => guard(toneColour(n), dark));
  redrawStill();
}
