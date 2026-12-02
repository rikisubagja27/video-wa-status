import {
  ALL_FORMATS,
  BlobSource,
  BufferTarget,
  Conversion,
  ConversionCanceledError,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
  canEncodeVideo,
} from 'mediabunny';
import type {
  OptimizationResult,
  OptimizationSettings,
  VideoMetadata,
} from '../types/video';
import {createGpuFrameEnhancer, type GpuFrameEnhancer} from './gpuFrameEnhancer';
import {
  computeBitrateForTargetSizeKbps,
  computeTargetDimensions,
  computeWhatsAppSweetSpotKbps,
  resolveCrfSpecs,
} from './videoMath';

let activeConversion: Conversion | null = null;
let userCancelledFlag = false;
let hevcRealSupportCache: Promise<boolean> | null = null;

export function cancelWebCodecsConversion(): void {
  userCancelledFlag = true;
  if (activeConversion) {
    activeConversion.cancel().catch(() => {});
    activeConversion = null;
  }
}

export function isWebCodecsSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof VideoEncoder !== 'undefined' &&
    typeof VideoDecoder !== 'undefined' &&
    typeof EncodedVideoChunk !== 'undefined'
  );
}

/**
 * Verifies real HEVC (H.265) hardware/browser encoding by checking `canEncodeVideo('hevc')`
 * AND flushing a single tiny test frame with a strict timeout, because several browsers report
 * `isConfigSupported: true` for HEVC while stalling on `VideoEncoder.encode()`.
 */
export function checkHevcEncodeSupport(width = 1280, height = 720): Promise<boolean> {
  if (!isWebCodecsSupported()) {
    return Promise.resolve(false);
  }
  if (hevcRealSupportCache) {
    return hevcRealSupportCache;
  }

  hevcRealSupportCache = (async () => {
    try {
      const mediabunnyCan = await canEncodeVideo('hevc', {
        width: Math.max(2, width - (width % 2)),
        height: Math.max(2, height - (height % 2)),
      }).catch(() => false);
      if (!mediabunnyCan) return false;

      const probeW = 320;
      const probeH = 240;
      const codecCandidates = ['hvc1.1.6.L93.B0', 'hev1.1.6.L93.B0'];

      for (const codecStr of codecCandidates) {
        const config: VideoEncoderConfig = {
          codec: codecStr,
          width: probeW,
          height: probeH,
          bitrate: 800_000,
          bitrateMode: 'variable',
          hardwareAcceleration: 'no-preference',
        };
        const supported = await VideoEncoder.isConfigSupported(config)
          .then((res) => Boolean(res.supported))
          .catch(() => false);
        if (!supported) continue;

        const flushed = await new Promise<boolean>((resolve) => {
          let settled = false;
          let gotOutput = false;
          const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            try {
              if (encoder.state !== 'closed') encoder.close();
            } catch {
              // Ignore close errors
            }
            resolve(ok);
          };

          const timer = window.setTimeout(() => finish(false), 3000);

          const encoder = new VideoEncoder({
            output: () => {
              gotOutput = true;
            },
            error: () => finish(false),
          });

          try {
            encoder.configure(config);
            const rgba = new Uint8Array(probeW * probeH * 4);
            const frame = new VideoFrame(rgba, {
              format: 'RGBA',
              codedWidth: probeW,
              codedHeight: probeH,
              timestamp: 0,
            });
            encoder.encode(frame, {keyFrame: true});
            frame.close();
            encoder
              .flush()
              .then(() => finish(gotOutput))
              .catch(() => finish(false));
          } catch {
            finish(false);
          }
        });

        if (flushed) return true;
      }

      return false;
    } catch {
      return false;
    }
  })();

  return hevcRealSupportCache;
}

function buildOutputFilename(originalName: string, suffix = 'WA_HD'): string {
  const base = originalName.replace(/\.[^.]+$/, '') || 'wa-status-video';
  const safeBase = base.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48);
  return `${safeBase}_${suffix}.mp4`;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, errorCode: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(new Error(errorCode));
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

