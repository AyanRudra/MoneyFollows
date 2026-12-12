// Signed-out screen: install guide on iPhone, then the login page (sign in or create an account).

import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { motion } from 'motion/react';
import { Export, PlusSquare } from '@phosphor-icons/react';
import { createAccount, isFirstRun, signIn } from '@/data/auth';
import { parseInviteCode } from '@core/invites.ts';
import { isIOS, isStandalone } from '@/lib/platform';
import { BrandMark } from '@/app/Brand';
import { TextField } from '@/ui/Controls';
import { Button } from '@/ui/Button';
import { Collapse, Swap } from '@/ui/Motion';
import { Spinner } from '@/ui/Spinner';
import { Atmosphere } from '@/ui/Atmosphere';

const EMAIL = /^\S+@\S+\.\S+$/;

/** The invite code in the address (`?invite=…`), read once and then removed from the URL and history. */
function takeInviteFromUrl(): string | null {
  if (typeof window === 'undefined') return null;
  const url = new URL(window.location.href);
  const raw = url.searchParams.get('invite');
  if (raw === null) return null;
  url.searchParams.delete('invite');
  window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
  return parseInviteCode(raw);
}

export function Welcome() {
  const [invite] = useState(takeInviteFromUrl);
  // With an invite, create the account right here; the Home Screen app would open without the link.
  const [step, setStep] = useState<'install' | 'account'>(() => (isIOS && !isStandalone() && !invite ? 'install' : 'account'));

  return (
    <div className="relative isolate flex min-h-dvh flex-col px-5 pt-[var(--sat)] pb-[calc(var(--sab)+24px)]">
      <Atmosphere />
      {/* Anchored near the top on phones, so the logo stays put when the form grows (errors) or the guide gives way to the form. Centred on desktop, where the shifts are small. */}
      <div className="mx-auto mt-[clamp(24px,8dvh,96px)] w-full max-w-[400px] lg:my-auto">
        <div className="mb-9 flex flex-col items-center text-center">
          <motion.span
            initial={{ opacity: 0, scale: 0.8, rotate: -6 }}
            animate={{ opacity: 1, scale: 1, rotate: 0 }}
            transition={{ type: 'spring', stiffness: 260, damping: 20 }}
            className="rounded-[18px] shadow-[0_18px_40px_-16px_rgb(88_86_214/0.55)] dark:shadow-[0_0_0_0.5px_oklch(1_0_0/0.16),0_18px_40px_-16px_oklch(0_0_0/0.8)]"
          >
            <BrandMark size={76} />
          </motion.span>
          <motion.h1
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.6, delay: 0.1, ease: [0.16, 1, 0.3, 1] }}
            className="type-display mt-5 text-[2.75rem] leading-none"
          >
            Money Follows
          </motion.h1>
          <motion.p
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ duration: 0.6, delay: 0.18, ease: [0.16, 1, 0.3, 1] }}
            className="mt-2.5 text-body text-ink-2"
          >
            See where every rupee goes.
          </motion.p>
        </div>
        <motion.div
          initial={{ opacity: 0, y: 16 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.6, delay: 0.26, ease: [0.16, 1, 0.3, 1] }}
        >
          {step === 'install' ? <InstallGuide onContinue={() => setStep('account')} /> : <AccountStep invite={invite} />}
        </motion.div>
      </div>
    </div>
  );
}

function InstallGuide({ onContinue }: { onContinue: () => void }) {
  return (
    <div>
      <h2 className="type-display mb-3 px-1 text-title2">Add Money Follows to your Home Screen</h2>
      <ol className="overflow-hidden card-flat">
        <GuideStep n={1} icon={<Export size={18} weight="bold" />} title="Tap Share" body="In Safari's toolbar, or under ••• on newer iPhones" />
        <GuideStep n={2} icon={<PlusSquare size={18} weight="bold" />} title="Tap Add to Home Screen" body="Scroll the share menu if it's hidden" />
        <GuideStep
          n={3}
          icon={<BrandMark size={30} />}
          title="Open Money Follows from your Home Screen"
          body="Sign in there. Safari and the app keep separate data."
          last
        />
      </ol>
      <p className="mt-3 px-1 text-footnote text-ink-2">Notifications and offline use only work from the Home Screen app.</p>
      <Button variant="plain" block className="mt-4" onClick={onContinue}>
        Continue in Safari
      </Button>
    </div>
  );
}

function GuideStep({ n, icon, title, body, last }: { n: number; icon: ReactNode; title: string; body: string; last?: boolean }) {
  return (
    <li className="flex items-start gap-3 pl-4">
      <span className="mt-3 grid size-8 shrink-0 place-items-center rounded-full bg-surface-2 text-ink">{icon}</span>
      <div className={`min-w-0 flex-1 py-3 pr-4 ${last ? '' : 'shadow-[inset_0_-0.5px_0_0_var(--color-hairline)]'}`}>
        <p className="text-body">
          <span className="num mr-1.5 text-ink-3">{n}</span>
          {title}
        </p>
        <p className="mt-0.5 text-footnote text-ink-2">{body}</p>
      </div>
    </li>
  );
}

type Mode = 'signIn' | 'create';

