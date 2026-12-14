// The in-app updater: the toast and Settings › About share one state, so a missed toast still
// leaves "Update ready" in Settings, and "Check for updates" reports what it found.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Opts = { onNeedRefresh?: () => void; onRegisteredSW?: (url: string, r: ServiceWorkerRegistration) => void };

const pwa = vi.hoisted(() => ({ opts: undefined as Opts | undefined, updateSW: vi.fn(async () => {}) }));
const toasts = vi.hoisted(() => ({ toast: vi.fn() }));

vi.mock('virtual:pwa-register', () => ({
  registerSW: (opts: Opts) => {
    pwa.opts = opts;
    return pwa.updateSW;
  },
}));
vi.mock('@/ui/Toast', () => toasts);

class FakeWorker extends EventTarget {
  state = 'installing';
  postMessage = vi.fn();
  go(state: string) {
    this.state = state;
    this.dispatchEvent(new Event('statechange'));
  }
}

function fakeRegistration(found: 'none' | 'installing' | 'waiting' | 'error') {
  const reg = { installing: null as FakeWorker | null, waiting: null as FakeWorker | null, update: vi.fn() };
  reg.update.mockImplementation(async () => {
    if (found === 'error') throw new Error('network');
    if (found === 'installing') reg.installing = new FakeWorker();
    if (found === 'waiting') reg.waiting = new FakeWorker();
    return reg;
  });
  return reg;
}

const sw = new EventTarget();
const reload = vi.fn();

async function load(found: Parameters<typeof fakeRegistration>[0]) {
  vi.resetModules();
  const mod = await import('@/lib/update');
  mod.initUpdates();
  const reg = fakeRegistration(found);
  pwa.opts!.onRegisteredSW!('/sw.js', reg as unknown as ServiceWorkerRegistration);
  return { ...mod, reg };
}

beforeEach(() => {
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }));
  vi.stubGlobal('navigator', { onLine: true, serviceWorker: Object.assign(sw, { getRegistration: async () => undefined }) });
  vi.stubGlobal('location', { reload });
  pwa.updateSW.mockClear();
  toasts.toast.mockClear();
  reload.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

describe('app updates', () => {
  it('keeps "ready" after the toast, so Settings still offers the update', async () => {
    const { useUpdate } = await load('none');
    pwa.opts!.onNeedRefresh!();
    expect(useUpdate.getState().status).toBe('ready');
    expect(toasts.toast).toHaveBeenCalledOnce();
  });

  it('reports up to date when the server has nothing newer', async () => {
    const { checkForUpdate, useUpdate, reg } = await load('none');
    await checkForUpdate();
    expect(reg.update).toHaveBeenCalledOnce();
    expect(useUpdate.getState().status).toBe('current');
  });

  it('shows the download, then offers the new version once it is saved', async () => {
    const { checkForUpdate, useUpdate, reg } = await load('installing');
    await checkForUpdate();
    expect(useUpdate.getState().status).toBe('downloading');
    reg.installing!.go('installed');
    expect(useUpdate.getState().status).toBe('ready');
  });

  it('finds a version that was already waiting', async () => {
    const { checkForUpdate, useUpdate } = await load('waiting');
    await checkForUpdate();
    expect(useUpdate.getState().status).toBe('ready');
  });

  it('says why a check did not happen', async () => {
    const failed = await load('error');
    await failed.checkForUpdate();
    expect(failed.useUpdate.getState().status).toBe('failed');

    const offline = await load('none');
    (navigator as { onLine: boolean }).onLine = false;
    await offline.checkForUpdate();
    expect(offline.useUpdate.getState().status).toBe('offline');
    expect(offline.reg.update).not.toHaveBeenCalled();
  });

  it('a failed download can be checked again', async () => {
    const { checkForUpdate, useUpdate, reg } = await load('installing');
    await checkForUpdate();
    reg.installing!.go('redundant');
    expect(useUpdate.getState().status).toBe('failed');
  });

  it('installs the waiting version and reloads once it takes over', async () => {
    const { applyUpdate, useUpdate } = await load('waiting');
    pwa.opts!.onNeedRefresh!();
    applyUpdate();
    expect(useUpdate.getState().status).toBe('installing');
    expect(pwa.updateSW).toHaveBeenCalledWith(true);
    expect(reload).not.toHaveBeenCalled();
    sw.dispatchEvent(new Event('controllerchange'));
    expect(reload).toHaveBeenCalled();
  });

  it('labels the version with its build time when there is one', async () => {
    const { versionLabel } = await load('none');
    expect(versionLabel()).toMatch(/^Version \d+\.\d+\.\d+/);
  });
});