async function executeWithStallWatchdog(
  conversion: Conversion,
  callbacks: {onProgress: (percent: number) => void},
  startPercent: number,
  initialTimeoutMs = 12_000,
  idleTimeoutMs = 25_000,
): Promise<void> {
  let highestPercent = startPercent;
  let sawFirstFrameProgress = false;
  let lastProgressTimestamp = performance.now();
  let stalledError: Error | null = null;

  conversion.onProgress = (p: number) => {
    if (!Number.isFinite(p)) return;
    if (p > 0) {
      sawFirstFrameProgress = true;
      lastProgressTimestamp = performance.now();
    }
    const mapped = Math.round(startPercent + p * (99 - startPercent));
    const clamped = Math.max(highestPercent, Math.min(99, mapped));
    if (clamped > highestPercent) {
      highestPercent = clamped;
      callbacks.onProgress(clamped);
    }
  };

  const watchdogId = window.setInterval(() => {
    const now = performance.now();
    const elapsedSinceLast = now - lastProgressTimestamp;
    const limit = sawFirstFrameProgress ? idleTimeoutMs : initialTimeoutMs;
    if (elapsedSinceLast >= limit) {
      stalledError = new Error('WEBCODECS_STALLED');
      window.clearInterval(watchdogId);
      conversion.cancel().catch(() => {});
    }
  }, 1000);

  try {
    await conversion.execute();
    if (stalledError) {
      throw stalledError;
    }
  } catch (err) {
    if (stalledError) {
      throw stalledError;
    }
    throw err;
  } finally {
    window.clearInterval(watchdogId);
  }
}

function resolveVideoQualityObject(
  settings: OptimizationSettings,
  durationSec: number,
  targetShortSide: number,
  fps: number,
  codec: 'avc' | 'hevc',
  sourceBitrateBps: number | null,
): Quality {
  const audioKbps = settings.audio === 'aac-128' ? 128 : 192;

  if (settings.rateControl === 'target-size') {
    const targetKbps = computeBitrateForTargetSizeKbps(
      settings.targetSizeMb,
      durationSec,
      audioKbps,
      sourceBitrateBps,
    );
    return new Quality({
      bitrate: targetKbps * 1000,
      bitrateMode: 'variable',
    });
  }

  if (settings.rateControl === 'crf') {
    const crf = resolveCrfSpecs(
      settings.crfPreset,
      targetShortSide,
      codec === 'hevc' ? 'h265' : 'h264',
    );
    // Standard variable-bitrate target avoids WebCodecs bitrateMode:'quantizer' hangs on AVC/HEVC encoders
    const fpsFactor = fps >= 50 ? 1.28 : 1.0;
    const crfBitrateBps = Math.round(crf.fallbackVideoKbps * fpsFactor * 1000);
    return new Quality({
      bitrate: crfBitrateBps,
      bitrateMode: 'variable',
    });
  }

  // VBR Bitrate mode
  let bps: number;
  if (settings.bitrate === 'wa-1200k') bps = 1_200_000;
  else if (settings.bitrate === 'wa-2200k') bps = 2_200_000;
  else if (settings.bitrate === 'wa-3200k') bps = 3_200_000;
  else if (settings.bitrate === '6m') bps = 6_000_000;
  else if (settings.bitrate === '8m') bps = 8_000_000;
  else if (settings.bitrate === '12m') bps = 12_000_000;
  else if (settings.bitrate === 'auto-hd') {
    bps = targetShortSide >= 1080 ? (fps >= 50 ? 9_000_000 : 7_500_000) : 4_500_000;
  } else {
    bps = computeWhatsAppSweetSpotKbps(durationSec, audioKbps, targetShortSide) * 1000;
  }

  return new Quality({
    bitrate: bps,
    bitrateMode: 'variable',
  });
}

/**
 * Lossless Container Remux (Stream Copy -> MP4 +faststart) without re-encoding video frames.
 */
