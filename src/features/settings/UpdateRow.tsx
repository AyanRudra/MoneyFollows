// Settings › About: the version this device runs, and a way to get the newest one without
// waiting for (or having missed) the update toast.

import type { ReactNode } from 'react';
import { ArrowCircleUp, ArrowsClockwise, CheckCircle, WarningCircle } from '@phosphor-icons/react';
import { haptic } from '@/lib/haptics';
import { applyUpdate, checkForUpdate, useUpdate, versionLabel, type UpdateStatus } from '@/lib/update';
import { Row } from '@/ui/List';
import { Spinner } from '@/ui/Spinner';

const BUSY: Partial<Record<UpdateStatus, string>> = {
  checking: 'Checking…',
  downloading: 'Downloading…',
  installing: 'Restarting…',
};

function Busy({ word }: { word: string }) {
  return (
    <span className="inline-flex items-center gap-1.5">
      <Spinner className="size-4" />
      {word}
    </span>
  );
}

export function UpdateRow() {
  const status = useUpdate((s) => s.status);
  const busy = BUSY[status];

  let icon: ReactNode = <ArrowsClockwise size={18} weight="bold" aria-hidden />;
  let detail: ReactNode = busy ? <Busy word={busy} /> : undefined;
  if (status === 'ready' || status === 'installing') icon = <ArrowCircleUp size={18} weight="fill" className="text-tint" aria-hidden />;
  if (status === 'ready') detail = <span className="font-medium text-tint">Install</span>;
  if (status === 'current') {
    icon = <CheckCircle size={18} weight="fill" className="text-good" aria-hidden />;
    detail = 'Up to date';
  }
  if (status === 'offline' || status === 'failed') {
    icon = <WarningCircle size={18} weight="fill" aria-hidden />;
    detail = status === 'offline' ? 'Offline' : 'Couldn’t check';
  }
  if (status === 'unsupported') detail = 'Reload';

  const waiting = status === 'ready' || status === 'installing';

  const onClick = () => {
    if (busy) return;
    haptic('tick');
    if (status === 'ready') applyUpdate();
    else if (status === 'unsupported') location.reload();
    else void checkForUpdate();
  };

  return (
    <Row
      icon={icon}
      title={waiting ? 'Update Money Follows' : 'Check for updates'}
      tone={waiting ? 'tint' : 'default'}
      subtitle={waiting ? 'A new version is ready. The app restarts to finish.' : versionLabel()}
      detail={detail === undefined ? undefined : <span aria-live="polite">{detail}</span>}
      onClick={onClick}
    />
  );
}
