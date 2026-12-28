import React, {useEffect, useRef, useState} from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  Check,
  CheckCircle2,
  Cpu,
  FolderOpen,
  Layers,
  Play,
  RefreshCw,
  ShieldCheck,
  Sparkles,
} from 'lucide-react';
import type {
  AudioMode,
  BitrateMode,
  CrfPreset,
  DeviceCapabilities,
  EnhanceLevel,
  FpsOption,
  OptimizationRecommendation,
  OptimizationResult,
  OptimizationSettings,
  QualityPreset,
  RateControlMode,
  TargetSizeMb,
  VideoCodec,
  VideoMetadata,
} from '../types/video';
import {
  computeTargetDimensions,
  computeWhatsAppSweetSpotKbps,
  optimizeVideoFast,
  resetFFmpegInstance,
} from '../utils/ffmpegProcessor';
import {
  computeQualityRiskWarning,
  estimateEncodedBitrateAndBytes,
} from '../utils/videoMath';
import {checkHevcEncodeSupport, isWebCodecsSupported} from '../utils/webcodecsProcessor';
import {
  formatBitrate,
  formatBytes,
  formatDuration,
} from '../utils/videoInspector';
import {ContainerDiffTable} from './ContainerAuditPanel';
import {ExportActionBar} from './ExportActionBar';

interface OptimizerViewProps {
  sourceFile: File | null;
  sourceUrl: string | null;
  metadata: VideoMetadata | null;
  recommendation: OptimizationRecommendation | null;
  capabilities: DeviceCapabilities;
  settings: OptimizationSettings;
  result: OptimizationResult | null;
  onChangeSettings: (next: OptimizationSettings) => void;
  onOptimizationComplete: (res: OptimizationResult) => void;
  onRequestSelectVideo: () => void;
  onSwitchToHome: () => void;
}