export async function remuxVideoWithMediabunny(
  sourceFile: File,
  sourceMeta: VideoMetadata,
  callbacks: {
    onProgress: (percent: number) => void;
    onStatus: (message: string) => void;
  },
): Promise<OptimizationResult> {
  userCancelledFlag = false;
  const startedAt = performance.now();
  callbacks.onStatus('Menyalin paket video & audio asli ke kontainer MP4 (Remux 0% loss)...');
  callbacks.onProgress(5);

  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(sourceFile),
  });

  try {
    const output = new Output({
      format: new Mp4OutputFormat({fastStart: 'in-memory'}),
      target: new BufferTarget(),
    });

    const conversion = await withTimeout(
      Conversion.init({
        input,
        output,
        showWarnings: false,
        video: {
          forceTranscode: false,
        },
        audio: {
          forceTranscode: false,
        },
      }),
      12_000,
      'REMUX_TIMEOUT',
    );

    if (userCancelledFlag) {
      await conversion.cancel().catch(() => {});
      throw new Error('CANCELLED_BY_USER');
    }

    if (!conversion.isValid || conversion.discardedTracks.length > 0) {
      throw new Error('REMUX_INCOMPATIBLE');
    }

    activeConversion = conversion;
    callbacks.onProgress(12);

    await executeWithStallWatchdog(conversion, callbacks, 12, 12_000, 20_000);
    activeConversion = null;

    const buffer = output.target.buffer;
    if (!buffer || buffer.byteLength === 0) {
      throw new Error('REMUX_EMPTY_OUTPUT');
    }

    const outFile = new File([buffer], buildOutputFilename(sourceFile.name, 'REMUX_MP4'), {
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
      note: 'Remux MP4 selesai tanpa re-encoding video: 100% piksel, warna, dan ketajaman identik dengan video asli.',
    };
  } catch (err) {
    activeConversion = null;
    if (userCancelledFlag || err instanceof ConversionCanceledError) {
      throw new Error('CANCELLED_BY_USER');
    }
    throw err;
  } finally {
    input.dispose();
  }
}

