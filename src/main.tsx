import React from 'react';
import {createRoot} from 'react-dom/client';
import {registerSW} from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';

declare global {
  interface Window {
    __WA_HD_BOOT_OK__?: boolean;
  }
}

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
  window.location.replace(`${window.location.pathname}?v=${Date.now()}`);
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
  errorMessage: string;
}

class AppErrorBoundary extends React.Component<
  {children: React.ReactNode},
  ErrorBoundaryState
> {
  state: ErrorBoundaryState = {hasError: false, errorMessage: ''};

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || 'Kesalahan tidak terduga saat memuat tampilan.',
    };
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
            {this.state.errorMessage && (
              <p className="text-[11px] font-mono text-rose-300 bg-rose-500/10 border border-rose-500/20 rounded-lg px-3 py-2 break-words">
                {this.state.errorMessage}
              </p>
            )}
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

// Mark boot successful before React mounts so the inline watchdog never obscures a live error boundary
const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>,
  );
  window.__WA_HD_BOOT_OK__ = true;
}

// Register Service Worker safely *after* mounting UI so standalone Home Screen never stalls before first paint.
// Passing `onNeedReload` overrides virtual:pwa-register's unguarded window.location.reload().
try {
  registerSW({
    immediate: false,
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
