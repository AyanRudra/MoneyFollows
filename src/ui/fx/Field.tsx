// The living field behind a screen (see fieldEngine.ts). Each screen draws its own copy, so a pushed screen
// slides in carrying the light with it, and the one underneath keeps its own.

import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router';
import { usePage } from '@/app/page';
import { MAC_SECTIONS } from '@/app/sections';
import { registerField, setFieldScene, type Scene } from './fieldEngine';

/** The first field of the session fades in as the app opens; later ones are simply there. */
let first = true;

export function Field({ quiet = false, scene }: { quiet?: boolean; scene?: Scene }) {
  const ref = useRef<HTMLCanvasElement>(null);
  const page = usePage();
  const active = useRef(page?.active ?? true);
  active.current = page?.active ?? true;
  const wakeRef = useRef<boolean | null>(null);
  if (wakeRef.current === null) {
    wakeRef.current = first;
    first = false;
  }

  useEffect(() => {
    if (scene) setFieldScene(scene);
  }, [scene]);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    return registerField(canvas, { intensity: quiet ? 0.6 : 1, active: () => active.current });
  }, [quiet]);

  return <canvas ref={ref} aria-hidden className="field" data-wake={wakeRef.current ? '' : undefined} />;
}

const SCENE_ORDER: Scene[] = ['home', 'activity', 'plan', 'insights', 'people', 'accounts', 'settings'];

/** The section on screen picks the field's colours (Accounts and Settings have their own on iPhone too). */
export function useFieldScene() {
  const { pathname } = useLocation();
  useEffect(() => {
    const i = MAC_SECTIONS.findIndex((s) => s.match(pathname));
    setFieldScene(SCENE_ORDER[i] ?? 'home');
  }, [pathname]);
}
