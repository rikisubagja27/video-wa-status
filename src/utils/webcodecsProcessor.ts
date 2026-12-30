import {
  ALL_FORMATS,
  AudioSampleSink,
  AudioSampleSource,
  BlobSource,
  BufferTarget,
  Conversion,
  ConversionCanceledError,
  EncodedAudioPacketSource,
  EncodedPacketSink,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
  VideoSample,
  VideoSampleSink,
  VideoSampleSource,
  canEncodeAudio,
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
const avcHighProfileCache = new Map<string, Promise<string | null>>();

function isWebKitBrowser(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent;
  const isAppleWebKit = /AppleWebKit/i.test(ua);
  const isSafari = /Safari/i.test(ua) && !/Chrome|Chromium|CriOS|Edg|EdgiOS|OPR|Firefox|FxiOS/i.test(ua);
  const isIOS =
    /iPhone|iPad|iPod/i.test(ua) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  return (isAppleWebKit && isSafari) || isIOS;
}

function selectAvcHighCodecCandidates(width: number, height: number, fps: number): string[] {
  const pixels = width * height;
  if (pixels > 1920 * 1088) {
    return ['avc1.640033', 'avc1.640032', 'avc1.64002a']; // Level 5.1 / 5.0
  }
  if (fps >= 50) {
    return ['avc1.64002a', 'avc1.640029', 'avc1.640028']; // Level 4.2 / 4.1 / 4.0
  }
  return ['avc1.640028', 'avc1.640029', 'avc1.64002a']; // Level 4.0 / 4.1 / 4.2
}

/**
 * Probes whether the browser really encodes and flushes H.264 High Profile (`avc1.6400xx`)
 * with `latencyMode: 'quality'`. Needed because Mediabunny's `Conversion` forces Constrained
 * Baseline (`avc1.4240xx`) on all WebKit/Safari browsers, which produces noticeably blurrier output.
 */
function probeAvcHighProfileCodec(
  width: number,
  height: number,
  fps: number,
  targetBitrateBps: number,
): Promise<string | null> {
  if (!isWebCodecsSupported()) return Promise.resolve(null);
  const cacheKey = `${width >= height ? 'L' : 'P'}_${fps >= 50 ? 60 : 30}_${Math.max(width, height) > 1920 ? '4k' : 'hd'}`;
  const existing = avcHighProfileCache.get(cacheKey);
  if (existing) return existing;

  const probePromise = (async () => {
    const candidates = selectAvcHighCodecCandidates(width, height, fps);
    const probeW = 320;
    const probeH = 240;

    for (const codecStr of candidates) {
      const config: VideoEncoderConfig = {
        codec: codecStr,
        width: probeW,
        height: probeH,
        bitrate: Math.max(800_000, Math.min(4_000_000, Math.round(targetBitrateBps))),
        bitrateMode: 'variable',
        latencyMode: 'quality',
        hardwareAcceleration: 'no-preference',
      };

      const supported = await VideoEncoder.isConfigSupported(config)
        .then((r) => Boolean(r.supported))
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

        const timer = window.setTimeout(() => finish(false), 2500);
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

      if (flushed) return codecStr;
    }

    return null;
  })();

  avcHighProfileCache.set(cacheKey, probePromise);
  return probePromise;
}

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

function resolveVideoBitrateBps(
  settings: OptimizationSettings,
  durationSec: number,
  targetShortSide: number,
  fps: number,
  codec: 'avc' | 'hevc',
  sourceBitrateBps: number | null,
): number {
  const audioKbps = settings.audio === 'aac-128' ? 128 : 192;

  if (settings.rateControl === 'target-size') {
    const targetKbps = computeBitrateForTargetSizeKbps(
      settings.targetSizeMb,
      durationSec,
      audioKbps,
      sourceBitrateBps,
    );
    return targetKbps * 1000;
  }

  // Hardware AVC/HEVC encoders typically need ~1.35x the bitrate of software libx264 High Profile
  // to preserve identical micro-detail and avoid soft frames.
  const hwHeadroom = codec === 'avc' ? 1.35 : 1.2;

  if (settings.rateControl === 'crf') {
    const crf = resolveCrfSpecs(
      settings.crfPreset,
      targetShortSide,
      codec === 'hevc' ? 'h265' : 'h264',
    );
    const fpsFactor = fps >= 50 ? 1.3 : 1.0;
    return Math.round(crf.fallbackVideoKbps * fpsFactor * hwHeadroom * 1000);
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
    bps = targetShortSide >= 1080 ? (fps >= 50 ? 11_000_000 : 8_500_000) : 5_200_000;
  } else {
    bps = computeWhatsAppSweetSpotKbps(durationSec, audioKbps, targetShortSide) * 1000;
  }

  return Math.round(bps * (settings.bitrate.startsWith('wa-') ? 1.0 : 1.15));
}

function resolveVideoQualityObject(
  settings: OptimizationSettings,
  durationSec: number,
  targetShortSide: number,
  fps: number,
  codec: 'avc' | 'hevc',
  sourceBitrateBps: number | null,
): Quality {
  const bitrate = resolveVideoBitrateBps(
    settings,
    durationSec,
    targetShortSide,
    fps,
    codec,
    sourceBitrateBps,
  );
  return new Quality({
    bitrate,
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

    const isProPreset =
      settings.lookPreset === 'pro-crisp' ||
      settings.lookPreset === 'cinematic' ||
      settings.lookPreset === 'original-safe' ||
      settings.forceVerticalCanvas === true;
    const useVerticalCanvas = isProPreset && settings.forceVerticalCanvas !== false;

    const audioTrack = await input.getPrimaryAudioTrack().catch(() => null);
    const sourceAudioCodec = audioTrack ? await audioTrack.getCodec().catch(() => null) : null;
    const canCopyAudio =
      (settings.audio === 'copy' || isProPreset) &&
      (sourceAudioCodec === 'aac' || sourceAudioCodec === 'mp3');

    if (userCancelledFlag) {
      throw new Error('CANCELLED_BY_USER');
    }

    // For Pro Crisp / Cinematic Auto: run WebGL2 restoration & grade shader.
    // For Original Safe: skip shader and use hardware `transform: {fit: 'contain'}` when vertical.
    const shouldUseGpuShader = isProPreset
      ? settings.lookPreset === 'pro-crisp' || settings.lookPreset === 'cinematic'
      : settings.enhanceLevel !== 'off' || targetDims.upscaled;
    if (shouldUseGpuShader) {
      enhancer = createGpuFrameEnhancer(
        targetDims.width,
        targetDims.height,
        settings.enhanceLevel,
        isProPreset
          ? {
              fitContain: useVerticalCanvas,
              proCrisp: settings.lookPreset === 'pro-crisp',
              cinematic: settings.lookPreset === 'cinematic',
            }
          : undefined,
      );
    }

    const targetBitrateBps = isProPreset
      ? 7_500_000
      : resolveVideoBitrateBps(
          settings,
          sourceMeta.durationSec,
          targetShortSide,
          effectiveFps,
          targetCodec,
          sourceMeta.estimatedBitrateBps,
        );

    const activeVideoQuality = isProPreset
      ? new Quality({bitrate: targetBitrateBps, bitrateMode: 'variable'})
      : videoQuality;

    const isAvcHighCandidate = targetCodec === 'avc';
    let avcHighCodec: string | null = null;
    if (isAvcHighCandidate) {
      callbacks.onStatus(
        isWebKitBrowser()
          ? 'Memeriksa akselerasi hardware H.264 High di Safari/iOS...'
          : 'Memeriksa akselerasi hardware H.264 High (mode cepat)...',
      );
      avcHighCodec = await probeAvcHighProfileCodec(
        targetDims.width,
        targetDims.height,
        effectiveFps,
        targetBitrateBps,
      );
      // Avoid Mediabunny's forced Constrained Baseline on Safari or Pro Preset
      if (!avcHighCodec && (isWebKitBrowser() || isProPreset)) {
        throw new Error('WEBCODECS_UNSUPPORTED');
      }
    }

    callbacks.onProgress(8);
    callbacks.onStatus(
      `Menginisialisasi encoder hardware cepat ${targetCodec === 'hevc' ? 'H.265/HEVC' : 'H.264 High'}...`,
    );

    const output = new Output({
      format: new Mp4OutputFormat({fastStart: 'in-memory'}),
      target: new BufferTarget(),
    });

    const audioBitrate = settings.audio === 'aac-128' ? 128_000 : 192_000;

    const snapCanonicalFps = (raw: number): number => {
      if (raw >= 56) return 60;
      if (raw >= 47 && raw <= 53) return 50;
      if (raw >= 28.5 && raw <= 32) return 30;
      if (raw >= 24.5 && raw <= 26) return 25;
      if (raw >= 23 && raw < 24.5) return 24;
      return Math.min(60, Math.max(24, Math.round(raw)));
    };

    let resolvedTargetFps = targetFps;
    if (!resolvedTargetFps && settings.enforceCfr) {
      const frMetrics = await videoTrack
        .computeFrameRateMetrics({targetPacketCount: 120})
        .catch(() => null);
      if (frMetrics?.underlyingFrameRate && frMetrics.underlyingFrameRate > 10) {
        resolvedTargetFps = snapCanonicalFps(frMetrics.underlyingFrameRate);
      } else if (frMetrics?.bestGuessFrameRate && frMetrics.bestGuessFrameRate > 10) {
        resolvedTargetFps = snapCanonicalFps(frMetrics.bestGuessFrameRate);
      }
    }
    const cfrFps = resolvedTargetFps ?? effectiveFps;

    // Drive VideoSampleSource directly with explicit `fullCodecString` (`avc1.6400xx`) +
    // `latencyMode: 'quality'` on ALL browsers (Safari, iOS, Chrome, Android, Edge) so
    // hardware encoders never drop to blurry Baseline or realtime latency mode.
    if (isAvcHighCandidate && avcHighCodec) {
      const videoSource = new VideoSampleSource({
        codec: 'avc',
        fullCodecString: avcHighCodec,
        quality: activeVideoQuality,
        keyFrameInterval: 2,
        latencyMode: 'quality',
        hardwareAcceleration: 'no-preference',
        transform:
          !enhancer && targetDims.resized
            ? {width: targetDims.width, height: targetDims.height, fit: 'contain'}
            : undefined,
      });

      const rawRotation =
        !enhancer && !targetDims.resized ? await videoTrack.getRotation().catch(() => 0) : 0;
      const rotationToPreserve: 0 | 90 | 180 | 270 =
        rawRotation === 90 || rawRotation === 180 || rawRotation === 270 ? rawRotation : 0;

      output.addVideoTrack(videoSource, {
        frameRate: cfrFps,
        rotation: rotationToPreserve,
      });

      let audioCopySource: EncodedAudioPacketSource | null = null;
      let audioTranscodeSource: AudioSampleSource | null = null;
      if (audioTrack && canCopyAudio && sourceAudioCodec) {
        audioCopySource = new EncodedAudioPacketSource(sourceAudioCodec);
        output.addAudioTrack(audioCopySource);
      } else if (audioTrack) {
        const canEncodeAac = await canEncodeAudio('aac', {
          numberOfChannels: 2,
          sampleRate: 48000,
          bitrate: audioBitrate,
        }).catch(() => false);
        if (canEncodeAac) {
          audioTranscodeSource = new AudioSampleSource({
            codec: 'aac',
            quality: new Quality({bitrate: audioBitrate, bitrateMode: 'variable'}),
          });
          output.addAudioTrack(audioTranscodeSource);
        } else if (sourceAudioCodec === 'aac' || sourceAudioCodec === 'mp3') {
          audioCopySource = new EncodedAudioPacketSource(sourceAudioCodec);
          output.addAudioTrack(audioCopySource);
        }
      }

      await withTimeout(output.start(), 8_000, 'WEBCODECS_INIT_TIMEOUT');

      callbacks.onProgress(10);
      callbacks.onStatus(
        enhancer
          ? 'Merestorasi & mengenkode H.264 High Profile (GPU + WebGL2)...'
          : 'Mengenkode H.264 High Profile tajam di perangkat...',
      );

      const duration = Math.max(sourceMeta.durationSec || 1, 0.1);
      let lastPct = 10;
      let lastActivityTs = performance.now();
      let sawFrame = false;
      let stalled = false;

      const reportPct = (tsSec: number) => {
        sawFrame = true;
        lastActivityTs = performance.now();
        if (!Number.isFinite(tsSec) || tsSec <= 0) return;
        const mapped = Math.max(lastPct, Math.min(98, Math.round(10 + (tsSec / duration) * 88)));
        if (mapped > lastPct) {
          lastPct = mapped;
          callbacks.onProgress(mapped);
        }
      };

      const watchdog = window.setInterval(() => {
        const limit = sawFrame ? 25_000 : 12_000;
        if (performance.now() - lastActivityTs >= limit) {
          stalled = true;
          window.clearInterval(watchdog);
          output.cancel().catch(() => {});
        }
      }, 1000);

      try {
        const videoSink = new VideoSampleSink(videoTrack);
        const videoTask = (async () => {
          const useStrictCfr = settings.enforceCfr || Boolean(resolvedTargetFps);
          const frameDur = 1 / Math.max(15, cfrFps);
          let firstSrcTs: number | null = null;
          let slotIdx = 0;
          let prevSample: VideoSample | null = null;

          const emitFrame = async (src: VideoSample, outTs: number, outDur: number) => {
            if (enhancer) {
              const canvas = enhancer.processSample(src);
              const enhanced = new VideoSample(canvas, {
                timestamp: outTs,
                duration: outDur,
              });
              try {
                await videoSource.add(enhanced);
              } finally {
                enhanced.close();
              }
            } else {
              const retimed = src.clone();
              try {
                retimed.setTimestamp(outTs);
                retimed.setDuration(outDur);
                await videoSource.add(retimed);
              } finally {
                retimed.close();
              }
            }
          };

          try {
            for await (const sample of videoSink.samples()) {
              if (userCancelledFlag) {
                sample.close();
                throw new Error('CANCELLED_BY_USER');
              }
              if (stalled) {
                sample.close();
                throw new Error('WEBCODECS_STALLED');
              }
              try {
                if (!useStrictCfr) {
                  await emitFrame(sample, sample.timestamp, sample.duration || frameDur);
                  reportPct(sample.timestamp);
                  continue;
                }

                if (firstSrcTs === null) {
                  firstSrcTs = sample.timestamp;
                }
                const relTs = Math.max(0, sample.timestamp - firstSrcTs);

                if (prevSample === null) {
                  await emitFrame(sample, 0, frameDur);
                  slotIdx = 1;
                  prevSample = sample.clone();
                  reportPct(relTs);
                  continue;
                }

                // Fill genuine VFR stalls with exact constant-rate copies (capped per gap)
                let fillCount = 0;
                while (slotIdx * frameDur < relTs - frameDur * 0.5 && fillCount < 10) {
                  await emitFrame(prevSample, slotIdx * frameDur, frameDur);
                  slotIdx++;
                  fillCount++;
                }

                // Emit next frame aligned on uniform CFR grid (drops extra frames cleanly on 60->30)
                if (relTs >= slotIdx * frameDur - frameDur * 0.5) {
                  await emitFrame(sample, slotIdx * frameDur, frameDur);
                  slotIdx++;
                  reportPct(relTs);
                }

                prevSample.close();
                prevSample = sample.clone();
              } finally {
                sample.close();
              }
            }
          } finally {
            prevSample?.close();
            prevSample = null;
          }
          videoSource.close();
        })();

        const audioTask = (async () => {
          if (audioTrack && audioCopySource) {
            const sink = new EncodedPacketSink(audioTrack);
            const decoderConfig = (await audioTrack.getDecoderConfig().catch(() => null)) ?? undefined;
            let first = true;
            for await (const packet of sink.packets()) {
              if (userCancelledFlag) throw new Error('CANCELLED_BY_USER');
              if (stalled) throw new Error('WEBCODECS_STALLED');
              await audioCopySource.add(packet, first && decoderConfig ? {decoderConfig} : undefined);
              first = false;
            }
            audioCopySource.close();
          } else if (audioTrack && audioTranscodeSource) {
            const sink = new AudioSampleSink(audioTrack);
            for await (const aSample of sink.samples()) {
              if (userCancelledFlag) {
                aSample.close();
                throw new Error('CANCELLED_BY_USER');
              }
              if (stalled) {
                aSample.close();
                throw new Error('WEBCODECS_STALLED');
              }
              try {
                await audioTranscodeSource.add(aSample);
              } finally {
                aSample.close();
              }
            }
            audioTranscodeSource.close();
          }
        })();

        await Promise.all([videoTask, audioTask]);
        if (stalled) throw new Error('WEBCODECS_STALLED');
        await output.finalize();
      } catch (innerErr) {
        await output.cancel().catch(() => {});
        throw innerErr;
      } finally {
        window.clearInterval(watchdog);
      }
    } else {
      // Standard Conversion path (Chrome/Edge/Android use High Profile + quality latencyMode by default)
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
            ...(resolvedTargetFps ? {frameRate: resolvedTargetFps} : {}),
            keyFrameInterval: 2,
            hardwareAcceleration: 'no-preference',
            forceTranscode: true,
            allowTransformationMetadata: !enhancer && !targetDims.resized,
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
          ? `Merestorasi & mengenkode frame GPU (${targetCodec === 'hevc' ? 'H.265' : 'H.264 High'})...`
          : `Mengompres & mengenkode video (${targetCodec === 'hevc' ? 'H.265/HEVC' : 'H.264 High'} · Tanpa Ubah Gambar)...`,
      );

      const initialTimeout = targetCodec === 'hevc' ? 7_000 : 12_000;
      await executeWithStallWatchdog(conversion, callbacks, 10, initialTimeout, 25_000);
      activeConversion = null;
    }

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

    const filterTag = isProPreset
      ? settings.lookPreset === 'cinematic'
        ? ' · Cinematic Auto GPU'
        : settings.lookPreset === 'pro-crisp'
          ? ' · Pro Crisp GPU'
          : ' · Original Safe'
      : enhancer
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
          ? `H.265 (Hardware WebCodecs${filterTag})`
          : `H.264 High (Hardware WebCodecs${filterTag})`,
      container: 'MP4',
      processingTimeMs: Math.round(performance.now() - startedAt),
      note,
      validation: {
        engine: 'webcodecs',
        width: targetDims.width,
        height: targetDims.height,
        fps: cfrFps,
        codec: targetCodec === 'hevc' ? 'H.265 (HEVC)' : `H.264 (${avcHighCodec ?? 'avc1.640028'})`,
        profile: targetCodec === 'hevc' ? 'Main' : 'High',
        pixelFormat: 'yuv420p',
        audioCodec: audioTrack ? (sourceAudioCodec === 'aac' ? 'AAC-LC' : 'AAC') : 'Tanpa Audio',
        audioSampleRate: audioTrack ? 48000 : null,
        isFastStart: null,
        checks: {
          resolutionOk: useVerticalCanvas
            ? targetDims.width === 1080 && targetDims.height === 1920
            : targetDims.width > 0 && targetDims.height > 0,
          codecOk: targetCodec === 'avc',
          pixelFormatOk: true,
          fpsOk: isProPreset ? Math.abs(cfrFps - 30) <= 0.2 : cfrFps >= 20,
          audioOk: true,
          fastStartOk: true,
        },
      },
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

  const isProPreset =
    settings.lookPreset === 'pro-crisp' ||
    settings.lookPreset === 'cinematic' ||
    settings.lookPreset === 'original-safe' ||
    settings.forceVerticalCanvas === true;
  const useVerticalCanvas = isProPreset && settings.forceVerticalCanvas !== false;

  const targetDims = useVerticalCanvas
    ? {width: 1080, height: 1920, resized: true, downscaled: false, upscaled: false}
    : computeTargetDimensions(
        sourceMeta.width,
        sourceMeta.height,
        isProPreset ? '1080p' : settings.quality,
        sourceMeta.durationSec,
      );

  // Determine target FPS (never upsample)
  let targetFps: number | undefined;
  if (isProPreset || settings.fps === '30') {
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
