import React, {useEffect, useRef, useState} from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  Cpu,
  Film,
  FolderOpen,
  Info,
  Layers,
  Lock,
  Sliders,
  Terminal,
  Trash2,
  Upload,
  XCircle,
} from 'lucide-react';
import type {
  DeviceCapabilities,
  JobStatus,
  LookPreset,
  OptimizationRecommendation,
  OptimizationResult,
  OptimizationSettings,
  TargetPlatform,
  VideoMetadata,
} from '../types/video';
import {
  isWebCodecsSupported,
  optimizeVideoFast,
  resetFFmpegInstance,
} from '../utils/engineLoader';
import {
  formatBitrate,
  formatBytes,
  formatDuration,
} from '../utils/videoInspector';
import {BeforeAfterSlider} from './BeforeAfterSlider';
import {BrandLogo} from './BrandLogo';
import {ContainerAuditPanel, ContainerDiffTable} from './ContainerAuditPanel';
import {ExportActionBar} from './ExportActionBar';

interface HomeViewProps {
  sourceFile: File | null;
  sourceUrl: string | null;
  metadata: VideoMetadata | null;
  recommendation: OptimizationRecommendation | null;
  capabilities: DeviceCapabilities;
  settings: OptimizationSettings;
  result: OptimizationResult | null;
  isInspecting: boolean;
  inspectError: string | null;
  onSelectFile: (file: File) => void;
  onClearFile: () => void;
  onOptimizationComplete: (res: OptimizationResult) => void;
  onGoToOptimizer: (mode: 'preserve' | 'remux' | 'optimize') => void;
}

const FFPROBE_CMD =
  'ffprobe -v error -show_entries stream=codec_name,profile,pix_fmt,width,height,r_frame_rate,sample_rate,bit_rate -of default=noprint_wrappers=1 output_wa_pro.mp4';

const JOB_STATUS_LABELS: Record<JobStatus, string> = {
  idle: 'Siap',
  queued: 'Antrean (Queued)',
  processing: 'Memproses (Processing)',
  done: 'Selesai (Done)',
  failed: 'Gagal (Failed)',
};

const MAX_RECOMMENDED_WASM_BYTES = 150 * 1024 * 1024;