function AccountStep({ invite }: { invite: string | null }) {
  // undefined = checking, null = can't reach the server
  const [firstRun, setFirstRun] = useState<boolean | null | undefined>(undefined);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    isFirstRun().then((v) => alive && setFirstRun(v));
    return () => {
      alive = false;
    };
  }, [attempt]);

  if (firstRun === undefined)
    return (
      <div className="grid place-items-center py-10 text-ink-3" role="status" aria-label="Checking">
        <Spinner />
      </div>
    );

  if (firstRun === null)
    return (
      <div className="text-center">
        <h2 className="type-display text-title2">Can't reach Money Follows</h2>
        <p className="mx-auto mt-1.5 max-w-[30ch] text-subhead text-ink-2">Check your connection and try again.</p>
        <Button
          className="mt-5"
          onClick={() => {
            setFirstRun(undefined);
            setAttempt((a) => a + 1);
          }}
        >
          Try again
        </Button>
      </div>
    );

  return <AccountForm firstRun={firstRun} linkInvite={invite} />;
}

/**
 * The login page. Sign in, or create an account: the very first one sets Money Follows up and
 * becomes the admin; after that, creating an account needs an invite from the admin.
 * Email and password carry over when switching between the two.
 */
function AccountForm({ firstRun, linkInvite }: { firstRun: boolean; linkInvite: string | null }) {
  const [mode, setMode] = useState<Mode>(firstRun || linkInvite ? 'create' : 'signIn');
  const create = mode === 'create';
  const needsInvite = create && !firstRun;
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [pasted, setPasted] = useState('');
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const invite = linkInvite ?? parseInviteCode(pasted);
  const problems = {
    name: create && !name.trim() ? 'Enter your name.' : null,
    email: !EMAIL.test(email.trim()) ? 'Enter a valid email address.' : null,
    password: !password
      ? create
        ? 'Choose a password.'
        : 'Enter your password.'
      : create && password.length < 8
        ? 'Use at least 8 characters.'
        : create && new TextEncoder().encode(password).length > 72
          ? 'That password is too long.'
          : null,
    invite: needsInvite && !invite ? 'Paste the invite link the admin sent you.' : null,
  };

  const switchTo = (next: Mode) => {
    setMode(next);
    setTried(false);
    setError(null);
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    setTried(true);
    setError(null);
    if (problems.name || problems.email || problems.password || problems.invite) return;
    setBusy(true);
    if (create) {
      const result = await createAccount({ email, password, name, invite: firstRun ? null : invite });
      // Signed in: the auth store swaps this screen out, so keep the spinner going.
      if (result.ok) return;
      setBusy(false);
      // Already has an account: switch to sign-in with the email and password still filled in.
      if (result.code === 'exists') switchTo('signIn');
      setError(result.message);
      return;
    }
    const message = await signIn(email, password);
    if (message) {
      setError(message);
      setBusy(false);
    }
  };

  const title = firstRun ? 'Set up Money Follows' : create ? 'Create your account' : 'Sign in';

  return (
    <form onSubmit={submit} noValidate aria-labelledby="account-title">
      <h2 id="account-title" className="type-display mb-1 px-1 text-title2">
        <Swap id={title}>{title}</Swap>
      </h2>
      <p className="mb-4 px-1 text-subhead text-ink-2">
        {firstRun
          ? "You'll be the admin. Only people you invite can join."
          : !create
            ? 'Welcome back.'
            : linkInvite
              ? "You're invited. Choose the email and password you'll sign in with."
              : 'Money Follows is invite-only.'}
      </p>
      <Collapse show={create}>
        <div className="space-y-3 pb-3">
          {needsInvite && !linkInvite ? (
            <TextField
              label="Invite link"
              name="invite"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="next"
              placeholder="Paste the link the admin sent you"
              value={pasted}
              onChange={(e) => setPasted(e.target.value)}
              error={tried ? problems.invite : null}
            />
          ) : null}
          <TextField
            label="Name"
            name="name"
            autoComplete="name"
            autoCapitalize="words"
            enterKeyHint="next"
            maxLength={80}
            value={name}
            onChange={(e) => setName(e.target.value)}
            error={tried ? problems.name : null}
          />
        </div>
      </Collapse>
      <div className="space-y-3">
        <TextField
          label="Email"
          name="email"
          type="email"
          inputMode="email"
          autoComplete="email"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          enterKeyHint="next"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          error={tried ? problems.email : null}
        />
        <TextField
          label="Password"
          name="password"
          type="password"
          autoComplete={create ? 'new-password' : 'current-password'}
          enterKeyHint="go"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          error={tried ? problems.password : null}
          hint={create ? 'At least 8 characters.' : undefined}
        />
      </div>
      {error ? (
        <p role="alert" className="mt-3 px-1 text-footnote text-bad">
          {error}
        </p>
      ) : null}
      <Button type="submit" size="lg" block loading={busy} className="mt-5">
        {firstRun ? 'Create admin account' : create ? 'Create account' : 'Sign in'}
      </Button>
      {firstRun ? null : (
        <>
          <p className="mt-5 text-center text-subhead text-ink-2">{create ? 'Already have an account?' : 'Got an invite?'}</p>
          <Button variant="plain" block onClick={() => switchTo(create ? 'signIn' : 'create')} disabled={busy}>
            {create ? 'Sign in instead' : 'Create your account'}
          </Button>
        </>
      )}
    </form>
  );
}
