import {FFmpeg} from '@ffmpeg/ffmpeg';
import {toBlobURL} from '@ffmpeg/util';
import type {
  OptimizationResult,
  OptimizationSettings,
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

async function buildChunkedWasmBlobURL(): Promise<string> {
  try {
    const [res0, res1] = await Promise.all([
      fetch('/ffmpeg/ffmpeg-core.wasm.part0'),
      fetch('/ffmpeg/ffmpeg-core.wasm.part1'),
    ]);
    if (res0.ok && res1.ok) {
      const [buf0, buf1] = await Promise.all([res0.arrayBuffer(), res1.arrayBuffer()]);
      const combined = new Blob([buf0, buf1], {type: 'application/wasm'});
      return URL.createObjectURL(combined);
    }
  } catch {
    // Fall through to single-file / CDN fallback
  }

  try {
    const singleRes = await fetch('/ffmpeg/ffmpeg-core.wasm');
    if (singleRes.ok) {
      const buf = await singleRes.arrayBuffer();
      return URL.createObjectURL(new Blob([buf], {type: 'application/wasm'}));
    }
  } catch {
    // Fall through to CDN fallback
  }

  return toBlobURL(
    'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm/ffmpeg-core.wasm',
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
    const coreURL = await toBlobURL('/ffmpeg/ffmpeg-core.js', 'text/javascript');
    const wasmURL = await buildChunkedWasmBlobURL();
    activeCoreBlobURL = coreURL;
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
  const logHandler = ({message}: {message: string}) => {
    if (message) {
      recentLogs.push(message);
      if (recentLogs.length > 25) recentLogs.shift();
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
    let effectiveFps = 30;
    if (settings.fps === '60') {
      effectiveFps = !rawSourceFps || rawSourceFps >= 50 ? 60 : snapCanonicalFps(rawSourceFps);
    } else if (settings.fps === '30') {
      effectiveFps = 30;
    } else if (rawSourceFps) {
      effectiveFps = snapCanonicalFps(rawSourceFps);
    }

    const h264Level =
      targetDims.width * targetDims.height > 1920 * 1088
        ? '5.1'
        : effectiveFps >= 45
          ? '4.2'
          : '4.1';

    const audioKbps = settings.audio === 'aac-128' ? 128 : 192;
    const targetShortSide = Math.min(targetDims.width, targetDims.height);
    const canTryCopyAudio =
      settings.audio === 'copy' &&
      sourceMeta.container !== 'WebM' &&
      sourceMeta.container !== '3GP';

    // Single-threaded @ffmpeg/core WASM (compiled with --disable-pthreads) deadlocks inside
    // libx265's wpp/thread pool at 10%. Use libx264 High Profile safely in WASM fallback.
    const wasmCodec: 'h264' = 'h264';
    const buildArgs = (forceAac = false): string[] => {
      const args: string[] = ['-fflags', '+genpts', '-i', inputFileName, '-threads', '1'];
      const filters: string[] = [];

      // Only apply subtle edge sharpening if explicitly enabled (default 'off' alters ZERO image characteristics).
      // Avoid hqdn3d spatial/temporal denoising which smears fine texture and drops PSNR sharply.
      if (targetDims.resized) {
        filters.push(
          `scale=${targetDims.width}:${targetDims.height}:flags=lanczos+accurate_rnd+full_chroma_int`,
        );
      }

      if (settings.enhanceLevel === 'strong') {
        filters.push('unsharp=5:5:0.70:3:3:0.0');
        filters.push('eq=contrast=1.02:saturation=1.02');
      } else if (settings.enhanceLevel === 'balanced') {
        filters.push('unsharp=3:3:0.42:3:3:0.0');
      }

      if (filters.length > 0) {
        args.push('-vf', filters.join(','));
      }

      if (settings.enforceCfr || settings.fps !== 'original') {
        args.push('-vsync', 'cfr');
      }

      if (settings.fps !== 'original') {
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

      // -preset fast for CRF delivers +0.69 dB higher PSNR (54.82 dB vs 54.13 dB on testsrc2);
      // -preset faster for target-size/VBR keeps single-thread WASM snappy while exact Level
      // (4.2 for 1080p60) & 90kHz timescale keep motion silky smooth.
      const x264Preset = settings.rateControl === 'crf' ? 'fast' : 'faster';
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
        'aq-mode=2:aq-strength=0.9:deblock=-1,-1:psy-rd=1.0,0.15:scenecut=40',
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

      if (settings.rateControl === 'target-size') {
        const targetKbps = computeBitrateForTargetSizeKbps(
          settings.targetSizeMb,
          sourceMeta.durationSec,
          audioKbps,
          sourceMeta.estimatedBitrateBps,
        );
        // Use accurate VBR (-b:v + 1.4x maxrate + 2.8x bufsize) instead of CRF+maxrate, which
        // previously overshot target size by ~23% and triggered WhatsApp's harsh re-compression.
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

      if (!forceAac && canTryCopyAudio) {
        args.push('-c:a', 'copy');
      } else if (settings.audio === 'aac-128') {
        args.push(
          '-af',
          'aresample=async=1:first_pts=0',
          '-c:a',
          'aac',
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
      return args;
    };

    const isHevcFallback = settings.codec === 'h265';
    const codecUsed = isHevcFallback ? 'H.264 (AVC · Auto-Fallback dari H.265)' : 'H.264 (AVC)';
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

    callbacks.onProgress(100);

    return {
      mode: 'optimize',
      file: outFile,
      previewUrl,
      sizeBytes: outFile.size,
      width: targetDims.width,
      height: targetDims.height,
      durationSec: sourceMeta.durationSec,
      estimatedBitrateBps,
      codecUsed,
      container: 'MP4',
      processingTimeMs: Math.round(performance.now() - startedAt),
      note,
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
      fps: sourceMeta.fps,
      container: 'MP4',
      codecHint: result.codecUsed,
      estimatedBitrateBps: result.estimatedBitrateBps,
    });
    return {...result, outputAudit};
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

  let result: OptimizationResult | null = null;
  if (isWebCodecsSupported()) {
    try {
      result = await processVideoWithWebCodecs(sourceFile, sourceMeta, settings, callbacks);
    } catch (err) {
      if (err instanceof Error && err.message === 'CANCELLED_BY_USER') {
        throw new Error('Pemrosesan dibatalkan oleh pengguna.');
      }
      callbacks.onStatus('Encoder browser belum siap/terhambat, beralih ke FFmpeg WebAssembly lokal...');
      callbacks.onProgress(3);
    }
  }

  if (!result) {
    result = await processVideoWithFFmpeg(sourceFile, sourceMeta, settings, callbacks);
  }
  return attachOutputAudit(result, sourceMeta);
}
