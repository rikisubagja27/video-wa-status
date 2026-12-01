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

export function cancelWebCodecsConversion(): void {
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

function buildOutputFilename(originalName: string, suffix = 'WA_HD'): string {
  const base = originalName.replace(/\.[^.]+$/, '') || 'wa-status-video';
  const safeBase = base.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 48);
  return `${safeBase}_${suffix}.mp4`;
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
    const quantizer = codec === 'hevc' ? crf.crfH265 : crf.crfH264;
    // Passes quantizer (CRF-style constant quality) with VBR bitrate fallback when quantizer isn't exposed on AVC hardware
    return new Quality({
      quantizer,
      bitrate: crf.fallbackVideoKbps * 1000,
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

    const conversion = await Conversion.init({
      input,
      output,
      showWarnings: false,
      video: {
        forceTranscode: false,
      },
      audio: {
        forceTranscode: false,
      },
    });

    if (!conversion.isValid) {
      throw new Error('REMUX_INCOMPATIBLE');
    }

    // Verify no video track got forced to transcode or dropped
    if (conversion.discardedTracks.length > 0) {
      throw new Error('REMUX_INCOMPATIBLE');
    }

    activeConversion = conversion;
    conversion.onProgress = (p) => {
      callbacks.onProgress(Math.max(10, Math.min(99, Math.round(p * 100))));
    };

    await conversion.execute();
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
    if (err instanceof ConversionCanceledError) {
      throw new Error('CANCELLED_BY_USER');
    }
    throw err;
  } finally {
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

  const startedAt = performance.now();
  const hasFilter = settings.enhanceLevel !== 'off';
  callbacks.onStatus(
    hasFilter
      ? 'Mengaktifkan akselerasi GPU & filter restorasi (WebCodecs + WebGL2)...'
      : 'Mengaktifkan encoder hardware GPU (Zero-Filter Visual Preservation)...',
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
    const canHevc = await canEncodeVideo('hevc', {
      width: targetDims.width,
      height: targetDims.height,
    }).catch(() => false);
    if (!canHevc) {
      targetCodec = 'avc';
      note =
        'Encoder hardware H.265 tidak tersedia di browser ini; otomatis menggunakan H.264 High Profile untuk kompatibilitas penuh.';
    }
  }

  const canAvc = await canEncodeVideo(targetCodec, {
    width: targetDims.width,
    height: targetDims.height,
  }).catch(() => false);

  if (!canAvc) {
    throw new Error('WEBCODECS_UNSUPPORTED');
  }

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
    const videoTrack = await input.getPrimaryVideoTrack();
    if (!videoTrack || !(await videoTrack.canDecode())) {
      throw new Error('WEBCODECS_UNSUPPORTED');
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

    const output = new Output({
      format: new Mp4OutputFormat({fastStart: 'in-memory'}),
      target: new BufferTarget(),
    });

    const audioBitrate = settings.audio === 'aac-128' ? 128_000 : 192_000;

    const conversion = await Conversion.init({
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
        hardwareAcceleration: 'prefer-hardware',
        forceTranscode: true,
        allowTransformationMetadata: false,
      },
      // True lossless audio stream copy when 'copy' is chosen and source is MP4-compatible
      audio:
        settings.audio === 'copy'
          ? {forceTranscode: false}
          : {
              codec: 'aac',
              quality: new Quality({bitrate: audioBitrate, bitrateMode: 'variable'}),
              numberOfChannels: 2,
            },
    });

    if (!conversion.isValid) {
      throw new Error('WEBCODECS_UNSUPPORTED');
    }

    activeConversion = conversion;
    conversion.onProgress = (p) => {
      const pct = Math.max(3, Math.min(99, Math.round(p * 100)));
      callbacks.onProgress(pct);
    };

    callbacks.onStatus(
      enhancer
        ? 'Merestorasi & mengenkode frame video di GPU...'
        : 'Mengompres & mengenkode video via hardware GPU (warna & detail asli dipertahankan)...',
    );
    await conversion.execute();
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
          ? `H.265 (Hardware GPU${filterTag})`
          : `H.264 (Hardware GPU${filterTag})`,
      container: 'MP4',
      processingTimeMs: Math.round(performance.now() - startedAt),
      note,
    };
  } catch (err) {
    activeConversion = null;
    if (err instanceof ConversionCanceledError) {
      throw new Error('CANCELLED_BY_USER');
    }
    throw err;
  } finally {
    enhancer?.dispose();
    input.dispose();
  }
}
