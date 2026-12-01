import type {CrfPreset, OptimizationSettings, QualityPreset} from '../types/video';

export function makeEven(n: number): number {
  const rounded = Math.round(n);
  return rounded % 2 === 0 ? Math.max(2, rounded) : Math.max(2, rounded - 1);
}

/**
 * Computes exact even target dimensions preserving aspect ratio.
 * - `original`: preserves exact pixel resolution (0 scaling alteration).
 * - `wa-sweetspot`: keeps up to Full HD 1080p without throwing away detail (downscales >1080p e.g. 4K to 1080p so bitrate stays dense).
 * - `restore-hd`: cleanly scales to 1080p for blurry/low-res restoration.
 * - `1080p` / `720p` / `4k`: downscales cleanly without upscaling.
 */
export function computeTargetDimensions(
  sourceW: number,
  sourceH: number,
  preset: QualityPreset,
  _durationSec = 15,
): {width: number; height: number; resized: boolean; downscaled: boolean; upscaled: boolean} {
  const safeW = makeEven(sourceW || 720);
  const safeH = makeEven(sourceH || 1280);

  const needsEvenAdjust = safeW !== sourceW || safeH !== sourceH;

  if (!sourceW || !sourceH || preset === 'original') {
    return {
      width: safeW,
      height: safeH,
      resized: needsEvenAdjust,
      downscaled: false,
      upscaled: false,
    };
  }

  const isPortrait = sourceH >= sourceW;
  const shortSide = isPortrait ? sourceW : sourceH;
  const longSide = isPortrait ? sourceH : sourceW;

  if (preset === 'restore-hd') {
    const targetShort = 1080;
    const targetLong = 1920;
    const scaleFactor = Math.min(targetShort / shortSide, targetLong / longSide);
    const nextW = makeEven(sourceW * scaleFactor);
    const nextH = makeEven(sourceH * scaleFactor);
    const changed = nextW !== sourceW || nextH !== sourceH;
    return {
      width: nextW,
      height: nextH,
      resized: changed,
      downscaled: changed && scaleFactor < 1,
      upscaled: changed && scaleFactor > 1,
    };
  }

  // `wa-sweetspot` keeps native resolution up to 1080p (never degrades crisp 1080p -> 720p!)
  let maxShortSide = 1080;
  let maxLongSide = 1920;

  if (preset === '720p') {
    maxShortSide = 720;
    maxLongSide = 1280;
  } else if (preset === '4k') {
    maxShortSide = 2160;
    maxLongSide = 3840;
  }

  // Never upscale on compression/preservation presets
  if (shortSide <= maxShortSide && longSide <= maxLongSide) {
    return {
      width: safeW,
      height: safeH,
      resized: needsEvenAdjust,
      downscaled: false,
      upscaled: false,
    };
  }

  const scaleFactor = Math.min(maxShortSide / shortSide, maxLongSide / longSide);
  const nextW = makeEven(sourceW * scaleFactor);
  const nextH = makeEven(sourceH * scaleFactor);
  const changed = nextW !== safeW || nextH !== safeH;
  return {
    width: nextW,
    height: nextH,
    resized: changed,
    downscaled: changed,
    upscaled: false,
  };
}

/**
 * Computes optimal video bitrate (kbps) to fit comfortably under targetMb while maximizing quality.
 */
export function computeBitrateForTargetSizeKbps(
  targetMb: number,
  durationSec: number,
  audioKbps: number,
  sourceBitrateBps?: number | null,
): number {
  const safeDuration = Math.max(durationSec || 15, 1);
  // Reserve 4% for MP4 container atom overhead (moov/stbl)
  const targetTotalKbits = targetMb * 0.96 * 1024 * 8;
  const rawVideoKbps = Math.floor(targetTotalKbits / safeDuration - audioKbps);

  // Never inflate bitrate drastically above clean source bitrate
  const maxCeiling =
    sourceBitrateBps && sourceBitrateBps > 0
      ? Math.max(2500, Math.min(14000, Math.round(sourceBitrateBps / 1000)))
      : 12000;

  return Math.max(1200, Math.min(maxCeiling, rawVideoKbps));
}

