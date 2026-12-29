import React from 'react';
import {createRoot} from 'react-dom/client';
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
    if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
    if (typeof caches !== 'undefined') {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
  } catch {
    // Ignore storage cleanup errors on restricted webviews
  }
  window.location.replace(`${window.location.pathname}?v=${Date.now()}`);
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
      void clearCachesAndReload();
    }
  } catch {
    // Never enter an unguarded reload loop
  }
});

const rootEl = document.getElementById('root');
if (rootEl) {
  try {
    createRoot(rootEl).render(
      <AppErrorBoundary>
        <App />
      </AppErrorBoundary>,
    );
    window.__WA_HD_BOOT_OK__ = true;
  } catch (err) {
    window.__WA_HD_BOOT_OK__ = true;
    const msg = err instanceof Error ? err.message : 'Gagal menjalankan tampilan aplikasi.';
    rootEl.textContent = '';
    const box = document.createElement('div');
    box.style.cssText =
      'min-height:100dvh;display:flex;flex-direction:column;align-items:center;justify-content:center;background:#0A0E12;color:#F1F5F9;padding:24px;text-align:center;gap:12px;font-family:sans-serif;';
    const title = document.createElement('div');
    title.style.cssText = 'font-size:18px;font-weight:700;';
    title.textContent = 'Aplikasi Gagal Dimuat';
    const detail = document.createElement('div');
    detail.style.cssText = 'font-size:12px;color:#FCA5A5;max-width:340px;word-break:break-word;';
    detail.textContent = msg;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.style.cssText =
      'min-height:44px;padding:10px 20px;border:none;border-radius:12px;background:#10B981;color:#020617;font-weight:700;cursor:pointer;';
    btn.textContent = 'Bersihkan Cache & Muat Ulang';
    btn.addEventListener('click', () => {
      void clearCachesAndReload();
    });
    box.appendChild(title);
    box.appendChild(detail);
    box.appendChild(btn);
    rootEl.appendChild(box);
  }
}

// Register Service Worker directly (no workbox-window chunk dependency, no auto-reload loop)
// using updateViaCache: 'none' so iOS Safari always fetches fresh /sw.js.
if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  const isProdHost =
    import.meta.env.PROD ||
    (window.location.protocol === 'https:' && !window.location.hostname.includes('ais-dev-'));

  if (isProdHost) {
    const registerSafeSW = () => {
      navigator.serviceWorker
        .register('/sw.js', {scope: '/', updateViaCache: 'none'})
        .then((reg) => {
          reg.update().catch(() => {});
        })
        .catch(() => {
          // App runs normally even if SW registration fails in restricted webviews
        });
    };

    if (document.readyState === 'complete') {
      window.setTimeout(registerSafeSW, 1500);
    } else {
      window.addEventListener(
        'load',
        () => {
          window.setTimeout(registerSafeSW, 1500);
        },
        {once: true},
      );
    }
  } else {
    navigator.serviceWorker
      .getRegistrations()
      .then((regs) => {
        regs.forEach((r) => {
          void r.unregister();
        });
      })
      .catch(() => {});
  }
}

window.setTimeout(() => {
  try {
    sessionStorage.removeItem(RELOAD_GUARD_KEY);
  } catch {
    // Ignore storage errors
  }
}, 15_000);
