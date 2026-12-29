export type TabId = 'home' | 'optimizer' | 'history' | 'guide' | 'settings';

export type EncodeMode = 'preserve' | 'remux' | 'optimize';

export type TargetPlatform = 'whatsapp' | 'reels-tiktok';

export type QualityPreset =
  | 'wa-sweetspot'
  | 'restore-hd'
  | 'original'
  | '1080p'
  | '720p'
  | '4k';

export type VideoCodec = 'h264' | 'h265';

export type AudioMode = 'aac-192' | 'aac-128' | 'copy';

export type RateControlMode = 'target-size' | 'crf' | 'vbr';

export type TargetSizeMb = 8 | 10 | 12 | 14;

export type CrfPreset = 'lossless-visual' | 'balanced' | 'compact';

export type BitrateMode =
  | 'wa-1200k'
  | 'wa-2200k'
  | 'wa-3200k'
  | 'wa-auto'
  | 'auto-hd'
  | '6m'
  | '8m'
  | '12m';

export type FpsOption = 'original' | '30' | '60';

export type EnhanceLevel = 'off' | 'balanced' | 'strong';

export type CheckStatus = 'pass' | 'warn' | 'fail';

export interface ContainerCheckItem {
  id: string;
  label: string;
  value: string;
  status: CheckStatus;
  detail: string;
}

export interface PlatformAuditReport {
  platform: TargetPlatform;
  score: number;
  label: string;
  summary: string;
  checks: ContainerCheckItem[];
  needsContainerRepair: boolean;
  needsTranscode: boolean;
}

export interface ContainerAudit {
  majorBrand: string | null;
  compatibleBrands: string[];
  topLevelBoxes: string[];
  moovOffset: number | null;
  mdatOffset: number | null;
  isFastStart: boolean | null;
  encoderTag: string | null;
  videoCodecFull: string | null;
  audioCodecFull: string | null;
  audioSampleRate: number | null;
  audioChannels: number | null;
  colorSpaceLabel: string;
  isHdr: boolean;
  rotation: number;
  isVfrSuspected: boolean | null;
  videoTrackCount: number;
  audioTrackCount: number;
  extraTrackCount: number;
  hasSubtitleOrDataTrack: boolean;
  reports: Record<TargetPlatform, PlatformAuditReport>;
}

export interface VideoMetadata {
  name: string;
  sizeBytes: number;
  durationSec: number;
  width: number;
  height: number;
  fps: number | null;
  mimeType: string;
  container: string;
  codecHint: string | null;
  aspectRatioLabel: string;
  estimatedBitrateBps: number | null;
  containerAudit?: ContainerAudit;
}

export interface DeviceCapabilities {
  isIOS: boolean;
  isSafari: boolean;
  isStandalone: boolean;
  supportsWebShareFiles: boolean;
  supportsWasm: boolean;
  deviceMemoryGB: number | null;
  supports4KProcessing: boolean;
}

export interface OptimizationRecommendation {
  recommendedMode: EncodeMode;
  recommendedPreset: QualityPreset;
  recommendedCodec: VideoCodec;
  recommendedRateControl: RateControlMode;
  recommendedTargetSizeMb: TargetSizeMb;
  recommendedCrf: CrfPreset;
  recommendedBitrate: BitrateMode;
  recommendedFps: FpsOption;
  recommendedAudio: AudioMode;
  recommendedEnhance: EnhanceLevel;
  headline: string;
  reasons: string[];
  statusDurationWarning: string | null;
}

export type LookPreset = 'pro-crisp' | 'cinematic' | 'original-safe';

export type JobStatus = 'idle' | 'queued' | 'processing' | 'done' | 'failed';

export interface OutputValidation {
  engine: 'ffmpeg-wasm' | 'webcodecs' | 'stream-copy' | 'original';
  width: number;
  height: number;
  fps: number | null;
  codec: string;
  profile: string;
  pixelFormat: string;
  audioCodec: string;
  audioSampleRate: number | null;
  isFastStart: boolean | null;
  checks: {
    resolutionOk: boolean;
    codecOk: boolean;
    pixelFormatOk: boolean;
    fpsOk: boolean;
    audioOk: boolean;
    fastStartOk: boolean;
  };
}

export interface OptimizationSettings {
  mode: EncodeMode;
  targetPlatform?: TargetPlatform;
  lookPreset?: LookPreset;
  forceVerticalCanvas?: boolean;
  engineMode?: 'fast' | 'ffmpeg';
  stripMetadata?: boolean;
  quality: QualityPreset;
  codec: VideoCodec;
  audio: AudioMode;
  rateControl: RateControlMode;
  targetSizeMb: TargetSizeMb;
  crfPreset: CrfPreset;
  bitrate: BitrateMode;
  fps: FpsOption;
  enforceCfr: boolean;
  lanczosSharpen: boolean;
  enhanceLevel: EnhanceLevel;
}

export interface OptimizationResult {
  mode: EncodeMode;
  file: File;
  previewUrl: string;
  sizeBytes: number;
  width: number;
  height: number;
  durationSec: number;
  estimatedBitrateBps: number | null;
  codecUsed: string;
  container: string;
  processingTimeMs: number;
  note?: string;
  outputAudit?: ContainerAudit;
  validation?: OutputValidation;
  ffmpegCommand?: string;
}

export interface HistoryItem {
  id: string;
  createdAt: number;
  fileName: string;
  mode: EncodeMode;
  qualityLabel: string;
  beforeSizeBytes: number;
  afterSizeBytes: number;
  beforeResolution: string;
  afterResolution: string;
  durationSec: number;
}

export interface AppSettings {
  saveHistory: boolean;
  autoCleanTemp: boolean;
  defaultCodec: VideoCodec;
  defaultBitrate: BitrateMode;
}
