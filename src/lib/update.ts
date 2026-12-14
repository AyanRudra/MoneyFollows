// App updates. The service worker downloads a new version in the background and waits for the
// go-ahead. The app shows a toast when that happens, and Settings › About shows the same state,
// so a missed toast is never a missed update. "Check for updates" asks the server right away
// instead of waiting for the next launch, which an iPhone home-screen app may not do for days.

import { create } from 'zustand';
import { registerSW } from 'virtual:pwa-register';
import { APP_VERSION } from '@/config';
import { toast } from '@/ui/Toast';

export type UpdateStatus =
  | 'idle' // Nothing checked yet this session.
  | 'checking'
  | 'downloading' // A new version was found and its files are being saved for offline use.
  | 'ready' // Downloaded and waiting: one tap installs it.
  | 'installing'
  | 'current' // Checked: this is the latest version.
  | 'offline'
  | 'failed'
  | 'unsupported'; // No service worker (a plain browser tab in development): a reload is the update.

export const useUpdate = create<{ status: UpdateStatus }>(() => ({ status: 'idle' }));

const set = (status: UpdateStatus) => useUpdate.setState({ status });

let registration: ServiceWorkerRegistration | undefined;
let updateSW: ((reload?: boolean) => Promise<void>) | undefined;
let lastCheck = 0;
let started = false;

/** When the build was made, from vite's `define`; empty in tests. */
export const BUILD_TIME: string = typeof __BUILD_TIME__ === 'string' ? __BUILD_TIME__ : '';

/** "Version 0.1.0 · built 14 Dec, 3:20 pm": enough to tell two builds of one day apart. */
export function versionLabel(): string {
  const built = BUILD_TIME ? new Date(BUILD_TIME) : null;
  if (!built || Number.isNaN(built.getTime())) return `Version ${APP_VERSION}`;
  const when = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' }).format(built);
  return `Version ${APP_VERSION} · built ${when}`;
}

/** Register the service worker. Call once at startup, in production only. */
export function initUpdates() {
  started = true;
  updateSW = registerSW({
    immediate: true,
    onNeedRefresh() {
      set('ready');
      toast('A new version of Money Follows is ready.', { tone: 'info', action: { label: 'Update', run: applyUpdate }, duration: 15000 });
    },
    onRegisteredSW(_url, reg) {
      registration = reg;
      lastCheck = Date.now();
    },
  });

  // A home-screen app can stay open in the background for days. Look for a new version whenever
  // it comes back to the front, at most once an hour; if there is one, the toast above appears.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !registration || navigator.onLine === false) return;
    if (Date.now() - lastCheck < 60 * 60 * 1000) return;
    lastCheck = Date.now();
    registration.update().catch(() => {});
  });
}

/** Ask the server for a newer version now. The result lands in `useUpdate`. */
export async function checkForUpdate(): Promise<void> {
  const { status } = useUpdate.getState();
  if (status === 'checking' || status === 'downloading' || status === 'ready' || status === 'installing') return;
  // A tap that beats the registration callback still finds the worker.
  if (!registration && started) registration = (await navigator.serviceWorker.getRegistration().catch(() => undefined)) ?? undefined;
  if (!registration) return set('unsupported');
  if (navigator.onLine === false) return set('offline');

  set('checking');
  lastCheck = Date.now();
  try {
    await registration.update();
  } catch {
    return set('failed');
  }
  // onNeedRefresh may already have fired while update() was settling.
  if (useUpdate.getState().status !== 'checking') return;

  if (registration.waiting) return set('ready');
  const incoming = registration.installing;
  if (!incoming) return set('current');

  set('downloading');
  incoming.addEventListener('statechange', () => {
    if (useUpdate.getState().status !== 'downloading') return;
    if (incoming.state === 'installed') set('ready');
    else if (incoming.state === 'redundant') set('failed');
  });
}

/** Switch to the downloaded version. The app reloads once the new version takes over. */
export function applyUpdate() {
  if (!registration) {
    location.reload();
    return;
  }
  set('installing');
  // The plugin reloads on its own when it raised the prompt itself; this covers a version that
  // was found by "Check for updates" instead. Two reload calls in one tick are harmless.
  navigator.serviceWorker.addEventListener('controllerchange', () => location.reload(), { once: true });
  if (updateSW) void updateSW(true);
  else registration.waiting?.postMessage({ type: 'SKIP_WAITING' });
}