export const OptimizerView: React.FC<OptimizerViewProps> = ({
  sourceFile,
  sourceUrl,
  metadata,
  recommendation,
  capabilities,
  settings,
  result,
  onChangeSettings,
  onOptimizationComplete,
  onRequestSelectVideo,
  onSwitchToHome,
}) => {
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState(0);
  const [statusMessage, setStatusMessage] = useState('');
  const [processError, setProcessError] = useState<string | null>(null);
  const [compareTab, setCompareTab] = useState<'both' | 'before' | 'after'>('both');
  const [hevcSupported, setHevcSupported] = useState<boolean | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const cancelledRef = useRef(false);

  useEffect(() => {
    setProcessError(null);
    setProgress(0);
    setStatusMessage('');
  }, [sourceFile]);

  useEffect(() => {
    let active = true;
    checkHevcEncodeSupport().then((supported) => {
      if (active) setHevcSupported(supported);
    });
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!isProcessing) {
      setElapsedSec(0);
      return;
    }
    const started = Date.now();
    const timer = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - started) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isProcessing]);

  if (!sourceFile || !sourceUrl || !metadata) {
    return (
      <div className="rounded-2xl bg-[#131B22] border border-white/10 p-8 sm:p-12 text-center space-y-4">
        <h2 className="font-display text-xl font-bold text-white">
          Belum Ada Video yang Dipilih
        </h2>
        <p className="text-sm text-slate-400 max-w-md mx-auto">
          Pilih video dari Galeri Foto atau aplikasi File terlebih dahulu untuk melihat inspeksi codec dan menjalankan encoding/kompresi lokal.
        </p>
        <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
          <button
            type="button"
            onClick={onRequestSelectVideo}
            className="min-h-[44px] px-5 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold text-sm inline-flex items-center gap-2 transition cursor-pointer"
          >
            <FolderOpen className="w-4 h-4" />
            <span>Pilih Video</span>
          </button>
          <button
            type="button"
            onClick={onSwitchToHome}
            className="min-h-[44px] px-5 py-2.5 rounded-xl border border-white/10 hover:bg-white/5 text-slate-200 text-sm font-medium transition cursor-pointer"
          >
            Kembali ke Beranda
          </button>
        </div>
      </div>
    );
  }

  const shortSide = Math.min(metadata.width, metadata.height);
  const sourceSupports4K = shortSide >= 2160;
  const targetPreviewDims = computeTargetDimensions(
    metadata.width,
    metadata.height,
    settings.quality,
    metadata.durationSec,
  );
  const effectiveFps =
    settings.fps === '30'
      ? 30
      : settings.fps === '60'
        ? 60
        : Math.round(metadata.fps || 30);

  const targetAudioKbps = settings.audio === 'aac-128' ? 128 : 192;
  const sweetSpotKbps = computeWhatsAppSweetSpotKbps(
    metadata.durationSec,
    targetAudioKbps,
    Math.min(targetPreviewDims.width, targetPreviewDims.height),
  );

  const liveEstimate = estimateEncodedBitrateAndBytes(
    settings,
    metadata.durationSec,
    Math.min(targetPreviewDims.width, targetPreviewDims.height),
    effectiveFps,
    metadata.estimatedBitrateBps,
  );
  const qualityRiskWarning = computeQualityRiskWarning(
    liveEstimate.videoKbps,
    targetPreviewDims.width,
    targetPreviewDims.height,
    effectiveFps,
  );

  const updateCustomSettings = (next: OptimizationSettings) => {
    onChangeSettings({
      ...next,
      lookPreset: undefined,
      forceVerticalCanvas: false,
    });
  };

  const applyRecommendedSettings = () => {
    if (!recommendation) return;
    updateCustomSettings({
      mode: recommendation.recommendedMode,
      quality: recommendation.recommendedPreset,
      codec: recommendation.recommendedCodec,
      audio: recommendation.recommendedAudio,
      rateControl: recommendation.recommendedRateControl,
      targetSizeMb: recommendation.recommendedTargetSizeMb,
      crfPreset: recommendation.recommendedCrf,
      bitrate: recommendation.recommendedBitrate,
      fps: recommendation.recommendedFps,
      enforceCfr: true,
      lanczosSharpen: recommendation.recommendedEnhance !== 'off',
      enhanceLevel: recommendation.recommendedEnhance,
    });
  };

  const applyQuickPreset = (presetId: 'wa-zero-loss' | 'crf-lossless' | 'restore-blur') => {
    const keepFps: FpsOption = !metadata.fps || metadata.fps <= 35 ? 'original' : '30';
    if (presetId === 'wa-zero-loss') {
      updateCustomSettings({
        ...settings,
        mode: 'optimize',
        quality: shortSide > 1080 ? '1080p' : 'original',
        codec: 'h264',
        rateControl: 'target-size',
        targetSizeMb: 14,
        fps: keepFps,
        enforceCfr: true,
        enhanceLevel: 'off',
        lanczosSharpen: false,
      });
    } else if (presetId === 'crf-lossless') {
      updateCustomSettings({
        ...settings,
        mode: 'optimize',
        quality: 'original',
        codec: 'h264',
        rateControl: 'crf',
        crfPreset: 'lossless-visual',
        fps: 'original',
        enforceCfr: true,
        enhanceLevel: 'off',
        lanczosSharpen: false,
      });
    } else {
      updateCustomSettings({
        ...settings,
        mode: 'optimize',
        quality: 'restore-hd',
        codec: 'h264',
        rateControl: 'crf',
        crfPreset: 'lossless-visual',
        fps: keepFps,
        enforceCfr: true,
        enhanceLevel: 'strong',
        lanczosSharpen: true,
      });
    }
  };

  const handleRunOptimization = async () => {
    setProcessError(null);

    if (settings.mode === 'preserve') {
      onOptimizationComplete({
        mode: 'preserve',
        file: sourceFile,
        previewUrl: sourceUrl,
        sizeBytes: sourceFile.size,
        width: metadata.width,
        height: metadata.height,
        durationSec: metadata.durationSec,
        estimatedBitrateBps: metadata.estimatedBitrateBps,
        codecUsed: metadata.codecHint ?? metadata.container,
        container: metadata.container,
        processingTimeMs: 0,
        note: 'Original Preserve Mode aktif: file asli dipertahankan tanpa re-encoding, tanpa penurunan resolusi, bitrate, FPS, maupun kualitas audio.',
      });
      return;
    }

    if (!isWebCodecsSupported() && !capabilities.supportsWasm) {
      setProcessError(
        'Browser ini tidak mendukung WebCodecs maupun WebAssembly. Gunakan Original Preserve Mode untuk membagikan file asli tanpa encoding ulang.',
      );
      return;
    }

    cancelledRef.current = false;
    setIsProcessing(true);
    setProgress(2);
    setStatusMessage(
      settings.mode === 'remux'
        ? 'Menyiapkan remux stream copy ke MP4 (0% re-encode)...'
        : isWebCodecsSupported()
          ? 'Mengaktifkan pipeline encoder WebCodecs perangkat...'
          : 'Menginisialisasi encoder FFmpeg WebAssembly lokal...',
    );

    try {
      const processed = await optimizeVideoFast(sourceFile, metadata, settings, {
        onProgress: (pct) => {
          if (Number.isFinite(pct) && !cancelledRef.current) {
            setProgress(Math.max(0, Math.min(100, Math.round(pct))));
          }
        },
        onStatus: (msg) => {
          if (!cancelledRef.current) {
            setStatusMessage(msg);
          }
        },
      });
      if (!cancelledRef.current) {
        onOptimizationComplete(processed);
      }
    } catch (err) {
      resetFFmpegInstance();
      if (!cancelledRef.current) {
        setProcessError(
          err instanceof Error
            ? `${err.message} Anda tetap dapat menggunakan Original Preserve Mode sebagai fallback aman.`
            : 'Gagal memproses video di memori perangkat. Gunakan Original Preserve Mode sebagai fallback.',
        );
      }
    } finally {
      setIsProcessing(false);
    }
  };

  const handleCancelProcessing = () => {
    cancelledRef.current = true;
    resetFFmpegInstance();
    setIsProcessing(false);
    setProgress(0);
    setStatusMessage('Pemrosesan dibatalkan dan memori encoder dibersihkan.');
  };

  const qualityOptions: Array<{
    id: QualityPreset;
    label: string;
    detail: string;
    disabled?: boolean;
  }> = [
    {
      id: 'original',
      label: 'Pertahankan Resolusi Asli',
      detail: `${metadata.width}×${metadata.height} (Tanpa downscale, detail piksel utuh)`,
    },
    {
      id: '1080p',
      label: 'Full HD 1080p',
      detail:
        shortSide <= 1080
          ? 'Sesuai sumber (tanpa upscaling)'
          : 'Downscale presisi 4K → 1080p agar kompresi padat',
    },
    {
      id: '720p',
      label: 'HD 720p',
      detail: 'Ukuran paling ringan untuk video berdurasi > 25 detik',
    },
    {
      id: 'restore-hd',
      label: 'Pulihkan Video Buram → 1080p',
      detail:
        shortSide < 1080
          ? 'Untuk sumber buram (<720p): deblock + pertajam ke 1080p'
          : 'Restorasi GPU (deblock + CAS sharpen) pada 1080p',
    },
    {
      id: '4k',
      label: '4K UHD',
      detail: !sourceSupports4K
        ? 'Sumber < 4K (hindari upscaling)'
        : !capabilities.supports4KProcessing
          ? 'RAM iOS terbatas untuk 4K WASM'
          : 'Pertahankan 2160p penuh',
      disabled: !sourceSupports4K || !capabilities.supports4KProcessing,
    },
  ];

  const sizeDeltaPct =
    result && metadata.sizeBytes > 0
      ? Math.round(((result.sizeBytes - metadata.sizeBytes) / metadata.sizeBytes) * 100)
      : 0;

  const resultSizeMb = result ? result.sizeBytes / (1024 * 1024) : 0;
  const isResultInWaSafeZone = resultSizeMb > 0 && resultSizeMb <= 14.5;

  return (
    <div className="space-y-6">
      {/* Mode Switcher: Encoder / Remux / Original Preserve */}
      <section className="rounded-2xl bg-[#131B22] border border-white/10 p-5 sm:p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
          <div>
            <h1 className="font-display text-xl sm:text-2xl font-bold text-white">
              Video Encoder &amp; Kompresor Status WA
            </h1>
            <p className="mt-1 text-sm text-slate-400">
              {metadata.name} · <span className="font-mono">{formatBytes(metadata.sizeBytes)}</span> ·{' '}
              <span className="font-mono">{metadata.width}×{metadata.height}</span> ·{' '}
              <span className="font-mono">{formatDuration(metadata.durationSec)}</span>
            </p>
          </div>

          {recommendation && (
            <button
              type="button"
              onClick={applyRecommendedSettings}
              className="min-h-[44px] px-4 py-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 text-xs font-semibold inline-flex items-center gap-2 transition whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Sparkles className="w-4 h-4" />
              <span>Terapkan Rekomendasi</span>
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          <button
            type="button"
            disabled={isProcessing}
            onClick={() => onChangeSettings({...settings, mode: 'optimize'})}
            className={`text-left p-4 rounded-xl border transition cursor-pointer ${
              settings.mode === 'optimize'
                ? 'border-emerald-500 bg-emerald-500/10'
                : 'border-white/10 bg-[#101820] hover:border-white/25'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-display font-semibold text-white text-sm flex items-center gap-2">
                <Cpu className="w-4 h-4 text-emerald-400 shrink-0" />
                Encoder &amp; Kompresi HD
              </span>
              {settings.mode === 'optimize' && (
                <Check className="w-4 h-4 text-emerald-400 shrink-0" />
              )}
            </div>
            <p className="mt-1.5 text-xs text-slate-300 leading-relaxed">
              Kompres ukuran ke batas Status WA (&le; 12–14 MB) tanpa mengubah warna atau ketajaman gambar, dengan kontrol penuh codec, CRF, dan target ukuran.
            </p>
          </button>

          <button
            type="button"
            disabled={isProcessing}
            onClick={() => onChangeSettings({...settings, mode: 'remux'})}
            className={`text-left p-4 rounded-xl border transition cursor-pointer ${
              settings.mode === 'remux'
                ? 'border-emerald-500 bg-emerald-500/10'
                : 'border-white/10 bg-[#101820] hover:border-white/25'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-display font-semibold text-white text-sm flex items-center gap-2">
                <Layers className="w-4 h-4 text-emerald-400 shrink-0" />
                Remux MP4 (0% Re-Encode)
              </span>
              {settings.mode === 'remux' && (
                <Check className="w-4 h-4 text-emerald-400 shrink-0" />
              )}
            </div>
            <p className="mt-1.5 text-xs text-slate-300 leading-relaxed">
              Salin stream video &amp; audio asli dari MOV/M4V ke MP4 (+faststart) dalam hitungan detik tanpa mengubah kualitas 1 piksel pun.
            </p>
          </button>

          <button
            type="button"
            disabled={isProcessing}
            onClick={() => onChangeSettings({...settings, mode: 'preserve'})}
            className={`text-left p-4 rounded-xl border transition cursor-pointer ${
              settings.mode === 'preserve'
                ? 'border-emerald-500 bg-emerald-500/10'
                : 'border-white/10 bg-[#101820] hover:border-white/25'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="font-display font-semibold text-white text-sm flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0" />
                Original Preserve
              </span>
              {settings.mode === 'preserve' && (
                <Check className="w-4 h-4 text-emerald-400 shrink-0" />
              )}
            </div>
            <p className="mt-1.5 text-xs text-slate-300 leading-relaxed">
              Pertahankan file sumber 100% apa adanya tanpa disentuh sama sekali jika sudah MP4 H.264 aman WA.
            </p>
          </button>
        </div>

        {/* Recommendation summary */}
        {recommendation && (
          <div className="rounded-xl bg-[#101820] border border-white/10 p-4 text-xs text-slate-300 space-y-1.5">
            <p className="font-semibold text-emerald-300">{recommendation.headline}</p>
            {recommendation.reasons.map((r, idx) => (
              <p key={idx}>· {r}</p>
            ))}
          </div>
        )}
      </section>

      {/* Mode Specific Controls */}
      {settings.mode === 'preserve' ? (
        <section className="rounded-2xl bg-[#131B22] border border-white/10 p-5 sm:p-6 space-y-4">
          <h2 className="font-display text-lg font-semibold text-white">
            Pertahankan File Asli Tanpa Encoding Ulang
          </h2>
          <p className="text-sm text-slate-300 leading-relaxed">
            Seluruh parameter asli (<span className="font-mono">{metadata.width}×{metadata.height}</span>,{' '}
            <span className="font-mono">{formatBytes(metadata.sizeBytes)}</span>,{' '}
            {metadata.fps ? <span className="font-mono">{metadata.fps} fps</span> : 'FPS asli'}, audio asli) dipertahankan 100% identik.
          </p>
          {metadata.sizeBytes > 15 * 1024 * 1024 && (
            <p className="text-xs text-amber-300 bg-amber-500/10 border border-amber-500/25 rounded-xl px-4 py-3">
              Peringatan: Ukuran file asli ({formatBytes(metadata.sizeBytes)}) di atas ~15 MB. Jika langsung diunggah ke Status WA, WhatsApp akan mengompres paksa hingga pecah. Disarankan memakai <strong>Encoder &amp; Kompresi HD</strong> dengan Target Ukuran <strong>12 MB (Tanpa Ubah Kualitas Gambar)</strong>.
            </p>
          )}
          <ExportActionBar
            file={sourceFile}
            labelPrefix="Video Asli"
            isOriginalPreserve={true}
            capabilities={capabilities}
            onAfterExport={handleRunOptimization}
          />
        </section>
      ) : settings.mode === 'remux' ? (
        <section className="rounded-2xl bg-[#131B22] border border-white/10 p-5 sm:p-6 space-y-5">
          <div>
            <h2 className="font-display text-lg font-semibold text-white">
              Remux Kontainer MP4 (Stream Copy · 0% Quality Loss)
            </h2>
            <p className="mt-1 text-sm text-slate-300 leading-relaxed">
              Mengemas ulang stream video (<span className="font-mono">{metadata.codecHint ?? metadata.container}</span>) dan audio asli menjadi file <span className="font-mono">.MP4 (mp42 +faststart)</span> tanpa melakukan decode/encode ulang. Kualitas gambar tetap 100% identik dengan aslinya dan proses selesai sangat cepat.
            </p>
          </div>

          <label className="flex items-start gap-3 rounded-xl bg-[#101820] border border-white/10 px-4 py-3 cursor-pointer">
            <input
              type="checkbox"
              disabled={isProcessing}
              checked={settings.stripMetadata ?? true}
              onChange={(e) =>
                onChangeSettings({...settings, stripMetadata: e.target.checked})
              }
              className="mt-0.5 w-4 h-4 accent-emerald-500 rounded shrink-0 cursor-pointer"
            />
            <div className="text-xs">
              <p className="font-semibold text-white">
                Bersihkan Tag Metadata &amp; Track Ekstra (Clean Container)
              </p>
              <p className="mt-0.5 text-slate-400">
                Menghapus tag encoder lama dan track timecode QuickTime agar kontainer lebih bersih untuk WhatsApp, TikTok, dan Reels.
              </p>
            </div>
          </label>

          {!isProcessing ? (
            <button
              type="button"
              onClick={handleRunOptimization}
              className="min-h-[48px] w-full sm:w-auto px-6 py-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 active:scale-[0.99] text-slate-950 font-bold text-sm inline-flex items-center justify-center gap-2 transition cursor-pointer"
            >
              <Play className="w-4 h-4 fill-current shrink-0" />
              <span>Jalankan Remux MP4 (0% Loss)</span>
            </button>
          ) : (
            <div className="rounded-xl bg-[#101820] border border-emerald-500/30 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2 text-sm">
                <span className="font-medium text-slate-200">{statusMessage}</span>
                <span className="font-mono font-semibold text-emerald-400 shrink-0">
                  {progress}% · {formatDuration(elapsedSec)}
                </span>
              </div>
              <div className="w-full h-2.5 rounded-full bg-slate-800 overflow-hidden">
                <div
                  className="h-full bg-emerald-500 transition-all duration-200"
                  style={{width: `${Math.max(4, progress)}%`}}
                />
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={handleCancelProcessing}
                  className="min-h-[40px] px-4 py-1.5 rounded-lg border border-white/10 hover:bg-white/5 text-xs text-slate-300 cursor-pointer"
                >
                  Batalkan Proses
                </button>
              </div>
            </div>
          )}

          {processError && (
            <div
              role="alert"
              className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-4 space-y-3"
            >
              <div className="flex items-start gap-2.5 text-sm text-amber-200">
                <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                <p>{processError}</p>
              </div>
            </div>
          )}
        </section>
      ) : (
        <section className="rounded-2xl bg-[#131B22] border border-white/10 p-5 sm:p-6 space-y-6">
          {/* One-tap Encoding Presets */}
          <div className="space-y-2.5">
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">
              Preset Encoding Cepat
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <button
                type="button"
                disabled={isProcessing}
                onClick={() => applyQuickPreset('wa-zero-loss')}
                className={`text-left px-3.5 py-2.5 rounded-xl border text-xs transition cursor-pointer ${
                  settings.rateControl === 'target-size' && settings.enhanceLevel === 'off'
                    ? 'border-emerald-500 bg-emerald-500/10 text-emerald-200'
                    : 'border-white/10 bg-[#101820] hover:border-white/25 text-slate-300'
                }`}
              >
                <p className="font-semibold text-white">Kompres WA Tanpa Ubah Gambar</p>
                <p className="mt-0.5 text-[11px] opacity-80">Target &le; 14 MB · Tanpa filter · Warna utuh</p>
              </button>

              <button
                type="button"
                disabled={isProcessing}
                onClick={() => applyQuickPreset('crf-lossless')}
                className={`text-left px-3.5 py-2.5 rounded-xl border text-xs transition cursor-pointer ${
                  settings.rateControl === 'crf' && settings.crfPreset === 'lossless-visual' && settings.enhanceLevel === 'off'
                    ? 'border-emerald-500 bg-emerald-500/10 text-emerald-200'
                    : 'border-white/10 bg-[#101820] hover:border-white/25 text-slate-300'
                }`}
              >
                <p className="font-semibold text-white">Kualitas Identik Asli (CRF 16)</p>
                <p className="mt-0.5 text-[11px] opacity-80">Resolusi asli · Visually lossless · Chat HD</p>
              </button>

              <button
                type="button"
                disabled={isProcessing}
                onClick={() => applyQuickPreset('restore-blur')}
                className={`text-left px-3.5 py-2.5 rounded-xl border text-xs transition cursor-pointer ${
                  settings.quality === 'restore-hd' && settings.enhanceLevel === 'strong'
                    ? 'border-emerald-500 bg-emerald-500/10 text-emerald-200'
                    : 'border-white/10 bg-[#101820] hover:border-white/25 text-slate-300'
                }`}
              >
                <p className="font-semibold text-white">Pulihkan Video Buram → 1080p</p>
                <p className="mt-0.5 text-[11px] opacity-80">Deblock + CAS Sharpen GPU untuk klip pecah</p>
              </button>
            </div>
          </div>

          {/* Target Resolution */}
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="text-sm font-semibold text-white">
                Resolusi Output
              </label>
              <span className="font-mono text-xs text-emerald-400">
                Output: {targetPreviewDims.width}×{targetPreviewDims.height}
                {targetPreviewDims.resized ? ' (Disesuaikan)' : ' (100% Asli)'}
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {qualityOptions.map((opt) => {
                const selected = settings.quality === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    disabled={opt.disabled || isProcessing}
                    onClick={() =>
                      updateCustomSettings({
                        ...settings,
                        quality: opt.id,
                        enhanceLevel:
                          opt.id === 'restore-hd'
                            ? 'strong'
                            : settings.quality === 'restore-hd'
                              ? 'off'
                              : settings.enhanceLevel,
                      })
                    }
                    className={`min-h-[68px] text-left p-3.5 rounded-xl border transition ${
                      opt.disabled
                        ? 'opacity-45 cursor-not-allowed border-white/5 bg-[#0D1319]'
                        : selected
                          ? 'border-emerald-500 bg-emerald-500/10 cursor-pointer'
                          : 'border-white/10 bg-[#101820] hover:border-white/25 cursor-pointer'
                    }`}
                  >
                    <p className="text-sm font-semibold text-white">{opt.label}</p>
                    <p className="mt-1 text-xs text-slate-400 leading-snug">{opt.detail}</p>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Encoder Rate Control & Parameters */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="space-y-2">
              <label htmlFor="rate-control-select" className="block text-xs font-medium text-slate-300">
                Mode Kontrol Kompresi
              </label>
              <select
                id="rate-control-select"
                disabled={isProcessing}
                value={settings.rateControl}
                onChange={(e) =>
                  updateCustomSettings({...settings, rateControl: e.target.value as RateControlMode})
                }
                className="w-full min-h-[44px] rounded-xl bg-[#101820] border border-white/15 px-3 text-sm text-white focus:outline-none focus:border-emerald-500"
              >
                <option value="target-size">Target Ukuran File (Aman WA)</option>
                <option value="crf">Constant Quality (CRF / Visually Lossless)</option>
                <option value="vbr">Bitrate VBR Manual</option>
              </select>
            </div>

            {settings.rateControl === 'target-size' ? (
              <div className="space-y-2">
                <label htmlFor="target-size-select" className="block text-xs font-medium text-slate-300">
                  Target Ukuran Maksimal
                </label>
                <select
                  id="target-size-select"
                  disabled={isProcessing}
                  value={settings.targetSizeMb}
                  onChange={(e) =>
                    updateCustomSettings({
                      ...settings,
                      targetSizeMb: Number(e.target.value) as TargetSizeMb,
                    })
                  }
                  className="w-full min-h-[44px] rounded-xl bg-[#101820] border border-white/15 px-3 text-sm text-white focus:outline-none focus:border-emerald-500"
                >
                  <option value={8}>8 MB (Ultra Aman Tab Status WA)</option>
                  <option value={10}>10 MB (Tajam Status WA)</option>
                  <option value={12}>12 MB (Rekomendasi Tanpa Turun Kualitas)</option>
                  <option value={14}>14 MB (Kualitas Maksimal &lt; Batas 15 MB)</option>
                </select>
              </div>
            ) : settings.rateControl === 'crf' ? (
              <div className="space-y-2">
                <label htmlFor="crf-select" className="block text-xs font-medium text-slate-300">
                  Tingkat Kualitas (CRF)
                </label>
                <select
                  id="crf-select"
                  disabled={isProcessing}
                  value={settings.crfPreset}
                  onChange={(e) =>
                    updateCustomSettings({...settings, crfPreset: e.target.value as CrfPreset})
                  }
                  className="w-full min-h-[44px] rounded-xl bg-[#101820] border border-white/15 px-3 text-sm text-white focus:outline-none focus:border-emerald-500"
                >
                  <option value="lossless-visual">CRF 16 (Visually Lossless · Identik Asli)</option>
                  <option value="balanced">CRF 18 (Seimbang · Efisien &amp; Tajam)</option>
                  <option value="compact">CRF 20 (Kompresi Ringkas)</option>
                </select>
              </div>
            ) : (
              <div className="space-y-2">
                <label htmlFor="bitrate-select" className="block text-xs font-medium text-slate-300">
                  Bitrate Video (VBR)
                </label>
                <select
                  id="bitrate-select"
                  disabled={isProcessing}
                  value={settings.bitrate}
                  onChange={(e) =>
                    updateCustomSettings({...settings, bitrate: e.target.value as BitrateMode})
                  }
                  className="w-full min-h-[44px] rounded-xl bg-[#101820] border border-white/15 px-3 text-sm text-white focus:outline-none focus:border-emerald-500"
                >
                  <option value="wa-3200k">3.2 Mbps (Tajam Status WA &amp; Chat HD)</option>
                  <option value="wa-2200k">2.2 Mbps (720p Stabil · Klip Panjang)</option>
                  <option value="wa-1200k">1.2 Mbps (Hemat Ukuran Kecil)</option>
                  <option value="wa-auto">
                    Otomatis Sweet Spot (~{(sweetSpotKbps / 1000).toFixed(1)} Mbps)
                  </option>
                  <option value="auto-hd">Otomatis HD (Untuk Chat HD / Arsip)</option>
                  <option value="6m">6 Mbps (VBV Terkendali)</option>
                  <option value="8m">8 Mbps (HD Tajam)</option>
                  <option value="12m">12 Mbps (Maksimum Lokal)</option>
                </select>
              </div>
            )}

            <div className="space-y-2">
              <label htmlFor="codec-select" className="block text-xs font-medium text-slate-300">
                Codec Encoder
              </label>
              <select
                id="codec-select"
                disabled={isProcessing}
                value={settings.codec}
                onChange={(e) =>
                  updateCustomSettings({...settings, codec: e.target.value as VideoCodec})
                }
                className="w-full min-h-[44px] rounded-xl bg-[#101820] border border-white/15 px-3 text-sm text-white focus:outline-none focus:border-emerald-500"
              >
                <option value="h264">H.264 High Profile (Kompatibel Semua WA)</option>
                <option value="h265">
                  {hevcSupported === false
                    ? 'H.265 / HEVC (Auto-Fallback H.264 di Browser Ini)'
                    : 'H.265 / HEVC (Hardware Perangkat)'}
                </option>
              </select>
              {settings.codec === 'h265' && (
                <p
                  className={`text-[11px] leading-snug ${
                    hevcSupported === false ? 'text-amber-300' : 'text-slate-400'
                  }`}
                >
                  {hevcSupported === null
                    ? 'Memeriksa dukungan hardware encoder H.265 perangkat...'
                    : hevcSupported
                      ? 'Hardware H.265 aktif di perangkat ini (catatan: H.264 tetap paling stabil di WhatsApp Status).'
                      : 'Browser ini belum mendukung encoding H.265 lokal; proses otomatis beralih ke H.264 High Profile agar tidak macet.'}
                </p>
              )}
            </div>

            <div className="space-y-2">
              <label htmlFor="fps-select" className="block text-xs font-medium text-slate-300">
                Frame Rate (FPS)
              </label>
              <select
                id="fps-select"
                disabled={isProcessing}
                value={settings.fps}
                onChange={(e) =>
                  updateCustomSettings({...settings, fps: e.target.value as FpsOption})
                }
                className="w-full min-h-[44px] rounded-xl bg-[#101820] border border-white/15 px-3 text-sm text-white focus:outline-none focus:border-emerald-500"
              >
                <option value="original">Pertahankan FPS Asli (Dikunci CFR jika Smooth Motion aktif)</option>
                <option value="30">30 fps CFR (Paling Stabil di Status WA)</option>
                <option
                  value="60"
                  disabled={metadata.fps !== null && metadata.fps < 50}
                >
                  60 fps CFR {metadata.fps !== null && metadata.fps < 50 ? '(Sumber <50fps)' : '(Gerakan Paling Halus · Level 4.2)'}
                </option>
              </select>
            </div>
          </div>

          {/* Audio, CFR & Optional Image Filter */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            <div className="p-3.5 rounded-xl bg-[#101820] border border-white/10 space-y-2">
              <label htmlFor="audio-select" className="block text-xs font-semibold text-white">
                Audio Stream
              </label>
              <select
                id="audio-select"
                disabled={isProcessing}
                value={settings.audio}
                onChange={(e) =>
                  updateCustomSettings({...settings, audio: e.target.value as AudioMode})
                }
                className="w-full min-h-[40px] rounded-lg bg-[#131B22] border border-white/15 px-3 text-xs text-white focus:outline-none focus:border-emerald-500"
              >
                <option value="copy">Salin Audio Asli (Lossless Copy)</option>
                <option value="aac-192">AAC 192 kbps (Kualitas Tinggi)</option>
                <option value="aac-128">AAC 128 kbps (Hemat Bitrate Video)</option>
              </select>
              <p className="text-[11px] text-slate-400">
                Menyalin audio asli mempertahankan kualitas suara tanpa encoding ulang bila kompatibel MP4.
              </p>
            </div>

            <label className="flex items-start gap-3 p-3.5 rounded-xl bg-[#101820] border border-white/10 cursor-pointer">
              <input
                type="checkbox"
                disabled={isProcessing}
                checked={settings.enforceCfr}
                onChange={(e) =>
                  onChangeSettings({...settings, enforceCfr: e.target.checked})
                }
                className="mt-0.5 w-5 h-5 accent-emerald-500 rounded shrink-0 cursor-pointer"
              />
              <div className="text-xs">
                <p className="font-semibold text-white">Smooth Motion (CFR)</p>
                <p className="mt-0.5 text-slate-400">
                  Menjaga frame rate tetap stabil (Constant Frame Rate) agar video iPhone tidak patah-patah di WhatsApp.
                </p>
              </div>
            </label>

            <div className="p-3.5 rounded-xl bg-[#101820] border border-white/10 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="enhance-level-select" className="text-xs font-semibold text-white">
                  Filter Gambar
                </label>
                <span className="font-mono text-[11px] text-emerald-400">
                  {settings.enhanceLevel === 'off'
                    ? 'Asli 100%'
                    : settings.enhanceLevel === 'balanced'
                      ? 'Pertajam Halus'
                      : 'Restorasi Kuat'}
                </span>
              </div>
              <select
                id="enhance-level-select"
                disabled={isProcessing}
                value={settings.enhanceLevel}
                onChange={(e) => {
                  const next = e.target.value as EnhanceLevel;
                  updateCustomSettings({
                    ...settings,
                    enhanceLevel: next,
                    lanczosSharpen: next !== 'off',
                  });
                }}
                className="w-full min-h-[40px] rounded-lg bg-[#131B22] border border-white/15 px-3 text-xs text-white focus:outline-none focus:border-emerald-500"
              >
                <option value="off">Tanpa Filter (Pertahankan Warna &amp; Gambar Asli)</option>
                <option value="balanced">Pertajam Halus (CAS GPU)</option>
                <option value="strong">Restorasi Kuat (Untuk Video Sumber Buram)</option>
              </select>
              <p className="text-[11px] text-slate-400 leading-relaxed">
                Pilih <strong>Tanpa Filter</strong> agar kontras, warna, dan tekstur video asli tidak diubah sama sekali.
              </p>
            </div>
          </div>

          {/* Live Encoder Output Estimate */}
          <div className="rounded-xl bg-[#101820] border border-emerald-500/20 px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="space-y-0.5">
              <p className="text-slate-400">Estimasi Output Encoding</p>
              <p className="font-mono font-semibold text-white">
                {targetPreviewDims.width}×{targetPreviewDims.height} ·{' '}
                {settings.codec === 'h265' ? 'H.265/HEVC' : 'H.264 High'} ·{' '}
                ~{(liveEstimate.videoKbps / 1000).toFixed(1)} Mbps video
              </p>
            </div>
            <div className="text-left sm:text-right space-y-0.5">
              <p className="text-slate-400">Perkiraan Ukuran File</p>
              <p className="font-mono font-semibold text-emerald-400">
                ~{formatBytes(liveEstimate.estimatedBytes)}{' '}
                {metadata.sizeBytes > 0 && liveEstimate.estimatedBytes > 0 && (
                  <span className="text-slate-400 font-normal">
                    ({Math.round(((liveEstimate.estimatedBytes - metadata.sizeBytes) / metadata.sizeBytes) * 100)}%)
                  </span>
                )}
              </p>
            </div>
          </div>

          {qualityRiskWarning && (
            <div className="rounded-xl bg-amber-500/10 border border-amber-500/30 px-4 py-3 text-xs text-amber-200 flex items-start gap-2.5">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              <p>{qualityRiskWarning}</p>
            </div>
          )}

          {/* Action / Progress */}
          {!isProcessing ? (
            <div className="flex flex-col sm:flex-row gap-3">
              <button
                type="button"
                onClick={handleRunOptimization}
                className="min-h-[48px] flex-1 px-6 py-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 active:scale-[0.99] text-slate-950 font-bold text-sm inline-flex items-center justify-center gap-2 transition cursor-pointer"
              >
                <Play className="w-4 h-4 fill-current shrink-0" />
                <span>Encode &amp; Kompres Video Sekarang</span>
              </button>
            </div>
          ) : (
            <div className="rounded-xl bg-[#101820] border border-emerald-500/30 p-4 space-y-3">
              <div className="flex items-center justify-between gap-2 text-sm">
                <span className="font-medium text-slate-200">{statusMessage}</span>
                <span className="font-mono font-semibold text-emerald-400 shrink-0">
                  {progress}% · {formatDuration(elapsedSec)}
                </span>
              </div>
              <div className="w-full h-2.5 rounded-full bg-slate-800 overflow-hidden">
                <div
                  className="h-full bg-emerald-500 transition-all duration-200"
                  style={{width: `${Math.max(4, progress)}%`}}
                />
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={handleCancelProcessing}
                  className="min-h-[40px] px-4 py-1.5 rounded-lg border border-white/10 hover:bg-white/5 text-xs text-slate-300 cursor-pointer"
                >
                  Batalkan Proses
                </button>
              </div>
            </div>
          )}

          {/* Error + Fallback to Original Preserve */}
          {processError && (
            <div
              role="alert"
              className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-4 space-y-3"
            >
              <div className="flex items-start gap-2.5 text-sm text-amber-200">
                <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                <p>{processError}</p>
              </div>
              <button
                type="button"
                onClick={() => onChangeSettings({...settings, mode: 'preserve'})}
                className="min-h-[44px] px-4 py-2 rounded-xl bg-amber-400 hover:bg-amber-300 text-slate-950 font-semibold text-xs inline-flex items-center gap-2 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Beralih ke Original Preserve Mode</span>
              </button>
            </div>
          )}
        </section>
      )}

      {/* Before and After Comparison */}
      {result && (result.mode === 'optimize' || result.mode === 'remux') && (
        <section className="rounded-2xl bg-[#131B22] border border-white/10 p-5 sm:p-6 space-y-5">
          <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
            <div>
              <h2 className="font-display text-lg sm:text-xl font-bold text-white flex items-center gap-2">
                <ArrowLeftRight className="w-5 h-5 text-emerald-400" />
                <span>Perbandingan Sebelum &amp; Sesudah Encoding</span>
              </h2>
              <p className="mt-1 text-xs text-slate-400">
                Selesai diproses lokal dalam{' '}
                <span className="font-mono text-slate-200">
                  {(result.processingTimeMs / 1000).toFixed(1)} detik
                </span>
                .
              </p>
            </div>

            {/* Mobile / Tablet comparison view switcher */}
            <div className="flex items-center gap-1 p-1 rounded-xl bg-[#101820] border border-white/10 self-start">
              {(
                [
                  {id: 'both', label: 'Berdampingan'},
                  {id: 'before', label: 'Asli'},
                  {id: 'after', label: 'Hasil Encode'},
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setCompareTab(tab.id)}
                  className={`min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-medium transition cursor-pointer whitespace-nowrap ${
                    compareTab === tab.id
                      ? 'bg-emerald-500 text-slate-950 font-semibold'
                      : 'text-slate-300 hover:text-white'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          {/* WA Status Readiness Check */}
          <div
            className={`rounded-xl border px-4 py-3 text-xs flex items-start gap-2.5 ${
              isResultInWaSafeZone
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
                : 'bg-amber-500/10 border-amber-500/30 text-amber-200'
            }`}
          >
            {isResultInWaSafeZone ? (
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            )}
            <div className="space-y-1">
              <p className="font-semibold">
                {isResultInWaSafeZone
                  ? `Siap Unggah WhatsApp (${formatBytes(result.sizeBytes)} <= 14.5 MB)`
                  : `Ukuran Output ${formatBytes(result.sizeBytes)} (> 14.5 MB)`}
              </p>
              <p className="opacity-90">
                {isResultInWaSafeZone
                  ? 'Ukuran file sudah aman di bawah batas kompresi berat WhatsApp Status sambil menjaga detail visual gambar.'
                  : 'File di atas 14.5 MB berisiko dikompres ulang cukup berat di tab Status langsung. Gunakan Target Ukuran 12 MB atau kirim lewat Trik Chat HD → Forward.'}
              </p>
            </div>
          </div>

          {result.note && (
            <p className="text-xs text-emerald-300 bg-emerald-500/10 border border-emerald-500/20 rounded-xl px-4 py-2.5">
              {result.note}
            </p>
          )}

          {/* Dual Video Players */}
          <div
            className={`grid gap-4 ${
              compareTab === 'both' ? 'grid-cols-1 lg:grid-cols-2' : 'grid-cols-1'
            }`}
          >
            {(compareTab === 'both' || compareTab === 'before') && (
              <div className="rounded-xl bg-[#101820] border border-white/10 p-3.5 space-y-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-slate-200">Sebelum (Video Asli)</span>
                  <span className="font-mono text-slate-400">
                    {metadata.width}×{metadata.height} · {formatBytes(metadata.sizeBytes)}
                  </span>
                </div>
                <div className="rounded-lg overflow-hidden bg-black flex items-center justify-center max-h-[360px]">
                  <video
                    src={sourceUrl}
                    controls
                    playsInline
                    preload="metadata"
                    className="w-full max-h-[360px] object-contain"
                  />
                </div>
              </div>
            )}

            {(compareTab === 'both' || compareTab === 'after') && (
              <div className="rounded-xl bg-[#101820] border border-emerald-500/30 p-3.5 space-y-2.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-semibold text-emerald-300">Sesudah (Hasil Encode MP4)</span>
                  <span className="font-mono text-emerald-400">
                    {result.width}×{result.height} · {formatBytes(result.sizeBytes)}
                  </span>
                </div>
                <div className="rounded-lg overflow-hidden bg-black flex items-center justify-center max-h-[360px]">
                  <video
                    src={result.previewUrl}
                    controls
                    playsInline
                    preload="metadata"
                    className="w-full max-h-[360px] object-contain"
                  />
                </div>
              </div>
            )}
          </div>

          {metadata.containerAudit && result.outputAudit && (
            <ContainerDiffTable
              beforeAudit={metadata.containerAudit}
              afterAudit={result.outputAudit}
              beforeSizeBytes={metadata.sizeBytes}
              afterSizeBytes={result.sizeBytes}
              beforeContainer={metadata.container}
              platform={settings.targetPlatform ?? 'whatsapp'}
            />
          )}

          {/* Comparison Metrics Table */}
          <div className="overflow-x-auto rounded-xl border border-white/10 bg-[#101820]">
            <table className="w-full text-left text-xs sm:text-sm">
              <thead className="border-b border-white/10 text-slate-400">
                <tr>
                  <th className="py-3 px-4 font-medium">Parameter</th>
                  <th className="py-3 px-4 font-medium">Sebelum</th>
                  <th className="py-3 px-4 font-medium">Sesudah Encoding</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-white/10">
                <tr>
                  <td className="py-3 px-4 text-slate-300">Ukuran File</td>
                  <td className="py-3 px-4 font-mono text-slate-200">
                    {formatBytes(metadata.sizeBytes)}
                  </td>
                  <td className="py-3 px-4 font-mono text-emerald-300 font-semibold">
                    {formatBytes(result.sizeBytes)}{' '}
                    <span className="text-slate-400 font-normal">
                      ({sizeDeltaPct > 0 ? `+${sizeDeltaPct}%` : `${sizeDeltaPct}%`})
                    </span>
                  </td>
                </tr>
                <tr>
                  <td className="py-3 px-4 text-slate-300">Resolusi</td>
                  <td className="py-3 px-4 font-mono text-slate-200">
                    {metadata.width}×{metadata.height}
                  </td>
                  <td className="py-3 px-4 font-mono text-white font-semibold">
                    {result.width}×{result.height}
                  </td>
                </tr>
                <tr>
                  <td className="py-3 px-4 text-slate-300">Estimasi Bitrate</td>
                  <td className="py-3 px-4 font-mono text-slate-200">
                    {formatBitrate(metadata.estimatedBitrateBps)}
                  </td>
                  <td className="py-3 px-4 font-mono text-white">
                    {formatBitrate(result.estimatedBitrateBps)}
                  </td>
                </tr>
                <tr>
                  <td className="py-3 px-4 text-slate-300">Format &amp; Codec</td>
                  <td className="py-3 px-4 font-mono text-slate-200">
                    {metadata.container} / {metadata.codecHint ?? 'Auto'}
                  </td>
                  <td className="py-3 px-4 font-mono text-white">
                    {result.container} / {result.codecUsed}
                  </td>
                </tr>
                <tr>
                  <td className="py-3 px-4 text-slate-300">Durasi</td>
                  <td className="py-3 px-4 font-mono text-slate-200">
                    {formatDuration(metadata.durationSec)}
                  </td>
                  <td className="py-3 px-4 font-mono text-white">
                    {formatDuration(result.durationSec)}
                  </td>
                </tr>
              </tbody>
            </table>
          </div>

          <div className="rounded-xl bg-[#101820] border border-white/10 p-4 text-xs text-slate-300 space-y-2">
            <p className="font-semibold text-white">Cara Unggah ke Status WA Agar Kualitas Gambar Tetap Utuh:</p>
            <p>
              <strong>1. Simpan ke Foto &amp; Upload via Wi-Fi:</strong> Ketuk <strong>Simpan Video (MP4)</strong> agar masuk ke aplikasi <strong>Foto</strong>, lalu pilih langsung dari aplikasi WhatsApp (bukan menu Share Safari) dengan koneksi Wi-Fi stabil dan <em>Low Power Mode</em> mati.
            </p>
            <p>
              <strong>2. Trik Chat HD → Forward ke Status (Untuk 1080p Maksimal):</strong> Kirim file MP4 hasil encode ke chat <strong>Pesan ke Diri Sendiri</strong> dengan tombol <strong>HD</strong> aktif, lalu tahan video dan pilih <strong>Teruskan (Forward) &rarr; Status Saya</strong>.
            </p>
          </div>

          {/* Export Buttons */}
          <ExportActionBar
            file={result.file}
            labelPrefix="Video HD Pro"
            isOriginalPreserve={false}
            capabilities={capabilities}
          />
        </section>
      )}
    </div>
  );
};
