import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { MotionConfig } from 'motion/react';
import './styles/index.css';
import { App } from './app/App';
import { initAuth } from './data/auth';
import { initTheme } from './lib/theme';
import { initPrefs } from './lib/prefs';
import { applyDynamicType } from './lib/device';
import { initUpdates } from './lib/update';

initTheme();
initPrefs();
applyDynamicType();
initAuth();

// A friend opening a share link (/s/<token>) gets the page only: no service worker caching
// the whole app on their phone, no storage request.
const sharedPage = location.pathname.startsWith('/s/');

if ('serviceWorker' in navigator && import.meta.env.PROD && !sharedPage) initUpdates();

if (navigator.storage?.persist && !sharedPage) navigator.storage.persist().catch(() => {});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <MotionConfig reducedMotion="user">
      <App />
    </MotionConfig>
  </StrictMode>,
);
