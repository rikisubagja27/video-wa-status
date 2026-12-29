import type {
  OptimizationResult,
  OptimizationSettings,
  VideoMetadata,
} from '../types/video';

type FfmpegModule = typeof import('./ffmpegProcessor');
type WebCodecsModule = typeof import('./webcodecsProcessor');

let ffmpegModulePromise: Promise<FfmpegModule> | null = null;
let loadedFfmpegModule: FfmpegModule | null = null;
let webcodecsModulePromise: Promise<WebCodecsModule> | null = null;

/**
 * Lightweight, zero-dependency WebCodecs capability probe safe to run at boot
 * without pulling mediabunny or @ffmpeg/ffmpeg into the initial JS bundle.
 */
export function isWebCodecsSupported(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    typeof window.VideoEncoder === 'function' &&
    typeof window.VideoDecoder === 'function' &&
    typeof window.VideoFrame === 'function'
  );
}

function loadFfmpegModule(): Promise<FfmpegModule> {
  if (!ffmpegModulePromise) {
    ffmpegModulePromise = import('./ffmpegProcessor').then((mod) => {
      loadedFfmpegModule = mod;
      return mod;
    });
  }
  return ffmpegModulePromise;
}

function loadWebCodecsModule(): Promise<WebCodecsModule> {
  if (!webcodecsModulePromise) {
    webcodecsModulePromise = import('./webcodecsProcessor');
  }
  return webcodecsModulePromise;
}

export async function optimizeVideoFast(
  sourceFile: File,
  sourceMeta: VideoMetadata,
  settings: OptimizationSettings,
  callbacks: {
    onProgress: (percent: number) => void;
    onStatus: (message: string) => void;
  },
): Promise<OptimizationResult> {
  callbacks.onStatus('Memuat modul encoder video lokal...');
  const mod = await loadFfmpegModule();
  return mod.optimizeVideoFast(sourceFile, sourceMeta, settings, callbacks);
}

export function resetFFmpegInstance(): void {
  if (loadedFfmpegModule) {
    try {
      loadedFfmpegModule.resetFFmpegInstance();
    } catch {
      // Ignore cleanup errors when terminating lazy engine
    }
  }
}

export async function checkHevcEncodeSupport(width = 1280, height = 720): Promise<boolean> {
  if (!isWebCodecsSupported()) return false;
  try {
    const mod = await loadWebCodecsModule();
    return await mod.checkHevcEncodeSupport(width, height);
  } catch {
    return false;
  }
}
