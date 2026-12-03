import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import { LanguageProvider } from './i18n/LanguageContext.tsx';
import { ErrorBoundary } from './components/layout/ErrorBoundary.tsx';
import './index.css';

if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
  if (import.meta.env.DEV) {
    navigator.serviceWorker
      .getRegistrations()
      .then(async (regs) => {
        if (regs.length === 0) return;
        const hadController = Boolean(navigator.serviceWorker.controller);
        await Promise.all(regs.map((r) => r.unregister()));
        if ('caches' in window) {
          const keys = await caches.keys();
          await Promise.all(keys.map((k) => caches.delete(k)));
        }
        if (hadController) window.location.reload();
      })
      .catch(() => {});
  } else {
    let lastUpdateCheck = 0;
    let resumeTimer: ReturnType<typeof setTimeout> | null = null;

    registerSW({
      immediate: true,
      onRegisteredSW(_swUrl, registration) {
        if (!registration) return;
        const checkUpdate = () => {
          const now = Date.now();
          if (now - lastUpdateCheck < 60_000) return;
          lastUpdateCheck = now;
          void registration.update().catch(() => {});
        };
        checkUpdate();
        window.addEventListener('focus', () => {
          if (resumeTimer) clearTimeout(resumeTimer);
          resumeTimer = setTimeout(checkUpdate, 2000);
        });
        document.addEventListener('visibilitychange', () => {
          if (document.visibilityState === 'visible') {
            if (resumeTimer) clearTimeout(resumeTimer);
            resumeTimer = setTimeout(checkUpdate, 2000);
          }
        });
      },
    });
  }
}

createRoot(document.getElementById('root')!).render(
  <ErrorBoundary>
    <LanguageProvider>
      <App />
    </LanguageProvider>
  </ErrorBoundary>
);