async function runSingleWebCodecsAttempt(
  sourceFile: File,
  sourceMeta: VideoMetadata,
  settings: OptimizationSettings,
  targetCodec: 'avc' | 'hevc',
  targetDims: {width: number; height: number; resized: boolean; upscaled: boolean},
  targetFps: number | undefined,
  effectiveFps: number,
  targetShortSide: number,
  startedAt: number,
  note: string | undefined,
  callbacks: {
    onProgress: (percent: number) => void;
    onStatus: (message: string) => void;
  },
): Promise<OptimizationResult> {
  const canTarget = await canEncodeVideo(targetCodec, {
    width: targetDims.width,
    height: targetDims.height,
  }).catch(() => false);

  if (!canTarget) {
    throw new Error('WEBCODECS_UNSUPPORTED');
  }

  if (userCancelledFlag) {
    throw new Error('CANCELLED_BY_USER');
  }

  callbacks.onProgress(5);
  callbacks.onStatus('Membaca track video & audio sumber...');

  const videoQuality = resolveVideoQualityObject(
    settings,
    sourceMeta.durationSec,
    targetShortSide,
    effectiveFps,
    targetCodec,
    sourceMeta.estimatedBitrateBps,
  );

  const input = new Input({
    formats: ALL_FORMATS,
    source: new BlobSource(sourceFile),
  });

  let enhancer: GpuFrameEnhancer | null = null;

  try {
    const videoTrack = await withTimeout(
      input.getPrimaryVideoTrack(),
      8_000,
      'WEBCODECS_TRACK_TIMEOUT',
    );
    if (!videoTrack || !(await videoTrack.canDecode())) {
      throw new Error('WEBCODECS_UNSUPPORTED');
    }

    const audioTrack = await input.getPrimaryAudioTrack().catch(() => null);
    const sourceAudioCodec = audioTrack ? await audioTrack.getCodec().catch(() => null) : null;
    const canCopyAudio =
      settings.audio === 'copy' &&
      (sourceAudioCodec === 'aac' || sourceAudioCodec === 'mp3');

    if (userCancelledFlag) {
      throw new Error('CANCELLED_BY_USER');
    }

    // Only instantiate WebGL2 shader when user explicitly selects enhancement (never alter colors/contrast when 'off')
    const shouldUseGpuShader = settings.enhanceLevel !== 'off' || targetDims.upscaled;
    if (shouldUseGpuShader) {
      enhancer = createGpuFrameEnhancer(
        targetDims.width,
        targetDims.height,
        settings.enhanceLevel,
      );
    }

    callbacks.onProgress(8);
    callbacks.onStatus(
      `Menginisialisasi pipeline encoder ${targetCodec === 'hevc' ? 'H.265/HEVC' : 'H.264 High'}...`,
    );

    const output = new Output({
      format: new Mp4OutputFormat({fastStart: 'in-memory'}),
      target: new BufferTarget(),
    });

    const audioBitrate = settings.audio === 'aac-128' ? 128_000 : 192_000;

    // Leave hardwareAcceleration on 'no-preference' per Mediabunny recommendation to avoid
    // browser hardware-encoder deadlocks during probe & execute on Safari/Chrome/VMs.
    const conversion = await withTimeout(
      Conversion.init({
        input,
        output,
        showWarnings: false,
        video: {
          codec: targetCodec,
          quality: videoQuality,
          ...(enhancer
            ? {
                process: (sample) => enhancer!.processSample(sample),
                processedWidth: targetDims.width,
                processedHeight: targetDims.height,
              }
            : targetDims.resized
              ? {width: targetDims.width, height: targetDims.height, fit: 'contain'}
              : {}),
          ...(targetFps ? {frameRate: targetFps} : {}),
          keyFrameInterval: 2,
          hardwareAcceleration: 'no-preference',
          forceTranscode: true,
          allowTransformationMetadata: false,
        },
        audio: canCopyAudio
          ? {forceTranscode: false}
          : {
              codec: 'aac',
              quality: new Quality({bitrate: audioBitrate, bitrateMode: 'variable'}),
              numberOfChannels: 2,
            },
      }),
      targetCodec === 'hevc' ? 8_000 : 12_000,
      'WEBCODECS_INIT_TIMEOUT',
    );

    if (userCancelledFlag) {
      await conversion.cancel().catch(() => {});
      throw new Error('CANCELLED_BY_USER');
    }

    if (!conversion.isValid) {
      throw new Error('WEBCODECS_UNSUPPORTED');
    }

    activeConversion = conversion;
    callbacks.onProgress(10);
    callbacks.onStatus(
      enhancer
        ? `Merestorasi & mengenkode frame GPU (${targetCodec === 'hevc' ? 'H.265' : 'H.264'})...`
        : `Mengompres & mengenkode video (${targetCodec === 'hevc' ? 'H.265/HEVC' : 'H.264 High'} · Tanpa Ubah Gambar)...`,
    );

    const initialTimeout = targetCodec === 'hevc' ? 7_000 : 12_000;
    await executeWithStallWatchdog(conversion, callbacks, 10, initialTimeout, 25_000);
    activeConversion = null;

    const buffer = output.target.buffer;
    if (!buffer || buffer.byteLength === 0) {
      throw new Error('WEBCODECS_EMPTY_OUTPUT');
    }

    const outFile = new File([buffer], buildOutputFilename(sourceFile.name), {
      type: 'video/mp4',
      lastModified: Date.now(),
    });
    const previewUrl = URL.createObjectURL(outFile);
    const estimatedBitrateBps =
      sourceMeta.durationSec > 0
        ? Math.round((outFile.size * 8) / sourceMeta.durationSec)
        : null;

    callbacks.onProgress(100);

    const filterTag = enhancer
      ? settings.enhanceLevel === 'strong'
        ? ' + Restorasi GPU'
        : ' + CAS Sharpen'
      : ' · Asli Tanpa Filter';

    return {
      mode: 'optimize',
      file: outFile,
      previewUrl,
      sizeBytes: outFile.size,
      width: targetDims.width,
      height: targetDims.height,
      durationSec: sourceMeta.durationSec,
      estimatedBitrateBps,
      codecUsed:
        targetCodec === 'hevc'
          ? `H.265 (WebCodecs${filterTag})`
          : `H.264 (WebCodecs${filterTag})`,
      container: 'MP4',
      processingTimeMs: Math.round(performance.now() - startedAt),
      note,
    };
  } catch (err) {
    activeConversion = null;
    if (userCancelledFlag || err instanceof ConversionCanceledError) {
      throw new Error('CANCELLED_BY_USER');
    }
    throw err;
  } finally {
    enhancer?.dispose();
    input.dispose();
  }
}

