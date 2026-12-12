// Moments when money moves, announced for the living field (src/ui/fx/fieldEngine.ts) to answer. The data
// layer and the record flight call pulse(); nothing here touches the DOM, so sync code can use it.

import type { ColorName } from '@core/types.ts';

export type Pulse =
  /** A record landed at this point (viewport px), in its category's colour, or green for income. */
  | { kind: 'land'; x: number; y: number; color: ColorName; income?: boolean }
  /** Something arrived from elsewhere: another device, or a shared group. */
  | { kind: 'arrive' };

type Listener = (p: Pulse) => void;
const listeners = new Set<Listener>();

export function pulse(p: Pulse) {
  for (const fn of listeners) fn(p);
}

export function onPulse(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
