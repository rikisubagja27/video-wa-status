import React from 'react';
import {createRoot} from 'react-dom/client';
import {registerSW} from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';

async function clearCachesAndReload(): Promise<void> {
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
  const key = 'wa_hd_pro_reloaded_once';
  try {
    if (!sessionStorage.getItem(key)) {
      sessionStorage.setItem(key, '1');
      clearCachesAndReload();
    }
  } catch {
    window.location.reload();
  }
});

// Register Service Worker safely without ever blocking UI render
try {
  const updateSW = registerSW({
    immediate: true,
    onNeedRefresh() {
      updateSW(true).catch(() => {});
    },
    onRegisterError() {
      // App continues working normally even if SW registration fails in restricted webviews
    },
  });
} catch {
  // Never block rendering if SW API is unavailable
}

createRoot(document.getElementById('root')!).render(
  <AppErrorBoundary>
    <App />
  </AppErrorBoundary>,
);