export async function processVideoWithWebCodecs(
  sourceFile: File,
  sourceMeta: VideoMetadata,
  settings: OptimizationSettings,
  callbacks: {
    onProgress: (percent: number) => void;
    onStatus: (message: string) => void;
  },
): Promise<OptimizationResult> {
  if (!isWebCodecsSupported()) {
    throw new Error('WEBCODECS_UNSUPPORTED');
  }

  userCancelledFlag = false;
  const startedAt = performance.now();
  const hasFilter = settings.enhanceLevel !== 'off';
  callbacks.onStatus(
    hasFilter
      ? 'Memeriksa dukungan GPU & filter restorasi (WebCodecs + WebGL2)...'
      : 'Memeriksa dukungan encoder hardware (Zero-Filter Preservation)...',
  );
  callbacks.onProgress(2);

  const targetDims = computeTargetDimensions(
    sourceMeta.width,
    sourceMeta.height,
    settings.quality,
    sourceMeta.durationSec,
  );

  // Determine target FPS (never upsample)
  let targetFps: number | undefined;
  if (settings.fps === '30') {
    targetFps = 30;
  } else if (settings.fps === '60') {
    if (!sourceMeta.fps || sourceMeta.fps >= 50) {
      targetFps = 60;
    }
  } else if (settings.enforceCfr && sourceMeta.fps) {
    targetFps = Math.min(60, Math.max(24, Math.round(sourceMeta.fps)));
  }

  const effectiveFps = targetFps ?? Math.round(sourceMeta.fps || 30);
  const targetShortSide = Math.min(targetDims.width, targetDims.height);

  let targetCodec: 'avc' | 'hevc' = settings.codec === 'h265' ? 'hevc' : 'avc';
  let note: string | undefined;

  if (targetCodec === 'hevc') {
    callbacks.onStatus('Menguji kesiapan hardware encoder H.265/HEVC di perangkat...');
    const realHevcSupported = await checkHevcEncodeSupport(targetDims.width, targetDims.height);
    if (!realHevcSupported) {
      targetCodec = 'avc';
      note =
        'Encoder hardware H.265/HEVC tidak tersedia atau tidak aktif di browser ini; otomatis beralih ke H.264 High Profile agar proses lancar dan kompatibel penuh.';
    }
  }

  try {
    return await runSingleWebCodecsAttempt(
      sourceFile,
      sourceMeta,
      settings,
      targetCodec,
      targetDims,
      targetFps,
      effectiveFps,
      targetShortSide,
      startedAt,
      note,
      callbacks,
    );
  } catch (err) {
    if (err instanceof Error && err.message === 'CANCELLED_BY_USER') {
      throw err;
    }
    // If WebCodecs HEVC failed or stalled on this video, immediately retry WebCodecs H.264 before slow WASM fallback
    if (targetCodec === 'hevc') {
      callbacks.onStatus(
        'Encoder H.265 terhenti di browser ini, langsung melanjutkan dengan WebCodecs H.264 High Profile...',
      );
      callbacks.onProgress(4);
      const fallbackNote =
        'Encoder H.265 gagal/terhambat pada video ini; otomatis diproses dengan H.264 High Profile agar cepat dan bebas macet.';
      return await runSingleWebCodecsAttempt(
        sourceFile,
        sourceMeta,
        settings,
        'avc',
        targetDims,
        targetFps,
        effectiveFps,
        targetShortSide,
        startedAt,
        fallbackNote,
        callbacks,
      );
    }
    throw err;
  }
}
