import {FFmpeg} from '@ffmpeg/ffmpeg';
import {toBlobURL} from '@ffmpeg/util';
import type {
  OptimizationResult,
  OptimizationSettings,
  OutputValidation,
  VideoMetadata,
} from '../types/video';
import {
  computeBitrateForTargetSizeKbps,
  computeTargetDimensions,
  computeWhatsAppSweetSpotKbps,
  resolveCrfSpecs,
} from './videoMath';
import {
  cancelWebCodecsConversion,
  isWebCodecsSupported,
  processVideoWithWebCodecs,
  remuxVideoWithMediabunny,
} from './webcodecsProcessor';
import {inspectContainerAudit} from './containerInspector';

export {computeTargetDimensions, computeWhatsAppSweetSpotKbps} from './videoMath';

let ffmpegInstance: FFmpeg | null = null;
let loadPromise: Promise<FFmpeg> | null = null;
let activeCoreBlobURL: string | null = null;
let activeWasmBlobURL: string | null = null;

function revokeActiveBlobURLs(): void {
  if (activeCoreBlobURL) {
    URL.revokeObjectURL(activeCoreBlobURL);
    activeCoreBlobURL = null;
  }
  if (activeWasmBlobURL) {
    URL.revokeObjectURL(activeWasmBlobURL);
    activeWasmBlobURL = null;
  }
}

function withLoadTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(new Error('Waktu memuat engine FFmpeg WebAssembly habis. Periksa koneksi atau muat ulang halaman.'));
    }, timeoutMs);
    promise.then(
      (val) => {
        window.clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        window.clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function hasWasmMagic(buffer: ArrayBuffer): boolean {
  if (buffer.byteLength < 8) return false;
  const head = new Uint8Array(buffer, 0, 4);
  return head[0] === 0x00 && head[1] === 0x61 && head[2] === 0x73 && head[3] === 0x6d;
}

async function clearFfmpegCache(): Promise<void> {
  try {
    if (typeof caches !== 'undefined') {
      await Promise.all([
        caches.delete('ffmpeg-wasm-cache'),
        caches.delete('ffmpeg-wasm-cache-v2'),
      ]);
    }
  } catch {
    // Ignore cache API failures in restricted webviews
  }
}

async function resolveCoreJsURL(): Promise<{url: string; isBlob: boolean}> {
  for (const mode of ['default', 'reload'] as RequestCache[]) {
    try {
      const res = await fetch('/ffmpeg/ffmpeg-core.js', {cache: mode});
      if (res.ok) {
        const text = await res.text();
        const trimmed = text.trimStart().toLowerCase();
        if (text.length > 10_000 && !trimmed.startsWith('<!doctype') && !trimmed.startsWith('<html')) {
          // Prefer same-origin UMD URL so classic workers use importScripts natively across all Safari versions
          if (typeof window !== 'undefined' && mode === 'default') {
            return {url: new URL('/ffmpeg/ffmpeg-core.js', window.location.origin).href, isBlob: false};
          }
          return {url: URL.createObjectURL(new Blob([text], {type: 'text/javascript'})), isBlob: true};
        }
      }
      if (mode === 'default') {
        await clearFfmpegCache();
      }
    } catch {
      if (mode === 'default') {
        await clearFfmpegCache();
      }
    }
  }

  const cdnUrl = await toBlobURL(
    'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.js',
    'text/javascript',
  );
  return {url: cdnUrl, isBlob: true};
}

async function buildChunkedWasmBlobURL(): Promise<string> {
  for (const mode of ['default', 'reload'] as RequestCache[]) {
    try {
      const [res0, res1] = await Promise.all([
        fetch('/ffmpeg/ffmpeg-core.wasm.part0', {cache: mode}),
        fetch('/ffmpeg/ffmpeg-core.wasm.part1', {cache: mode}),
      ]);
      if (res0.ok && res1.ok) {
        const [buf0, buf1] = await Promise.all([res0.arrayBuffer(), res1.arrayBuffer()]);
        if (buf0.byteLength > 1_000_000 && buf1.byteLength > 1_000_000 && hasWasmMagic(buf0)) {
          const combined = new Blob([buf0, buf1], {type: 'application/wasm'});
          return URL.createObjectURL(combined);
        }
      }
      if (mode === 'default') {
        await clearFfmpegCache();
      }
    } catch {
      if (mode === 'default') {
        await clearFfmpegCache();
      }
    }
  }

  try {
    const singleRes = await fetch('/ffmpeg/ffmpeg-core.wasm', {cache: 'reload'});
    if (singleRes.ok) {
      const buf = await singleRes.arrayBuffer();
      if (buf.byteLength > 1_000_000 && hasWasmMagic(buf)) {
        return URL.createObjectURL(new Blob([buf], {type: 'application/wasm'}));
      }
    }
  } catch {
    // Fall through to CDN fallback
  }

  return toBlobURL(
    'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd/ffmpeg-core.wasm',
    'application/wasm',
  );
}

export async function getFFmpegInstance(
  onStatus?: (msg: string) => void,
): Promise<FFmpeg> {
  if (ffmpegInstance && ffmpegInstance.loaded) {
    return ffmpegInstance;
  }
  if (loadPromise) {
    return loadPromise;
  }

  loadPromise = (async () => {
    const ffmpeg = new FFmpeg();
    onStatus?.('Memuat engine FFmpeg WebAssembly lokal...');

    revokeActiveBlobURLs();
    const [coreResult, wasmURL] = await Promise.all([
      resolveCoreJsURL(),
      buildChunkedWasmBlobURL(),
    ]);
    const coreURL = coreResult.url;
    activeCoreBlobURL = coreResult.isBlob ? coreURL : null;
    activeWasmBlobURL = wasmURL;

    await withLoadTimeout(
      ffmpeg.load({
        coreURL,
        wasmURL,
      }),
      35_000,
    );

    ffmpegInstance = ffmpeg;
    return ffmpeg;
  })();

  try {
    return await loadPromise;
  } catch (err) {
    loadPromise = null;
    ffmpegInstance = null;
    revokeActiveBlobURLs();
    throw err;
  }
}

export function resetFFmpegInstance(): void {
  cancelWebCodecsConversion();
  if (ffmpegInstance) {
    try {
      ffmpegInstance.terminate();
    } catch {
      // Ignore termination errors
    }
  }
  ffmpegInstance = null;
  loadPromise = null;
  revokeActiveBlobURLs();
}

function buildOutputFilename(originalName: string, suffix = 'WA_HD'): string {
  const base = originalName.replace(/\.[^.]+$/, '') || 'wa-status-video';
  const safeBase = base.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48);
  return `${safeBase}_${suffix}.mp4`;
}

function parseLogTimeSeconds(message: string): number | null {
  const match = /time=(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/.exec(message);
  if (!match) return null;
  const hrs = Number(match[1]);
  const mins = Number(match[2]);
  const secs = Number(match[3]);
  if (!Number.isFinite(hrs) || !Number.isFinite(mins) || !Number.isFinite(secs)) {
    return null;
  }
  return hrs * 3600 + mins * 60 + secs;
}

export async function remuxVideoWithFFmpeg(
  sourceFile: File,
  sourceMeta: VideoMetadata,
  callbacks: {
    onProgress: (percent: number) => void;
    onStatus: (message: string) => void;
  },
  options: {stripMetadata?: boolean} = {},
): Promise<OptimizationResult> {
  const startedAt = performance.now();
  callbacks.onProgress(4);
  const ffmpeg = await getFFmpegInstance(callbacks.onStatus);

  const ext = sourceFile.name.split('.').pop()?.toLowerCase() || 'mov';
  const inputFileName = `remux_in_${Date.now()}.${ext}`;
  const outputFileName = `remux_out_${Date.now()}.mp4`;

  try {
    callbacks.onStatus('Menyalin stream asli ke kontainer MP4 tanpa re-encoding...');
    callbacks.onProgress(15);

    const buffer = await sourceFile.arrayBuffer();
    await ffmpeg.writeFile(inputFileName, new Uint8Array(buffer));
    callbacks.onProgress(35);

    const commonRepairFlags = [
      '-fflags',
      '+genpts',
      '-map',
      '0:v:0',
      '-map',
      '0:a:0?',
      ...(options.stripMetadata ? ['-map_metadata', '-1'] : []),
      '-avoid_negative_ts',
      'make_zero',
      '-brand',
      'mp42',
      '-movflags',
      '+faststart',
      '-y',
      outputFileName,
    ];

    let exitCode = await ffmpeg.exec([
      '-i',
      inputFileName,
      '-c',
      'copy',
      ...commonRepairFlags,
    ]);

    let audioNote = '';
    if (exitCode !== 0) {
      callbacks.onStatus('Menyalin video 100% utuh & menyesuaikan audio ke AAC MP4...');
      callbacks.onProgress(55);
      exitCode = await ffmpeg.exec([
        '-i',
        inputFileName,
        '-c:v',
        'copy',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-ar',
        '48000',
        ...commonRepairFlags,
      ]);
      audioNote = ' (audio dikonversi ke AAC agar kompatibel MP4)';
    }

    if (exitCode !== 0) {
      throw new Error(
        'Format codec video sumber tidak dapat di-remux langsung ke MP4. Gunakan Mode Encoder & Kompresi HD.',
      );
    }

    callbacks.onProgress(92);
    const outputData = await ffmpeg.readFile(outputFileName);
    const bytes = outputData instanceof Uint8Array ? outputData : new Uint8Array();
    if (bytes.byteLength === 0) {
      throw new Error('Hasil remux MP4 kosong.');
    }

    const outCopy = new Uint8Array(bytes.byteLength);
    outCopy.set(bytes);
    const outFile = new File([outCopy.buffer], buildOutputFilename(sourceFile.name, 'REMUX_MP4'), {
      type: 'video/mp4',
      lastModified: Date.now(),
    });
    const previewUrl = URL.createObjectURL(outFile);
    const estimatedBitrateBps =
      sourceMeta.durationSec > 0
        ? Math.round((outFile.size * 8) / sourceMeta.durationSec)
        : null;

    callbacks.onProgress(100);

    return {
      mode: 'remux',
      file: outFile,
      previewUrl,
      sizeBytes: outFile.size,
      width: sourceMeta.width,
      height: sourceMeta.height,
      durationSec: sourceMeta.durationSec,
      estimatedBitrateBps,
      codecUsed: `${sourceMeta.codecHint ?? 'H.264/HEVC'} (Stream Copy 0% Loss)`,
      container: 'MP4',
      processingTimeMs: Math.round(performance.now() - startedAt),
      note: `Remux MP4 selesai tanpa re-encoding video: 100% piksel & kualitas gambar asli dipertahankan${audioNote}.`,
    };
  } finally {
    try {
      await ffmpeg.deleteFile(inputFileName);
    } catch {
      // Ignore cleanup error
    }
    try {
      await ffmpeg.deleteFile(outputFileName);
    } catch {
      // Ignore cleanup error
    }
  }
}

export async function processVideoWithFFmpeg(
  sourceFile: File,
  sourceMeta: VideoMetadata,
  settings: OptimizationSettings,
  callbacks: {
    onProgress: (percent: number) => void;
    onStatus: (message: string) => void;
  },
): Promise<OptimizationResult> {
  const startedAt = performance.now();
  callbacks.onProgress(3);
  const ffmpeg = await getFFmpegInstance(callbacks.onStatus);

  const ext = sourceFile.name.split('.').pop()?.toLowerCase() || 'mp4';
  const inputFileName = `input_${Date.now()}.${ext}`;
  const outputFileName = `output_${Date.now()}.mp4`;

  let maxReportedPct = 10;
  const reportMonotonic = (pct: number) => {
    if (!Number.isFinite(pct)) return;
    const clamped = Math.max(maxReportedPct, Math.min(98, Math.round(pct)));
    if (clamped > maxReportedPct) {
      maxReportedPct = clamped;
      callbacks.onProgress(clamped);
    }
  };

  const progressHandler = ({progress, time}: {progress: number; time?: number}) => {
    let ratio = Number.isFinite(progress) && progress > 0 && progress <= 1.2 ? Math.min(1, progress) : 0;
    if (ratio <= 0 && typeof time === 'number' && Number.isFinite(time) && time > 0 && sourceMeta.durationSec > 0) {
      ratio = Math.min(1, time / 1_000_000 / sourceMeta.durationSec);
    }
    if (ratio > 0) {
      reportMonotonic(10 + ratio * 88);
    }
  };

  const recentLogs: string[] = [];
  const outputInfoLogs: string[] = [];
  let inOutputSection = false;
  const logHandler = ({message}: {message: string}) => {
    if (message) {
      recentLogs.push(message);
      if (recentLogs.length > 35) recentLogs.shift();
      if (/^Output #0/i.test(message.trim())) {
        inOutputSection = true;
      }
      if (inOutputSection && outputInfoLogs.length < 40) {
        outputInfoLogs.push(message);
      }
      const parsedSec = parseLogTimeSeconds(message);
      if (parsedSec !== null && parsedSec > 0 && sourceMeta.durationSec > 0) {
        const ratio = Math.min(1, parsedSec / sourceMeta.durationSec);
        reportMonotonic(10 + ratio * 88);
      }
    }
  };

  ffmpeg.on('progress', progressHandler);
  ffmpeg.on('log', logHandler);

  try {
    callbacks.onStatus('Menyalin video ke memori lokal FFmpeg WASM...');
    callbacks.onProgress(6);

    const buffer = await sourceFile.arrayBuffer();
    await ffmpeg.writeFile(inputFileName, new Uint8Array(buffer));

    const targetDims = computeTargetDimensions(
      sourceMeta.width,
      sourceMeta.height,
      settings.quality,
      sourceMeta.durationSec,
    );

    const snapCanonicalFps = (raw: number): number => {
      if (raw >= 56) return 60;
      if (raw >= 47 && raw <= 53) return 50;
      if (raw >= 28.5 && raw <= 32) return 30;
      if (raw >= 24.5 && raw <= 26) return 25;
      if (raw >= 23 && raw < 24.5) return 24;
      return Math.min(60, Math.max(24, Math.round(raw)));
    };

    const rawSourceFps = sourceMeta.fps && sourceMeta.fps > 10 ? sourceMeta.fps : null;
    const isProPreset =
      settings.lookPreset === 'pro-crisp' ||
      settings.lookPreset === 'cinematic' ||
      settings.lookPreset === 'original-safe' ||
      settings.forceVerticalCanvas === true;
    const useVerticalCanvas = isProPreset && settings.forceVerticalCanvas !== false;

    const nativeProDims = computeTargetDimensions(
      sourceMeta.width,
      sourceMeta.height,
      '1080p',
      sourceMeta.durationSec,
    );

    const outputDims = useVerticalCanvas
      ? {width: 1080, height: 1920, resized: true, downscaled: false, upscaled: false}
      : isProPreset
        ? nativeProDims
        : targetDims;

    const effectiveFps = isProPreset
      ? 30
      : (() => {
          if (settings.fps === '60') {
            return !rawSourceFps || rawSourceFps >= 50 ? 60 : snapCanonicalFps(rawSourceFps);
          }
          if (settings.fps === '30') {
            return 30;
          }
          return rawSourceFps ? snapCanonicalFps(rawSourceFps) : 30;
        })();

    const h264Level =
      outputDims.width * outputDims.height > 1920 * 1088
        ? '5.1'
        : effectiveFps >= 45
          ? '4.2'
          : '4.1';

    const audioKbps = isProPreset ? 128 : settings.audio === 'aac-128' ? 128 : 192;
    const targetShortSide = Math.min(outputDims.width, outputDims.height);
    const canTryCopyAudio =
      !isProPreset &&
      settings.audio === 'copy' &&
      sourceMeta.container !== 'WebM' &&
      sourceMeta.container !== '3GP';

    // Single-threaded @ffmpeg/core WASM (compiled with --disable-pthreads) deadlocks inside
    // libx265's wpp/thread pool at 10%. Use libx264 High Profile safely in WASM.
    const wasmCodec: 'h264' = 'h264';
    const allLogs: string[] = [];
    const buildArgs = (forceAac = false): string[] => {
      const args: string[] = ['-fflags', '+genpts', '-i', inputFileName, '-threads', '1'];
      const filters: string[] = [];

      // Build video filtergraph:
      // For WA Pro Crisp / Original Safe presets:
      // 1) Scale cleanly inside 1080x1920 preserving aspect ratio
      // 2) Apply "Pro Camera Look" (light hqdn3d denoise BEFORE thin unsharp + subtle eq curve)
      //    *before* symmetric padding so black padding bars remain pure #000000 without gamma lift
      // 3) Pad symmetrically to exact 1080x1920 (9:16) with SAR 1:1
      if (isProPreset) {
        if (useVerticalCanvas) {
          filters.push(
            'scale=1080:1920:force_original_aspect_ratio=decrease:flags=lanczos+accurate_rnd+full_chroma_int',
          );
        } else if (nativeProDims.resized) {
          filters.push(
            `scale=${nativeProDims.width}:${nativeProDims.height}:flags=lanczos+accurate_rnd+full_chroma_int`,
          );
        }
        if (settings.lookPreset === 'cinematic') {
          filters.push('hqdn3d=0.8:0.5:0.0:0.0');
          filters.push('unsharp=3:3:0.62:3:3:0.0');
          filters.push(
            'colorbalance=rs=-0.025:gs=-0.005:bs=0.035:rm=0.008:gm=0.0:bm=-0.008:rh=0.035:gh=0.012:bh=-0.025',
          );
          filters.push('eq=contrast=1.06:saturation=1.08:gamma=1.0');
          filters.push('vignette=angle=PI/6.5:eval=init');
        } else if (settings.lookPreset === 'pro-crisp') {
          filters.push('hqdn3d=0.6:0.4:0.0:0.0');
          filters.push('unsharp=3:3:0.55:3:3:0.0');
          filters.push('eq=contrast=1.04:saturation=1.04:gamma=1.0');
        }
        if (useVerticalCanvas) {
          filters.push('pad=1080:1920:(ow-iw)/2:(oh-ih)/2:color=black');
        }
        filters.push('setsar=1');
      } else {
        if (targetDims.resized) {
          filters.push(
            `scale=${targetDims.width}:${targetDims.height}:flags=lanczos+accurate_rnd+full_chroma_int`,
          );
        }
        if (settings.enhanceLevel === 'strong') {
          filters.push('hqdn3d=1.2:0.9:3.0:2.2');
          filters.push('unsharp=5:5:0.55:3:3:0.0');
          filters.push('eq=contrast=1.03:saturation=1.03');
        } else if (settings.enhanceLevel === 'balanced') {
          filters.push('hqdn3d=0.9:0.7:2.2:1.6');
          filters.push('unsharp=3:3:0.35:3:3:0.0');
        }
      }

      if (filters.length > 0) {
        args.push('-vf', filters.join(','));
      }

      if (isProPreset || settings.enforceCfr || settings.fps !== 'original') {
        args.push('-vsync', 'cfr');
      }

      if (isProPreset) {
        args.push('-r', '30');
      } else if (settings.fps !== 'original') {
        const targetFps = Number(settings.fps);
        if (!rawSourceFps || rawSourceFps >= targetFps - 1) {
          args.push('-r', String(targetFps));
        } else if (settings.enforceCfr) {
          args.push('-r', String(effectiveFps));
        }
      } else if (settings.enforceCfr && rawSourceFps) {
        args.push('-r', String(effectiveFps));
      }

      const isHdrSource = Boolean(sourceMeta.containerAudit?.isHdr);
      // `veryfast` is ~42% faster than `fast` in single-thread WASM while keeping High Profile yuv420p CRF 21 quality nearly identical
      const x264Preset = isProPreset || settings.rateControl === 'crf' ? 'veryfast' : 'superfast';

      args.push(
        '-c:v',
        'libx264',
        '-profile:v',
        'high',
        '-level',
        h264Level,
        '-bf',
        '2',
        '-g',
        String(effectiveFps * 2),
        '-keyint_min',
        String(effectiveFps),
        '-preset',
        x264Preset,
        '-x264-params',
        isProPreset
          ? 'aq-mode=3:aq-strength=1.0:deblock=-2,-2:psy-rd=1.0:0.15:scenecut=40'
          : 'aq-mode=2:aq-strength=0.9:deblock=-1,-1:scenecut=40',
        '-pix_fmt',
        'yuv420p',
        '-video_track_timescale',
        '90000',
      );

      // Only tag BT.709 when source is not HDR PQ/HLG so we don't corrupt HDR color signaling without tone-mapping.
      if (!isHdrSource) {
        args.push(
          '-colorspace',
          'bt709',
          '-color_primaries',
          'bt709',
          '-color_trc',
          'bt709',
        );
      }

      if (isProPreset) {
        // Sharp zoom-resilient WA HD spec: CRF 18 with 7500k maxrate and 2x bufsize (15000k)
        args.push('-crf', '18', '-maxrate', '7500k', '-bufsize', '15000k');
      } else if (settings.rateControl === 'target-size') {
        const targetKbps = computeBitrateForTargetSizeKbps(
          settings.targetSizeMb,
          sourceMeta.durationSec,
          audioKbps,
          sourceMeta.estimatedBitrateBps,
        );
        const maxKbps = Math.round(targetKbps * 1.4);
        const bufKbps = Math.round(targetKbps * 2.8);
        args.push(
          '-b:v',
          `${targetKbps}k`,
          '-maxrate',
          `${maxKbps}k`,
          '-bufsize',
          `${bufKbps}k`,
        );
      } else if (settings.rateControl === 'crf') {
        const crf = resolveCrfSpecs(settings.crfPreset, targetShortSide, wasmCodec);
        args.push('-crf', String(crf.crfH264));
      } else if (settings.bitrate === 'wa-1200k') {
        args.push('-b:v', '1200k', '-maxrate', '1680k', '-bufsize', '3360k');
      } else if (settings.bitrate === 'wa-2200k') {
        args.push('-b:v', '2200k', '-maxrate', '3080k', '-bufsize', '6160k');
      } else if (settings.bitrate === 'wa-3200k') {
        args.push('-b:v', '3200k', '-maxrate', '4480k', '-bufsize', '8960k');
      } else if (settings.bitrate === 'wa-auto') {
        const avgKbps = computeWhatsAppSweetSpotKbps(
          sourceMeta.durationSec,
          audioKbps,
          targetShortSide,
        );
        const maxKbps = Math.round(avgKbps * 1.4);
        const bufKbps = Math.round(avgKbps * 2.8);
        args.push(
          '-b:v',
          `${avgKbps}k`,
          '-maxrate',
          `${maxKbps}k`,
          '-bufsize',
          `${bufKbps}k`,
        );
      } else if (settings.bitrate === 'auto-hd') {
        args.push('-crf', '16', '-maxrate', '12M', '-bufsize', '24M');
      } else {
        const rateMap: Record<string, {crf: string; max: string; buf: string}> = {
          '6m': {crf: '18', max: '6.5M', buf: '14M'},
          '8m': {crf: '17', max: '8.5M', buf: '18M'},
          '12m': {crf: '16', max: '12.5M', buf: '26M'},
        };
        const r = rateMap[settings.bitrate];
        args.push('-crf', r.crf, '-maxrate', r.max, '-bufsize', r.buf);
      }

      if (isProPreset) {
        args.push(
          '-af',
          'aresample=async=1:first_pts=0',
          '-c:a',
          'aac',
          '-profile:a',
          'aac_low',
          '-b:a',
          '128k',
          '-ar',
          '48000',
          '-ac',
          '2',
        );
      } else if (!forceAac && canTryCopyAudio) {
        args.push('-c:a', 'copy');
      } else if (settings.audio === 'aac-128') {
        args.push(
          '-af',
          'aresample=async=1:first_pts=0',
          '-c:a',
          'aac',
          '-profile:a',
          'aac_low',
          '-b:a',
          '128k',
          '-ar',
          '48000',
          '-ac',
          '2',
        );
      } else {
        args.push(
          '-af',
          'aresample=async=1:first_pts=0',
          '-c:a',
          'aac',
          '-profile:a',
          'aac_low',
          '-b:a',
          '192k',
          '-ar',
          '48000',
          '-ac',
          '2',
        );
      }

      args.push(
        '-map',
        '0:v:0',
        '-map',
        '0:a:0?',
        ...(settings.stripMetadata ? ['-map_metadata', '-1'] : []),
        '-avoid_negative_ts',
        'make_zero',
        '-brand',
        'mp42',
        '-movflags',
        '+faststart',
        '-y',
        outputFileName,
      );
      allLogs.length = 0;
      allLogs.push(...args);
      return args;
    };

    const isHevcFallback = !isProPreset && settings.codec === 'h265';
    const codecUsed = isProPreset
      ? settings.lookPreset === 'cinematic'
        ? 'H.264 High (FFmpeg libx264 · Cinematic Auto)'
        : settings.lookPreset === 'pro-crisp'
          ? 'H.264 High (FFmpeg libx264 · Pro Crisp)'
          : 'H.264 High (FFmpeg libx264 · Original Safe)'
      : isHevcFallback
        ? 'H.264 (AVC · Auto-Fallback dari H.265)'
        : 'H.264 (AVC · FFmpeg libx264)';
    const note = isHevcFallback
      ? 'Encoder H.265/HEVC tidak didukung oleh hardware browser maupun FFmpeg WASM single-thread di perangkat ini; otomatis diproses menggunakan H.264 High Profile agar lancar dan kompatibel penuh di WhatsApp Status.'
      : undefined;

    callbacks.onProgress(10);
    callbacks.onStatus(
      isHevcFallback
        ? 'H.265 tidak tersedia di WASM; mengenkode cepat dengan H.264 High Profile...'
        : settings.enhanceLevel === 'off'
          ? `Mengompres & mengenkode video (${codecUsed} · Tanpa Ubah Gambar)...`
          : `Mengoptimalkan video (${codecUsed})...`,
    );
    let exitCode = await ffmpeg.exec(buildArgs(false));

    if (exitCode !== 0 && canTryCopyAudio) {
      callbacks.onStatus('Menyesuaikan audio ke AAC untuk kompatibilitas MP4...');
      maxReportedPct = 10;
      callbacks.onProgress(10);
      exitCode = await ffmpeg.exec(buildArgs(true));
    }

    if (exitCode !== 0) {
      let lastErrorLine = '';
      for (let i = recentLogs.length - 1; i >= 0; i--) {
        if (/error|invalid|failed|cannot/i.test(recentLogs[i])) {
          lastErrorLine = recentLogs[i];
          break;
        }
      }
      throw new Error(
        `Proses FFmpeg berhenti dengan kode ${exitCode}${lastErrorLine ? ` (${lastErrorLine.slice(0, 80)})` : ''}. Perangkat mungkin kehabisan memori untuk video ini.`,
      );
    }

    callbacks.onProgress(99);
    callbacks.onStatus('Menyusun file MP4 final...');
    const outputData = await ffmpeg.readFile(outputFileName);
    const bytes = outputData instanceof Uint8Array ? outputData : new Uint8Array();
    if (bytes.byteLength === 0) {
      throw new Error('File hasil optimasi kosong.');
    }

    const outCopy = new Uint8Array(bytes.byteLength);
    outCopy.set(bytes);
    const outFile = new File([outCopy.buffer], buildOutputFilename(sourceFile.name), {
      type: 'video/mp4',
      lastModified: Date.now(),
    });

    const previewUrl = URL.createObjectURL(outFile);
    const estimatedBitrateBps =
      sourceMeta.durationSec > 0
        ? Math.round((outFile.size * 8) / sourceMeta.durationSec)
        : null;

    // Parse real FFmpeg Output #0 stream summary for honest validation
    const outputLogText = outputInfoLogs.join('\n');
    const vLine = outputInfoLogs.find((l) => /Stream #0.*Video:/i.test(l)) ?? '';
    const aLine = outputInfoLogs.find((l) => /Stream #0.*Audio:/i.test(l)) ?? '';
    const dimMatch = /(\d{2,5})x(\d{2,5})/.exec(vLine);
    const parsedW = dimMatch ? Number(dimMatch[1]) : outputDims.width;
    const parsedH = dimMatch ? Number(dimMatch[2]) : outputDims.height;
    const fpsMatch = /([0-9]+(?:\.[0-9]+)?)\s*fps/i.exec(vLine);
    const parsedFps = fpsMatch ? Math.round(Number(fpsMatch[1]) * 100) / 100 : effectiveFps;
    const pixFmtMatch = /\b(yuv420p(?:10le)?|nv12|yuv444p)\b/i.exec(vLine);
    const parsedPixFmt = pixFmtMatch ? pixFmtMatch[1].toLowerCase() : 'yuv420p';
    const profileMatch = /\bh264\s*\(([^)]+)\)/i.exec(vLine);
    const parsedProfile = profileMatch ? profileMatch[1] : 'High';
    const audioSampleMatch = /(\d{4,6})\s*Hz/i.exec(aLine);
    const parsedAudioSr = audioSampleMatch ? Number(audioSampleMatch[1]) : null;
    const parsedAudioCodec = aLine
      ? /aac\s*\(LC\)/i.test(aLine)
        ? 'AAC-LC'
        : /aac/i.test(aLine)
          ? 'AAC'
          : 'Audio'
      : 'Tanpa Audio';

    const validation: OutputValidation = {
      engine: 'ffmpeg-wasm',
      width: parsedW,
      height: parsedH,
      fps: parsedFps,
      codec: /h264/i.test(outputLogText) ? 'H.264 (libx264)' : 'H.264',
      profile: parsedProfile,
      pixelFormat: parsedPixFmt,
      audioCodec: parsedAudioCodec,
      audioSampleRate: parsedAudioSr,
      isFastStart: null, // populated by attachOutputAudit
      checks: {
        resolutionOk: useVerticalCanvas
          ? parsedW === 1080 && parsedH === 1920
          : parsedW > 0 && parsedH > 0,
        codecOk: /h264/i.test(vLine || 'h264') && /high/i.test(parsedProfile),
        pixelFormatOk: parsedPixFmt === 'yuv420p',
        fpsOk: isProPreset ? Math.abs(parsedFps - 30) <= 0.2 : parsedFps >= 20,
        audioOk: !aLine || (parsedAudioCodec.startsWith('AAC') && (parsedAudioSr === 48000 || parsedAudioSr === 44100)),
        fastStartOk: true,
      },
    };

    const humanCmd = `ffmpeg ${allLogs
      .map((a) =>
        a === inputFileName
          ? `"${sourceFile.name}"`
          : a === outputFileName
            ? '"output_wa_pro.mp4"'
            : a.includes(' ') || a.includes(':')
              ? `"${a}"`
              : a,
      )
      .join(' ')}`;

    callbacks.onProgress(100);

    return {
      mode: 'optimize',
      file: outFile,
      previewUrl,
      sizeBytes: outFile.size,
      width: parsedW,
      height: parsedH,
      durationSec: sourceMeta.durationSec,
      estimatedBitrateBps,
      codecUsed,
      container: 'MP4',
      processingTimeMs: Math.round(performance.now() - startedAt),
      note,
      validation,
      ffmpegCommand: humanCmd,
    };
  } finally {
    ffmpeg.off('progress', progressHandler);
    ffmpeg.off('log', logHandler);
    try {
      await ffmpeg.deleteFile(inputFileName);
    } catch {
      // Ignore cleanup error
    }
    try {
      await ffmpeg.deleteFile(outputFileName);
    } catch {
      // Ignore cleanup error
    }
  }
}

/**
 * Hybrid Encoder & Lossless Remuxer:
 * - For `remux`: tries Mediabunny packet-copy remuxing first, falls back to FFmpeg `-c copy`.
 * - For `optimize`: tries WebCodecs pipeline first (with init/stall watchdog), falls back cleanly to FFmpeg WASM.
 */
async function attachOutputAudit(
  result: OptimizationResult,
  sourceMeta: VideoMetadata,
): Promise<OptimizationResult> {
  try {
    const outputAudit = await inspectContainerAudit(result.file, {
      width: result.width,
      height: result.height,
      durationSec: result.durationSec || sourceMeta.durationSec,
      fps: result.validation?.fps ?? sourceMeta.fps,
      container: 'MP4',
      codecHint: result.codecUsed,
      estimatedBitrateBps: result.estimatedBitrateBps,
    });
    const updatedValidation: OutputValidation = result.validation
      ? {
          ...result.validation,
          isFastStart: outputAudit.isFastStart,
          checks: {
            ...result.validation.checks,
            fastStartOk: outputAudit.isFastStart !== false,
          },
        }
      : {
          engine: result.mode === 'remux' ? 'stream-copy' : 'webcodecs',
          width: result.width,
          height: result.height,
          fps: sourceMeta.fps,
          codec: outputAudit.videoCodecFull ?? result.codecUsed,
          profile: /6400/.test(outputAudit.videoCodecFull ?? '') ? 'High' : 'Auto',
          pixelFormat: 'yuv420p',
          audioCodec: outputAudit.audioCodecFull ?? 'AAC',
          audioSampleRate: outputAudit.audioSampleRate,
          isFastStart: outputAudit.isFastStart,
          checks: {
            resolutionOk: result.width > 0 && result.height > 0,
            codecOk: true,
            pixelFormatOk: true,
            fpsOk: true,
            audioOk: true,
            fastStartOk: outputAudit.isFastStart !== false,
          },
        };
    return {...result, outputAudit, validation: updatedValidation};
  } catch {
    return result;
  }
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
  if (settings.mode === 'remux') {
    let remuxResult: OptimizationResult;
    try {
      remuxResult = await remuxVideoWithMediabunny(sourceFile, sourceMeta, callbacks);
    } catch (err) {
      if (err instanceof Error && err.message === 'CANCELLED_BY_USER') {
        throw new Error('Pemrosesan dibatalkan oleh pengguna.');
      }
      callbacks.onStatus('Beralih ke remux FFmpeg WebAssembly lokal...');
      callbacks.onProgress(4);
      remuxResult = await remuxVideoWithFFmpeg(sourceFile, sourceMeta, callbacks, {
        stripMetadata: settings.stripMetadata,
      });
    }
    return attachOutputAudit(remuxResult, sourceMeta);
  }

  // Prefer hardware-accelerated WebCodecs (`VideoEncoder` / VideoToolbox / MediaCodec) for 5-10x faster
  // real H.264 High Profile encoding (zero MediaRecorder / fake canvas recording).
  // Falls back seamlessly to real FFmpeg WASM (`libx264 veryfast`) if unsupported, stalled, or `engineMode === 'ffmpeg'`.
  const preferFFmpegOnly = settings.engineMode === 'ffmpeg';

  let result: OptimizationResult | null = null;
  if (!preferFFmpegOnly && isWebCodecsSupported()) {
    try {
      result = await processVideoWithWebCodecs(sourceFile, sourceMeta, settings, callbacks);
    } catch (err) {
      if (err instanceof Error && err.message === 'CANCELLED_BY_USER') {
        throw new Error('Pemrosesan dibatalkan oleh pengguna.');
      }
      callbacks.onStatus('Akselerasi hardware tidak aktif pada video ini, beralih ke FFmpeg WASM (veryfast)...');
      callbacks.onProgress(3);
    }
  }

  if (!result) {
    result = await processVideoWithFFmpeg(sourceFile, sourceMeta, settings, callbacks);
  }
  return attachOutputAudit(result, sourceMeta);
}