export function computeWhatsAppSweetSpotKbps(
  durationSec: number,
  audioKbps: number,
  shortSide: number,
): number {
  const effectiveDuration = Math.min(Math.max(durationSec || 15, 3), 30);
  if (shortSide <= 720) {
    const targetTotalKbits = 10.5 * 1024 * 8;
    const budgetVideoKbps = Math.floor(targetTotalKbits / effectiveDuration - audioKbps);
    return Math.max(2200, Math.min(3800, budgetVideoKbps));
  }

  const targetTotalKbits = 13.5 * 1024 * 8;
  const budgetVideoKbps = Math.floor(targetTotalKbits / effectiveDuration - audioKbps);
  return Math.max(3200, Math.min(6000, budgetVideoKbps));
}

export function resolveCrfSpecs(
  preset: CrfPreset,
  shortSide: number,
  codec: 'h264' | 'h265',
): {
  crfH264: number;
  crfH265: number;
  webcodecsQuality: number;
  fallbackVideoKbps: number;
} {
  const scaleFactor = shortSide >= 2160 ? 2.1 : shortSide >= 1080 ? 1.0 : 0.62;
  const hevcEfficiency = codec === 'h265' ? 0.68 : 1.0;

  if (preset === 'lossless-visual') {
    return {
      crfH264: 17,
      crfH265: 19,
      webcodecsQuality: 0.9,
      fallbackVideoKbps: Math.round(5200 * scaleFactor * hevcEfficiency),
    };
  }
  if (preset === 'compact') {
    return {
      crfH264: 22,
      crfH265: 24,
      webcodecsQuality: 0.64,
      fallbackVideoKbps: Math.round(2400 * scaleFactor * hevcEfficiency),
    };
  }
  // 'balanced' -> visually indistinguishable on mobile screens
  return {
    crfH264: 19,
    crfH265: 21,
    webcodecsQuality: 0.78,
    fallbackVideoKbps: Math.round(3500 * scaleFactor * hevcEfficiency),
  };
}

export function estimateEncodedBitrateAndBytes(
  settings: OptimizationSettings,
  durationSec: number,
  targetShortSide: number,
  fps: number,
  sourceBitrateBps?: number | null,
): {videoKbps: number; audioKbps: number; estimatedBytes: number} {
  const audioKbps = settings.audio === 'aac-128' ? 128 : 192;
  let videoKbps = 3500;

  if (settings.rateControl === 'target-size') {
    videoKbps = computeBitrateForTargetSizeKbps(
      settings.targetSizeMb,
      durationSec,
      audioKbps,
      sourceBitrateBps,
    );
  } else if (settings.rateControl === 'crf') {
    videoKbps = resolveCrfSpecs(settings.crfPreset, targetShortSide, settings.codec).fallbackVideoKbps;
  } else {
    if (settings.bitrate === 'wa-1200k') videoKbps = 1200;
    else if (settings.bitrate === 'wa-2200k') videoKbps = 2200;
    else if (settings.bitrate === 'wa-3200k') videoKbps = 3200;
    else if (settings.bitrate === '6m') videoKbps = 6000;
    else if (settings.bitrate === '8m') videoKbps = 8000;
    else if (settings.bitrate === '12m') videoKbps = 12000;
    else if (settings.bitrate === 'auto-hd') {
      videoKbps = targetShortSide >= 1080 ? (fps >= 50 ? 9000 : 7500) : 4500;
    } else {
      videoKbps = computeWhatsAppSweetSpotKbps(durationSec, audioKbps, targetShortSide);
    }
  }

  const totalKbps = videoKbps + audioKbps;
  const estimatedBytes =
    durationSec > 0 ? Math.round(((totalKbps * 1000) / 8) * durationSec) : 0;

  return {videoKbps, audioKbps, estimatedBytes};
}