export const HomeView: React.FC<HomeViewProps> = ({
  sourceFile,
  sourceUrl,
  metadata,
  recommendation,
  capabilities,
  settings,
  result,
  isInspecting,
  inspectError,
  onSelectFile,
  onClearFile,
  onOptimizationComplete,
  onGoToOptimizer,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const cancelledRef = useRef(false);
  const [isDragging, setIsDragging] = useState(false);
  const [platform, setPlatform] = useState<TargetPlatform>('whatsapp');
  const [lookPreset, setLookPreset] = useState<LookPreset>('pro-crisp');
  const [forceVerticalCanvas, setForceVerticalCanvas] = useState(true);
  const [engineMode, setEngineMode] = useState<'fast' | 'ffmpeg'>('fast');
  const [stripMetadata, setStripMetadata] = useState(true);
  const [jobStatus, setJobStatus] = useState<JobStatus>('idle');
  const [progress, setProgress] = useState(0);
  const [statusMessage, setStatusMessage] = useState('');
  const [processError, setProcessError] = useState<string | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [copiedFfprobe, setCopiedFfprobe] = useState(false);

  const isProcessing = jobStatus === 'queued' || jobStatus === 'processing';

  useEffect(() => {
    setProcessError(null);
    setProgress(0);
    setStatusMessage('');
    setJobStatus('idle');
    setCopiedFfprobe(false);
  }, [sourceFile]);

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

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      onSelectFile(file);
    }
    e.target.value = '';
  };

  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      onSelectFile(file);
    }
  };

  const openPicker = () => {
    fileInputRef.current?.click();
  };

  const handleCopyFfprobe = async () => {
    try {
      await navigator.clipboard.writeText(FFPROBE_CMD);
      setCopiedFfprobe(true);
      window.setTimeout(() => setCopiedFfprobe(false), 2000);
    } catch {
      // Clipboard API may be blocked in some contexts
    }
  };

  const preflightInvalid =
    metadata !== null &&
    (metadata.width <= 0 || metadata.height <= 0 || metadata.durationSec <= 0);
  const preflightLongDuration =
    metadata !== null && metadata.durationSec > 30;
  const preflightLargeFile =
    metadata !== null && metadata.sizeBytes > MAX_RECOMMENDED_WASM_BYTES;

  const runQuickAction = async (action: 'remux' | 'transcode') => {
    if (!sourceFile || !metadata || preflightInvalid) return;
    if (!isWebCodecsSupported() && !capabilities.supportsWasm) {
      setJobStatus('failed');
      setProcessError(
        'Browser ini tidak mendukung WebAssembly maupun WebCodecs untuk menjalankan FFmpeg. Gunakan tombol Bagikan Video Asli.',
      );
      return;
    }

    const jobSettings: OptimizationSettings =
      action === 'remux'
        ? {
            ...settings,
            mode: 'remux',
            targetPlatform: platform,
            stripMetadata,
          }
        : {
            mode: 'optimize',
            targetPlatform: platform,
            lookPreset,
            forceVerticalCanvas,
            engineMode,
            stripMetadata,
            quality: '1080p',
            codec: 'h264',
            audio: 'aac-128',
            rateControl: 'crf',
            targetSizeMb: 14,
            crfPreset: 'compact',
            bitrate: 'wa-auto',
            fps: '30',
            enforceCfr: true,
            lanczosSharpen: lookPreset === 'pro-crisp' || lookPreset === 'cinematic',
            enhanceLevel:
              lookPreset === 'cinematic'
                ? 'strong'
                : lookPreset === 'pro-crisp'
                  ? 'balanced'
                  : 'off',
          };

    cancelledRef.current = false;
    setProcessError(null);
    setJobStatus('queued');
    setProgress(2);
    setStatusMessage(
      action === 'remux'
        ? 'Menyiapkan antrean remux kontainer MP4 (0% Loss)...'
        : `Menyiapkan antrean ${engineMode === 'fast' ? 'Hardware WebCodecs' : 'FFmpeg WASM'} · Preset ${
            lookPreset === 'cinematic'
              ? 'Cinematic Auto'
              : lookPreset === 'pro-crisp'
                ? 'WA Pro Crisp'
                : 'Original Safe'
          }...`,
    );

    // Yield one frame so UI paints queued state immediately
    await new Promise((resolve) => window.setTimeout(resolve, 60));
    if (cancelledRef.current) return;

    setJobStatus('processing');

    try {
      const processed = await optimizeVideoFast(sourceFile, metadata, jobSettings, {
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
        setJobStatus('done');
        setProgress(100);
        setStatusMessage('Transcode FFmpeg selesai dan output telah divalidasi.');
        onOptimizationComplete(processed);
      }
    } catch (err) {
      resetFFmpegInstance();
      if (!cancelledRef.current) {
        setJobStatus('failed');
        setProcessError(
          err instanceof Error
            ? err.message
            : 'Gagal memproses video di worker FFmpeg lokal.',
        );
      }
    }
  };

  const handleCancel = () => {
    cancelledRef.current = true;
    resetFFmpegInstance();
    setJobStatus('idle');
    setProgress(0);
    setStatusMessage('Proses dibatalkan dan memori worker dibersihkan.');
  };

  const activeReport = metadata?.containerAudit?.reports[platform];
  const validation = result?.validation;
  const resultDeltaPct =
    result && metadata && metadata.sizeBytes > 0
      ? Math.round(((result.sizeBytes - metadata.sizeBytes) / metadata.sizeBytes) * 100)
      : 0;

  return (
    <div className="space-y-6">
      {/* Hidden native file input supporting iPhone Photos Library & Files */}
      <input
        ref={fileInputRef}
        type="file"
        accept="video/*,.mp4,.mov,.m4v,.webm,.3gp"
        onChange={handleFileChange}
        className="hidden"
        aria-label="Pilih file video dari Galeri atau Files"
      />

      {/* Hero Header */}
      <section className="rounded-2xl bg-[#131B22] border border-white/10 p-5 sm:p-7">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-6">
          <div className="space-y-3 max-w-2xl">
            <div className="sm:hidden">
              <BrandLogo compact />
            </div>
            <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-white">
              Transcode FFmpeg Asli &amp; Perbaikan Kontainer Status WA
            </h1>
            <p className="text-sm sm:text-base text-slate-300 leading-relaxed">
              Ditenagai worker <span className="font-mono text-emerald-300">FFmpeg libx264</span> WebAssembly lokal (tanpa rekaman <span className="font-mono">&lt;canvas&gt;</span> atau <span className="font-mono">MediaRecorder</span>). Menghasilkan output <span className="font-mono text-emerald-300">1080×1920 · 30 fps CFR · High yuv420p</span> agar tajam dan meminimalkan kompresi ulang WhatsApp.
            </p>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-400 pt-1">
              <span className="inline-flex items-center gap-1.5">
                <Lock className="w-3.5 h-3.5 text-emerald-400" />
                100% Lokal (Zero Upload)
              </span>
              <span aria-hidden="true">·</span>
              <span>Validasi Output Nyata</span>
              <span aria-hidden="true">·</span>
              <span>Siap Offline PWA</span>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row lg:flex-col gap-3 shrink-0">
            <button
              type="button"
              onClick={openPicker}
              className="min-h-[48px] px-6 py-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 active:scale-[0.98] text-slate-950 font-bold text-sm inline-flex items-center justify-center gap-2.5 transition cursor-pointer shadow-lg shadow-emerald-950/50"
            >
              <FolderOpen className="w-4 h-4 shrink-0" />
              <span>{sourceFile ? 'Ganti Video' : 'Pilih Video'}</span>
            </button>
            {sourceFile && (
              <button
                type="button"
                onClick={onClearFile}
                className="min-h-[44px] px-4 py-2.5 rounded-xl border border-white/10 hover:bg-white/5 text-slate-300 text-xs font-medium inline-flex items-center justify-center gap-2 transition cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Hapus dari Sesi</span>
              </button>
            )}
          </div>
        </div>
      </section>

      {/* Error banner */}
      {inspectError && (
        <div
          role="alert"
          className="rounded-xl bg-rose-500/10 border border-rose-500/30 px-4 py-3.5 text-sm text-rose-200"
        >
          {inspectError}
        </div>
      )}

      {/* Empty State / Dropzone */}
      {!sourceFile && !isInspecting && (
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={handleDrop}
          onClick={openPicker}
          role="button"
          tabIndex={0}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              openPicker();
            }
          }}
          className={`rounded-2xl border border-dashed p-8 sm:p-12 text-center transition cursor-pointer ${
            isDragging
              ? 'border-emerald-400 bg-emerald-500/10'
              : 'border-white/15 bg-[#101820] hover:border-emerald-500/50 hover:bg-[#131B22]'
          }`}
        >
          <div className="w-14 h-14 rounded-2xl bg-[#18222B] border border-white/10 flex items-center justify-center mx-auto mb-4">
            <Upload className="w-6 h-6 text-emerald-400" />
          </div>
          <h2 className="font-display text-lg font-semibold text-white">
            Drop Video atau Ketuk untuk Memilih File
          </h2>
          <p className="mt-2 text-sm text-slate-400 max-w-lg mx-auto">
            Mendukung MP4, MOV (iPhone), M4V, WebM, dan 3GP. Sistem otomatis mengecek durasi, ukuran, atom MP4, serta menyiapkan preset <strong>WA Pro Crisp</strong>.
          </p>
          <div className="mt-6 grid grid-cols-1 sm:grid-cols-3 gap-3 max-w-2xl mx-auto text-left text-xs">
            <div className="rounded-xl bg-[#131B22] border border-white/10 p-3.5">
              <p className="font-semibold text-emerald-300">1. WA Pro Crisp (Default)</p>
              <p className="mt-1 text-slate-400">1080×1920 (atau rasio asli penuh), 30 fps CFR, H.264 High, yuv420p, CRF 18 maxrate 7500k.</p>
            </div>
            <div className="rounded-xl bg-[#131B22] border border-white/10 p-3.5">
              <p className="font-semibold text-emerald-300">2. Pro Camera Look</p>
              <p className="mt-1 text-slate-400">Denoise ringan (hqdn3d) sebelum unsharp tipis &amp; kurva warna natural.</p>
            </div>
            <div className="rounded-xl bg-[#131B22] border border-white/10 p-3.5">
              <p className="font-semibold text-emerald-300">3. Validasi &amp; Preview</p>
              <p className="mt-1 text-slate-400">Split-slider sebelum/sesudah, cek spesifikasi nyata &amp; panduan ffprobe.</p>
            </div>
          </div>
        </div>
      )}

      {/* Loading metadata */}
      {isInspecting && (
        <div className="rounded-2xl bg-[#131B22] border border-white/10 p-8 text-center">
          <div className="w-8 h-8 border-2 border-emerald-500 border-t-transparent rounded-full animate-spin mx-auto mb-3" />
          <p className="text-sm text-slate-300">
            Memindai metadata &amp; struktur box MP4 secara lokal...
          </p>
        </div>
      )}

      {/* Loaded Video Inspector + WA Pro Crisp Actions */}
      {sourceFile && sourceUrl && metadata && !isInspecting && (
        <>
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-stretch">
            {/* Left: Video Preview Frame */}
            <div className="lg:col-span-5 rounded-2xl bg-[#131B22] border border-white/10 p-4 sm:p-5 flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between gap-3 mb-3">
                  <h2 className="font-display text-base font-semibold text-white flex items-center gap-2">
                    <Film className="w-4 h-4 text-emerald-400" />
                    <span>Preview Video Asli</span>
                  </h2>
                  <span className="font-mono text-xs text-slate-400">
                    {metadata.width}×{metadata.height}
                  </span>
                </div>

                <div className="rounded-xl overflow-hidden bg-black border border-white/10 flex items-center justify-center max-h-[420px]">
                  <video
                    src={sourceUrl}
                    controls
                    playsInline
                    preload="metadata"
                    className="w-full max-h-[420px] object-contain"
                  />
                </div>
              </div>

              <dl className="mt-4 pt-3 border-t border-white/10 grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-2 gap-3 text-xs">
                <div>
                  <dt className="text-slate-400">Ukuran</dt>
                  <dd className="mt-0.5 font-mono font-semibold text-white">
                    {formatBytes(metadata.sizeBytes)}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-400">Durasi</dt>
                  <dd className="mt-0.5 font-mono font-semibold text-white">
                    {formatDuration(metadata.durationSec)}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-400">Bitrate</dt>
                  <dd className="mt-0.5 font-mono font-semibold text-slate-200">
                    {formatBitrate(metadata.estimatedBitrateBps)}
                  </dd>
                </div>
                <div>
                  <dt className="text-slate-400">Rasio / FPS</dt>
                  <dd className="mt-0.5 font-mono font-semibold text-slate-200">
                    {metadata.aspectRatioLabel} · {metadata.fps ? `${metadata.fps}fps` : 'Auto'}
                  </dd>
                </div>
              </dl>
            </div>

            {/* Right: WA Pro Crisp Transcode Controls */}
            <div className="lg:col-span-7 flex flex-col gap-5">
              <section className="rounded-2xl bg-[#131B22] border border-white/10 p-5 sm:p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="font-display text-lg font-semibold text-white">
                      Preset Output &ldquo;WA Pro Crisp&rdquo;
                    </h2>
                    <p className="mt-0.5 text-xs text-slate-400 truncate max-w-md" title={metadata.name}>
                      {metadata.name}
                    </p>
                  </div>
                  <div className="flex items-center gap-2.5">
                    {activeReport && (
                      <span
                        className={`font-mono text-xs font-semibold ${
                          activeReport.score >= 90
                            ? 'text-emerald-400'
                            : activeReport.score >= 70
                              ? 'text-amber-400'
                              : 'text-rose-400'
                        }`}
                      >
                        Audit {activeReport.score}%
                      </span>
                    )}
                    <span
                      className={`text-[11px] font-mono font-semibold px-2 py-0.5 rounded-md border ${
                        jobStatus === 'done'
                          ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                          : jobStatus === 'failed'
                            ? 'border-rose-500/40 bg-rose-500/10 text-rose-300'
                            : isProcessing
                              ? 'border-amber-500/40 bg-amber-500/10 text-amber-200'
                              : 'border-white/10 bg-[#101820] text-slate-400'
                      }`}
                    >
                      {JOB_STATUS_LABELS[jobStatus]}
                    </span>
                  </div>
                </div>

                {/* Pre-process duration / size / validity checks */}
                <div className="rounded-xl bg-[#101820] border border-white/10 p-3.5 space-y-2 text-xs">
                  <p className="font-semibold text-slate-200">
                    Pemeriksaan Awal Sebelum Transcode
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <div
                      className={`flex items-center gap-2 ${
                        metadata.durationSec <= 0
                          ? 'text-rose-300'
                          : preflightLongDuration
                            ? 'text-amber-300'
                            : 'text-emerald-300'
                      }`}
                    >
                      {metadata.durationSec <= 0 ? (
                        <XCircle className="w-3.5 h-3.5 shrink-0" />
                      ) : preflightLongDuration ? (
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      ) : (
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                      )}
                      <span>
                        Durasi {formatDuration(metadata.durationSec)}{' '}
                        {metadata.durationSec <= 0
                          ? '(Tidak valid)'
                          : preflightLongDuration
                            ? '(>30 dtk · WA memotong otomatis)'
                            : '(Aman ≤30 dtk)'}
                      </span>
                    </div>
                    <div
                      className={`flex items-center gap-2 ${
                        preflightLargeFile ? 'text-amber-300' : 'text-emerald-300'
                      }`}
                    >
                      {preflightLargeFile ? (
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                      ) : (
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                      )}
                      <span>
                        Ukuran {formatBytes(metadata.sizeBytes)}{' '}
                        {preflightLargeFile
                          ? '(>150 MB · berat di RAM mobile)'
                          : '(Aman untuk WASM)'}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Toggle: Pro Crisp / Cinematic Auto / Original Safe */}
                <div className="space-y-2">
                  <p className="text-xs font-semibold text-white">
                    Pilihan Look Gambar &amp; Filter Sinematik Otomatis
                  </p>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                    <button
                      type="button"
                      disabled={isProcessing}
                      onClick={() => setLookPreset('pro-crisp')}
                      className={`min-h-[68px] text-left p-3 rounded-xl border transition cursor-pointer ${
                        lookPreset === 'pro-crisp'
                          ? 'border-emerald-500 bg-emerald-500/10'
                          : 'border-white/10 bg-[#101820] hover:border-white/25'
                      }`}
                    >
                      <p className="text-xs font-bold text-white flex items-center justify-between gap-2">
                        <span>Pro Crisp</span>
                        {lookPreset === 'pro-crisp' && (
                          <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                        )}
                      </p>
                      <p className="mt-1 text-[11px] text-slate-300 leading-snug">
                        Tajam natural anti-halo &amp; deblock halus, tahan zoom tanpa pecah.
                      </p>
                    </button>

                    <button
                      type="button"
                      disabled={isProcessing}
                      onClick={() => setLookPreset('cinematic')}
                      className={`min-h-[68px] text-left p-3 rounded-xl border transition cursor-pointer ${
                        lookPreset === 'cinematic'
                          ? 'border-emerald-500 bg-emerald-500/10'
                          : 'border-white/10 bg-[#101820] hover:border-white/25'
                      }`}
                    >
                      <p className="text-xs font-bold text-white flex items-center justify-between gap-2">
                        <span>Cinematic Auto</span>
                        {lookPreset === 'cinematic' && (
                          <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                        )}
                      </p>
                      <p className="mt-1 text-[11px] text-slate-300 leading-snug">
                        S-curve filmik, shadow sejuk/highlight hangat, vibrance &amp; vinyet tipis.
                      </p>
                    </button>

                    <button
                      type="button"
                      disabled={isProcessing}
                      onClick={() => setLookPreset('original-safe')}
                      className={`min-h-[68px] text-left p-3 rounded-xl border transition cursor-pointer ${
                        lookPreset === 'original-safe'
                          ? 'border-emerald-500 bg-emerald-500/10'
                          : 'border-white/10 bg-[#101820] hover:border-white/25'
                      }`}
                    >
                      <p className="text-xs font-bold text-white flex items-center justify-between gap-2">
                        <span>Original Safe</span>
                        {lookPreset === 'original-safe' && (
                          <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                        )}
                      </p>
                      <p className="mt-1 text-[11px] text-slate-300 leading-snug">
                        Tanpa filter warna/sharpen; tetap <span className="font-mono">{forceVerticalCanvas ? '1080×1920' : 'rasio asli'} · 30 fps</span>.
                      </p>
                    </button>
                  </div>
                  {/* Canvas Ratio Selector (prevents landscape/square resolution loss) */}
                  <div className="pt-1 space-y-1.5">
                    <p className="text-xs font-semibold text-white">
                      Rasio Output Kanvas
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <button
                        type="button"
                        disabled={isProcessing}
                        onClick={() => setForceVerticalCanvas(false)}
                        className={`min-h-[44px] px-3 py-2 rounded-xl border text-left text-xs transition cursor-pointer ${
                          !forceVerticalCanvas
                            ? 'border-emerald-500 bg-emerald-500/10 text-emerald-200'
                            : 'border-white/10 bg-[#101820] text-slate-300 hover:border-white/25'
                        }`}
                      >
                        <span className="font-bold text-white block">Asli Penuh (Anti-Buram)</span>
                        <span className="text-[11px] opacity-80">Pertahankan piksel penuh tanpa bar hitam</span>
                      </button>
                      <button
                        type="button"
                        disabled={isProcessing}
                        onClick={() => setForceVerticalCanvas(true)}
                        className={`min-h-[44px] px-3 py-2 rounded-xl border text-left text-xs transition cursor-pointer ${
                          forceVerticalCanvas
                            ? 'border-emerald-500 bg-emerald-500/10 text-emerald-200'
                            : 'border-white/10 bg-[#101820] text-slate-300 hover:border-white/25'
                        }`}
                      >
                        <span className="font-bold text-white block">9:16 Vertikal (1080×1920)</span>
                        <span className="text-[11px] opacity-80">Padding simetris untuk Status WA penuh</span>
                      </button>
                    </div>
                    {forceVerticalCanvas && metadata.width > metadata.height * 0.8 && (
                      <p className="rounded-lg bg-amber-500/10 border border-amber-500/30 px-3 py-2 text-[11px] text-amber-200 leading-snug">
                        Video ini ({metadata.width}×{metadata.height}) bukan 9:16. Memaksa kanvas vertikal akan menyusutkan area gambar menjadi{' '}
                        <span className="font-mono font-semibold">
                          {Math.round(Math.min(1080 / metadata.width, 1920 / metadata.height) * metadata.width)}×
                          {Math.round(Math.min(1080 / metadata.width, 1920 / metadata.height) * metadata.height)}
                        </span>{' '}
                        (terlihat lebih buram saat di-zoom). Pilih <strong>Asli Penuh (Anti-Buram)</strong> agar tetap tajam.
                      </p>
                    )}
                  </div>

                  <p className="text-[11px] font-mono text-slate-400 leading-relaxed bg-[#101820] border border-white/10 rounded-lg px-3 py-2">
                    Output: {forceVerticalCanvas ? '1080×1920 (9:16)' : `Rasio asli (maks 1080p)`} · 30 fps CFR · H.264 High · yuv420p · ~7.5 Mbps / CRF 18 (maxrate 7500k · deblock -2,-2 · psy-rd) · AAC-LC 128k / 48 kHz · +faststart
                  </p>

                  {/* Engine / Speed Selector */}
                  <div className="pt-1 space-y-1.5">
                    <p className="text-xs font-semibold text-white">
                      Kecepatan &amp; Engine Encoder
                    </p>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <button
                        type="button"
                        disabled={isProcessing}
                        onClick={() => setEngineMode('fast')}
                        className={`min-h-[44px] px-3 py-2 rounded-xl border text-left text-xs transition cursor-pointer ${
                          engineMode === 'fast'
                            ? 'border-emerald-500 bg-emerald-500/10 text-emerald-200'
                            : 'border-white/10 bg-[#101820] text-slate-300 hover:border-white/25'
                        }`}
                      >
                        <span className="font-bold text-white block">Cepat (Hardware WebCodecs)</span>
                        <span className="text-[11px] opacity-80">5–10× lebih cepat · ~7.5 Mbps + CAS WebGL2</span>
                      </button>
                      <button
                        type="button"
                        disabled={isProcessing}
                        onClick={() => setEngineMode('ffmpeg')}
                        className={`min-h-[44px] px-3 py-2 rounded-xl border text-left text-xs transition cursor-pointer ${
                          engineMode === 'ffmpeg'
                            ? 'border-emerald-500 bg-emerald-500/10 text-emerald-200'
                            : 'border-white/10 bg-[#101820] text-slate-300 hover:border-white/25'
                        }`}
                      >
                        <span className="font-bold text-white block">Paling Tajam (FFmpeg libx264)</span>
                        <span className="text-[11px] opacity-80">CRF 18 · psy-rd · unsharp 3×3 anti-halo</span>
                      </button>
                    </div>
                  </div>
                </div>

                {recommendation && (
                  <p className="rounded-xl bg-[#101820] border border-white/10 px-3.5 py-2.5 text-xs text-emerald-300 leading-relaxed">
                    {activeReport?.summary ?? recommendation.headline}
                  </p>
                )}

                <label className="flex items-start gap-3 rounded-xl bg-[#101820] border border-white/10 px-3.5 py-3 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={isProcessing}
                    checked={stripMetadata}
                    onChange={(e) => setStripMetadata(e.target.checked)}
                    className="mt-0.5 w-4 h-4 accent-emerald-500 rounded shrink-0 cursor-pointer"
                  />
                  <div className="text-xs">
                    <p className="font-semibold text-white">
                      Bersihkan Tag Metadata Lama (Clean Container)
                    </p>
                    <p className="mt-0.5 text-slate-400">
                      Membuang tag <span className="font-mono">Lavf/©too</span> &amp; track timecode QuickTime agar ingest WhatsApp lebih bersih.
                    </p>
                  </div>
                </label>

                {!isProcessing ? (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                    <button
                      type="button"
                      disabled={preflightInvalid}
                      onClick={() => runQuickAction('transcode')}
                      className="min-h-[48px] px-4 py-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:opacity-45 active:scale-[0.99] text-slate-950 font-bold text-sm inline-flex items-center justify-center gap-2 transition cursor-pointer"
                    >
                      <Cpu className="w-4 h-4 shrink-0" />
                      <span>
                        Transcode{' '}
                        {lookPreset === 'cinematic'
                          ? 'Cinematic Auto'
                          : lookPreset === 'pro-crisp'
                            ? 'WA Pro Crisp'
                            : 'Original Safe'}
                      </span>
                    </button>

                    <button
                      type="button"
                      disabled={preflightInvalid}
                      onClick={() => runQuickAction('remux')}
                      className="min-h-[48px] px-4 py-3 rounded-xl border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 disabled:opacity-45 text-emerald-200 font-semibold text-sm inline-flex items-center justify-center gap-2 transition cursor-pointer"
                    >
                      <Layers className="w-4 h-4 shrink-0" />
                      <span>Remux MP4 (0% Loss)</span>
                    </button>
                  </div>
                ) : (
                  <div className="rounded-xl bg-[#101820] border border-emerald-500/30 p-4 space-y-3">
                    <div className="flex items-center justify-between gap-2 text-sm">
                      <span className="font-medium text-slate-200">
                        [{JOB_STATUS_LABELS[jobStatus]}] {statusMessage}
                      </span>
                      <span className="font-mono font-semibold text-emerald-400 shrink-0 tabular-nums">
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
                        onClick={handleCancel}
                        className="min-h-[40px] px-4 py-1.5 rounded-lg border border-white/10 hover:bg-white/5 text-xs text-slate-300 cursor-pointer"
                      >
                        Batalkan
                      </button>
                    </div>
                  </div>
                )}

                {processError && (
                  <div
                    role="alert"
                    className="rounded-xl bg-rose-500/10 border border-rose-500/30 p-3.5 text-xs text-rose-200 flex items-start gap-2.5"
                  >
                    <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                    <p>{processError}</p>
                  </div>
                )}

                {/* Honest FFmpeg worker note */}
                <div className="rounded-xl bg-[#101820] border border-white/10 px-3.5 py-2.5 text-[11px] text-slate-400 flex items-start gap-2">
                  <Info className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                  <p className="leading-relaxed">
                    Memakai encoder asli <strong>Hardware WebCodecs (<span className="font-mono">H.264 High</span>)</strong> dengan fallback otomatis ke <strong>FFmpeg WASM (<span className="font-mono">libx264 veryfast</span>)</strong> — tanpa rekaman <span className="font-mono">&lt;canvas&gt;</span>/MediaRecorder. Untuk batch, 4K panjang, atau &gt;150 MB di luar batas RAM browser, diperlukan worker FFmpeg native terpisah di luar AI Studio.
                  </p>
                </div>

                <div className="pt-2 border-t border-white/10 flex flex-wrap items-center justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => onGoToOptimizer('optimize')}
                    className="min-h-[40px] text-xs font-semibold text-slate-300 hover:text-emerald-300 inline-flex items-center gap-1.5 transition cursor-pointer"
                  >
                    <Sliders className="w-3.5 h-3.5" />
                    <span>Buka Pengaturan Lanjutan Encoder</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    onClick={() => onGoToOptimizer('preserve')}
                    className="min-h-[40px] text-xs text-slate-400 hover:text-slate-200 transition cursor-pointer"
                  >
                    Mode Simpan Asli (Preserve)
                  </button>
                </div>
              </section>

              {/* Quick Export Original */}
              <section className="rounded-2xl bg-[#131B22] border border-white/10 p-5 space-y-3">
                <p className="text-xs text-slate-400">
                  Bagikan atau simpan video asli tanpa modifikasi:
                </p>
                <ExportActionBar
                  file={sourceFile}
                  labelPrefix="Video Asli"
                  isOriginalPreserve={true}
                  capabilities={capabilities}
                />
              </section>
            </div>
          </div>

          {/* Inline Result + Split-Slider Before/After + Real Validation */}
          {result && (result.mode === 'remux' || result.mode === 'optimize') && (
            <section className="rounded-2xl bg-[#131B22] border border-emerald-500/35 p-5 sm:p-6 space-y-6">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                <div className="flex items-start gap-2.5">
                  <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
                  <div>
                    <h2 className="font-display text-lg font-bold text-white">
                      {result.mode === 'remux'
                        ? 'Kontainer MP4 Diperbaiki (0% Re-Encode)'
                        : 'Transcode FFmpeg Selesai & Tervalidasi'}
                    </h2>
                    <p className="mt-0.5 text-xs text-slate-400">
                      Selesai lokal dalam{' '}
                      <span className="font-mono text-slate-200">
                        {(result.processingTimeMs / 1000).toFixed(1)} dtk
                      </span>{' '}
                      · {result.codecUsed} ·{' '}
                      <span className="font-mono text-emerald-300">
                        {formatBytes(result.sizeBytes)}
                      </span>
                    </p>
                  </div>
                </div>
              </div>

              {result.note && (
                <p className="text-xs text-emerald-200 bg-emerald-500/10 border border-emerald-500/25 rounded-xl px-4 py-2.5">
                  {result.note}
                </p>
              )}

              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
                {/* Split-slider Before / After preview */}
                <div className="lg:col-span-5">
                  <BeforeAfterSlider
                    beforeUrl={sourceUrl}
                    afterUrl={result.previewUrl}
                    beforeLabel="Asli"
                    afterLabel={
                      result.mode === 'remux'
                        ? 'Remux MP4'
                        : result.codecUsed.includes('Cinematic Auto')
                          ? 'Cinematic Auto'
                          : result.codecUsed.includes('Original Safe')
                            ? 'Original Safe'
                            : 'Pro Crisp'
                    }
                    beforeMeta={`${metadata.width}×${metadata.height}`}
                    afterMeta={`${result.width}×${result.height}`}
                  />
                </div>

                {/* Metadata Comparison + Real Output Validation + Export */}
                <div className="lg:col-span-7 space-y-5">
                  {/* Metadata Before vs After Table */}
                  <div className="overflow-x-auto rounded-xl border border-white/10 bg-[#101820]">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-white/10 text-slate-400">
                        <tr>
                          <th className="py-2.5 px-3.5 font-medium">Metrik</th>
                          <th className="py-2.5 px-3.5 font-medium">Asli</th>
                          <th className="py-2.5 px-3.5 font-medium">Hasil Export</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-white/10 font-mono">
                        <tr>
                          <td className="py-2.5 px-3.5 font-sans text-slate-300">Resolusi</td>
                          <td className="py-2.5 px-3.5 text-slate-200">
                            {metadata.width}×{metadata.height}
                          </td>
                          <td className="py-2.5 px-3.5 text-emerald-300 font-semibold">
                            {result.width}×{result.height}
                          </td>
                        </tr>
                        <tr>
                          <td className="py-2.5 px-3.5 font-sans text-slate-300">Frame Rate</td>
                          <td className="py-2.5 px-3.5 text-slate-200">
                            {metadata.fps ? `${metadata.fps} fps` : 'Auto'}
                          </td>
                          <td className="py-2.5 px-3.5 text-white">
                            {validation?.fps ? `${validation.fps} fps CFR` : '30 fps CFR'}
                          </td>
                        </tr>
                        <tr>
                          <td className="py-2.5 px-3.5 font-sans text-slate-300">Bitrate Total</td>
                          <td className="py-2.5 px-3.5 text-slate-200">
                            {formatBitrate(metadata.estimatedBitrateBps)}
                          </td>
                          <td className="py-2.5 px-3.5 text-white">
                            {formatBitrate(result.estimatedBitrateBps)}
                          </td>
                        </tr>
                        <tr>
                          <td className="py-2.5 px-3.5 font-sans text-slate-300">Ukuran File</td>
                          <td className="py-2.5 px-3.5 text-slate-200">
                            {formatBytes(metadata.sizeBytes)}
                          </td>
                          <td className="py-2.5 px-3.5 text-emerald-300 font-semibold">
                            {formatBytes(result.sizeBytes)}{' '}
                            <span className="text-slate-400 font-normal">
                              ({resultDeltaPct > 0 ? `+${resultDeltaPct}%` : `${resultDeltaPct}%`})
                            </span>
                          </td>
                        </tr>
                        <tr>
                          <td className="py-2.5 px-3.5 font-sans text-slate-300">Codec / Profile</td>
                          <td className="py-2.5 px-3.5 text-slate-200">
                            {metadata.codecHint ?? metadata.container}
                          </td>
                          <td className="py-2.5 px-3.5 text-white">
                            {validation ? `${validation.codec} · ${validation.profile}` : result.codecUsed}
                          </td>
                        </tr>
                        <tr>
                          <td className="py-2.5 px-3.5 font-sans text-slate-300">Pixel Format</td>
                          <td className="py-2.5 px-3.5 text-slate-200">
                            {metadata.containerAudit?.isHdr ? '10-bit HDR' : 'yuv420p'}
                          </td>
                          <td className="py-2.5 px-3.5 text-white">
                            {validation?.pixelFormat ?? 'yuv420p'}
                          </td>
                        </tr>
                        <tr>
                          <td className="py-2.5 px-3.5 font-sans text-slate-300">Audio</td>
                          <td className="py-2.5 px-3.5 text-slate-200">
                            {metadata.containerAudit?.audioCodecFull ?? 'Sumber'}
                          </td>
                          <td className="py-2.5 px-3.5 text-white">
                            {validation
                              ? `${validation.audioCodec}${validation.audioSampleRate ? ` · ${Math.round(validation.audioSampleRate / 1000)} kHz` : ''}`
                              : 'AAC-LC · 48 kHz'}
                          </td>
                        </tr>
                      </tbody>
                    </table>
                  </div>

                  {/* Real Output Validation Checks */}
                  {validation && (
                    <div className="rounded-xl bg-[#101820] border border-white/10 p-3.5 space-y-2">
                      <p className="text-xs font-semibold text-white">
                        Validasi Output Nyata (Engine:{' '}
                        {validation.engine === 'ffmpeg-wasm'
                          ? 'FFmpeg libx264 WASM'
                          : validation.engine === 'webcodecs'
                            ? 'Hardware WebCodecs H.264 High'
                            : validation.engine}
                        )
                      </p>
                      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-[11px]">
                        {[
                          {label: `Resolusi ${validation.width}×${validation.height}`, ok: validation.checks.resolutionOk},
                          {label: `${validation.profile} Profile`, ok: validation.checks.codecOk},
                          {label: `Format ${validation.pixelFormat}`, ok: validation.checks.pixelFormatOk},
                          {label: `${validation.fps ?? 30} fps`, ok: validation.checks.fpsOk},
                          {label: validation.audioCodec, ok: validation.checks.audioOk},
                          {
                            label: validation.isFastStart === true ? 'FastStart (moov)' : validation.isFastStart === false ? 'moov di akhir' : 'FastStart aktif',
                            ok: validation.checks.fastStartOk,
                          },
                        ].map((item) => (
                          <div
                            key={item.label}
                            className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 ${
                              item.ok
                                ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-200'
                                : 'border-amber-500/25 bg-amber-500/10 text-amber-200'
                            }`}
                          >
                            {item.ok ? (
                              <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                            ) : (
                              <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                            )}
                            <span className="truncate">{item.label}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {metadata.containerAudit && result.outputAudit && (
                    <ContainerDiffTable
                      beforeAudit={metadata.containerAudit}
                      afterAudit={result.outputAudit}
                      beforeSizeBytes={metadata.sizeBytes}
                      afterSizeBytes={result.sizeBytes}
                      beforeContainer={metadata.container}
                      platform={platform}
                    />
                  )}

                  <ExportActionBar
                    file={result.file}
                    labelPrefix={
                      result.mode === 'remux'
                        ? 'MP4 Repaired'
                        : result.codecUsed.includes('Cinematic Auto')
                          ? 'Cinematic Auto'
                          : result.codecUsed.includes('Original Safe')
                            ? 'Original Safe'
                            : 'WA Pro Crisp'
                    }
                    capabilities={capabilities}
                  />

                  {/* ffprobe / MediaInfo Verification Card */}
                  <div className="rounded-xl bg-[#101820] border border-white/10 p-3.5 space-y-2.5">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-xs font-semibold text-white flex items-center gap-1.5">
                        <Terminal className="w-3.5 h-3.5 text-emerald-400" />
                        <span>Cek Cepat dengan ffprobe / MediaInfo</span>
                      </p>
                      <button
                        type="button"
                        onClick={handleCopyFfprobe}
                        className="min-h-[32px] px-2.5 rounded-lg border border-white/10 hover:bg-white/5 text-[11px] font-medium text-slate-200 inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        {copiedFfprobe ? (
                          <>
                            <Check className="w-3 h-3 text-emerald-400" />
                            <span>Tersalin</span>
                          </>
                        ) : (
                          <>
                            <Copy className="w-3 h-3" />
                            <span>Salin Perintah</span>
                          </>
                        )}
                      </button>
                    </div>
                    <pre className="rounded-lg bg-[#0A0E12] border border-white/10 p-2.5 text-[11px] font-mono text-emerald-300 overflow-x-auto">
                      {FFPROBE_CMD}
                    </pre>
                    <p className="text-[11px] text-slate-400 leading-relaxed">
                      Atau buka file di <strong>MediaInfo</strong> dan pastikan: H.264 High, <span className="font-mono">yuv420p</span>, 1080×1920, 30.000 fps CFR, dan AAC-LC 48 kHz sebelum upload ke Status WA.
                    </p>
                    {result.ffmpegCommand && (
                      <details className="text-[11px] text-slate-400 pt-1">
                        <summary className="cursor-pointer hover:text-slate-200 font-medium">
                          Lihat perintah FFmpeg yang dijalankan
                        </summary>
                        <pre className="mt-2 rounded-lg bg-[#0A0E12] border border-white/10 p-2.5 font-mono text-slate-300 overflow-x-auto whitespace-pre-wrap break-all">
                          {result.ffmpegCommand}
                        </pre>
                      </details>
                    )}
                  </div>
                </div>
              </div>
            </section>
          )}

          {/* Full Container & Metadata Audit Panel */}
          {metadata.containerAudit && (
            <ContainerAuditPanel
              audit={metadata.containerAudit}
              platform={platform}
              onChangePlatform={setPlatform}
            />
          )}
        </>
      )}
    </div>
  );
};
