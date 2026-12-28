import React from 'react';
import {createRoot} from 'react-dom/client';
import {registerSW} from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';

const RELOAD_GUARD_KEY = 'wa_hd_pro_reloaded_once';

async function clearCachesAndReload(): Promise<void> {
  try {
    sessionStorage.setItem(RELOAD_GUARD_KEY, '1');
  } catch {
    // Ignore storage errors on restricted webviews
  }
  try {
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
  } catch {
    // Ignore storage cleanup errors on restricted webviews
  }
  window.location.reload();
}

function reloadOncePerSession(): void {
  try {
    if (sessionStorage.getItem(RELOAD_GUARD_KEY)) {
      return;
    }
    sessionStorage.setItem(RELOAD_GUARD_KEY, '1');
  } catch {
    return;
  }
  window.location.reload();
}

interface ErrorBoundaryState {
  hasError: boolean;
}

class AppErrorBoundary extends React.Component<
  {children: React.ReactNode},
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = {hasError: false};

  static getDerivedStateFromError(): ErrorBoundaryState {
    return {hasError: true};
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-dvh flex items-center justify-center bg-[#0A0E12] text-slate-100 p-6">
          <div className="max-w-sm w-full rounded-2xl bg-[#131B22] border border-white/10 p-6 text-center space-y-4">
            <h1 className="font-display text-lg font-bold text-white">
              Aplikasi Perlu Dimuat Ulang
            </h1>
            <p className="text-xs text-slate-300 leading-relaxed">
              Cache versi sebelumnya mungkin sudah usang setelah pembaruan aplikasi. Bersihkan cache lalu muat ulang untuk membuka versi terbaru.
            </p>
            <button
              type="button"
              onClick={clearCachesAndReload}
              className="w-full min-h-[44px] rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-bold text-sm cursor-pointer transition"
            >
              Muat Ulang &amp; Bersihkan Cache
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

// Recover once per session if a deployed update invalidates a cached lazy chunk
window.addEventListener('vite:preloadError', () => {
  try {
    if (!sessionStorage.getItem(RELOAD_GUARD_KEY)) {
      clearCachesAndReload();
    }
  } catch {
    // Never enter an unguarded reload loop
  }
});

// Register Service Worker safely without blocking UI render or triggering reload loops.
// Passing `onNeedReload` overrides virtual:pwa-register's unguarded window.location.reload().
try {
  registerSW({
    immediate: true,
    onNeedReload() {
      reloadOncePerSession();
    },
    onRegisterError() {
      // App continues working normally even if SW registration fails in restricted webviews
    },
  });
} catch {
  // Never block rendering if SW API is unavailable
}

// Clear reload guard only after the app has remained stable for 15 seconds
window.setTimeout(() => {
  try {
    sessionStorage.removeItem(RELOAD_GUARD_KEY);
  } catch {
    // Ignore storage errors
  }
}, 15_000);

createRoot(document.getElementById('root')!).render(
  <AppErrorBoundary>
    <App />
  </AppErrorBoundary>,
);
