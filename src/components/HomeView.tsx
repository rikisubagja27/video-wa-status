import React, {useEffect, useRef, useState} from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Cpu,
  Film,
  FolderOpen,
  Layers,
  Lock,
  Sliders,
  Trash2,
  Upload,
} from 'lucide-react';
import type {
  DeviceCapabilities,
  OptimizationRecommendation,
  OptimizationResult,
  OptimizationSettings,
  TargetPlatform,
  VideoMetadata,
} from '../types/video';
import {optimizeVideoFast, resetFFmpegInstance} from '../utils/ffmpegProcessor';
import {isWebCodecsSupported} from '../utils/webcodecsProcessor';
import {
  formatBitrate,
  formatBytes,
  formatDuration,
} from '../utils/videoInspector';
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
  const [stripMetadata, setStripMetadata] = useState(true);
  const [highFpsChoice, setHighFpsChoice] = useState<'60' | '30'>('60');
  const [applyCasSharpen, setApplyCasSharpen] = useState(false);
  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState(0);
  const [statusMessage, setStatusMessage] = useState('');
  const [processError, setProcessError] = useState<string | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);

  useEffect(() => {
    setProcessError(null);
    setProgress(0);
    setStatusMessage('');
  }, [sourceFile]);

  // For >20s high-FPS videos targeting WhatsApp (~14 MB), 30fps CFR doubles bits-per-frame
  // so every frame stays dramatically sharper instead of starving at ~0.029 bpp.
  useEffect(() => {
    if (metadata && metadata.fps !== null && metadata.fps >= 50) {
      setHighFpsChoice(metadata.durationSec > 20 ? '30' : '60');
    }
  }, [metadata]);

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

  const runQuickAction = async (action: 'remux' | 'transcode') => {
    if (!sourceFile || !metadata) return;
    if (!isWebCodecsSupported() && !capabilities.supportsWasm) {
      setProcessError(
        'Browser ini tidak mendukung WebCodecs maupun WebAssembly. Gunakan tombol Bagikan Video Asli.',
      );
      return;
    }

    const shortSide = Math.min(metadata.width, metadata.height);
    const isHighFpsSource = metadata.fps !== null && metadata.fps >= 50;
    const chosenFps = isHighFpsSource ? highFpsChoice : 'original';

    const jobSettings: OptimizationSettings =
      action === 'remux'
        ? {
            ...settings,
            mode: 'remux',
            targetPlatform: platform,
            stripMetadata,
          }
        : platform === 'reels-tiktok'
          ? {
              mode: 'optimize',
              targetPlatform: 'reels-tiktok',
              stripMetadata,
              quality: shortSide > 1080 ? '1080p' : 'original',
              codec: 'h264',
              audio: 'aac-192',
              rateControl: 'vbr',
              targetSizeMb: 14,
              crfPreset: 'lossless-visual',
              bitrate: shortSide >= 1080 ? '12m' : '8m',
              fps: chosenFps,
              enforceCfr: true,
              lanczosSharpen: applyCasSharpen,
              enhanceLevel: applyCasSharpen ? 'balanced' : 'off',
            }
          : {
              mode: 'optimize',
              targetPlatform: 'whatsapp',
              stripMetadata,
              quality: shortSide > 1080 ? '1080p' : 'original',
              codec: 'h264',
              audio: metadata.container === 'MP4' ? 'copy' : 'aac-192',
              // Clips > 30s get split by WhatsApp Status anyway; avoid starving them in 14 MB
              rateControl: metadata.durationSec > 30 ? 'crf' : 'target-size',
              targetSizeMb: 14,
              crfPreset: 'lossless-visual',
              bitrate: 'wa-auto',
              fps: chosenFps,
              enforceCfr: true,
              lanczosSharpen: applyCasSharpen,
              enhanceLevel: applyCasSharpen ? 'balanced' : 'off',
            };

    cancelledRef.current = false;
    setProcessError(null);
    setIsProcessing(true);
    setProgress(2);
    setStatusMessage(
      action === 'remux'
        ? 'Memperbaiki kontainer MP4 & memindahkan atom moov ke awal (0% Loss)...'
        : `Melakukan transcode bersih untuk ${platform === 'whatsapp' ? 'WhatsApp Status HD' : 'TikTok / Reels'}...`,
    );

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
        onOptimizationComplete(processed);
      }
    } catch (err) {
      resetFFmpegInstance();
      if (!cancelledRef.current) {
        setProcessError(
          err instanceof Error
            ? err.message
            : 'Gagal memproses video di memori perangkat.',
        );
      }
    } finally {
      setIsProcessing(false);
    }
  };

  const handleCancel = () => {
    cancelledRef.current = true;
    resetFFmpegInstance();
    setIsProcessing(false);
    setProgress(0);
    setStatusMessage('Proses dibatalkan dan memori dibersihkan.');
  };

  const activeReport = metadata?.containerAudit?.reports[platform];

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
              Inspeksi Metadata, Perbaikan Kontainer MP4 &amp; Transcode HD Lokal
            </h1>
            <p className="text-sm sm:text-base text-slate-300 leading-relaxed">
              Periksa struktur atom <span className="font-mono text-emerald-300">moov/mdat</span> FastStart, warna HDR/SDR, dan VFR — lalu perbaiki kontainer MP4 tanpa re-encoding (0% loss) atau transcode cerdas agar siap unggah ke WhatsApp Status, TikTok, dan Reels.
            </p>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-400 pt-1">
              <span className="inline-flex items-center gap-1.5">
                <Lock className="w-3.5 h-3.5 text-emerald-400" />
                100% Lokal (Zero Upload)
              </span>
              <span aria-hidden="true">·</span>
              <span>Remux FastStart 0% Loss</span>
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
            Mendukung MP4, MOV (iPhone), M4V, WebM, dan 3GP. Sistem otomatis memindai struktur atom MP4, posisi FastStart, HDR/SDR, VFR, dan kesiapan unggah platform.
          </p>
          <div className="mt-6 grid grid-cols-1 sm:grid-cols-3 gap-3 max-w-2xl mx-auto text-left text-xs">
            <div className="rounded-xl bg-[#131B22] border border-white/10 p-3.5">
              <p className="font-semibold text-emerald-300">1. Audit Atom MP4</p>
              <p className="mt-1 text-slate-400">Cek posisi moov/mdat, codec string, HDR, dan VFR secara real.</p>
            </div>
            <div className="rounded-xl bg-[#131B22] border border-white/10 p-3.5">
              <p className="font-semibold text-emerald-300">2. Remux 0% Loss</p>
              <p className="mt-1 text-slate-400">Perbaiki kontainer MP4 &amp; FastStart tanpa menurunkan kualitas 1 piksel pun.</p>
            </div>
            <div className="rounded-xl bg-[#131B22] border border-white/10 p-3.5">
              <p className="font-semibold text-emerald-300">3. Transcode Bersih</p>
              <p className="mt-1 text-slate-400">Normalisasi H.264 High, SDR BT.709, CFR, dan ukuran aman WA/Reels.</p>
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

      {/* Loaded Video Inspector + Quick Vague-Style Actions */}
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

            {/* Right: One-Tap Vague Transcode Actions */}
            <div className="lg:col-span-7 flex flex-col gap-5">
              <section className="rounded-2xl bg-[#131B22] border border-white/10 p-5 sm:p-6 space-y-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h2 className="font-display text-lg font-semibold text-white">
                      Aksi Cepat Perbaikan &amp; Transcode
                    </h2>
                    <p className="mt-0.5 text-xs text-slate-400 truncate max-w-md" title={metadata.name}>
                      {metadata.name}
                    </p>
                  </div>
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
                      Skor {activeReport.score}%
                    </span>
                  )}
                </div>

                {recommendation && (
                  <p className="rounded-xl bg-[#101820] border border-white/10 px-3.5 py-2.5 text-xs text-emerald-300 leading-relaxed">
                    {activeReport?.summary ?? recommendation.headline}
                  </p>
                )}

                {metadata.fps !== null && metadata.fps >= 50 && (
                  <div className="rounded-xl bg-[#101820] border border-white/10 p-3 space-y-2">
                    <p className="text-xs font-semibold text-white">
                      Kelancaran Frame Rate (Sumber {Math.round(metadata.fps)} fps Terdeteksi)
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        disabled={isProcessing}
                        onClick={() => setHighFpsChoice('60')}
                        className={`min-h-[40px] px-3 py-2 rounded-lg border text-xs font-semibold transition cursor-pointer ${
                          highFpsChoice === '60'
                            ? 'border-emerald-500 bg-emerald-500/15 text-emerald-200'
                            : 'border-white/10 bg-[#131B22] text-slate-300 hover:border-white/25'
                        }`}
                      >
                        60 fps CFR (Paling Halus)
                      </button>
                      <button
                        type="button"
                        disabled={isProcessing}
                        onClick={() => setHighFpsChoice('30')}
                        className={`min-h-[40px] px-3 py-2 rounded-lg border text-xs font-semibold transition cursor-pointer ${
                          highFpsChoice === '30'
                            ? 'border-emerald-500 bg-emerald-500/15 text-emerald-200'
                            : 'border-white/10 bg-[#131B22] text-slate-300 hover:border-white/25'
                        }`}
                      >
                        30 fps CFR (Stabil WA)
                      </button>
                    </div>
                  </div>
                )}

                <label className="flex items-start gap-3 rounded-xl bg-[#101820] border border-white/10 px-3.5 py-3 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={isProcessing}
                    checked={applyCasSharpen}
                    onChange={(e) => setApplyCasSharpen(e.target.checked)}
                    className="mt-0.5 w-4 h-4 accent-emerald-500 rounded shrink-0 cursor-pointer"
                  />
                  <div className="text-xs">
                    <p className="font-semibold text-white">
                      Pertajam Halus (CAS GPU · Tanpa Ubah Warna)
                    </p>
                    <p className="mt-0.5 text-slate-400">
                      Aktifkan jika video sumber terasa lembut/buram. Mempertegas tepi detail secara adaptif tanpa mengubah warna maupun kontras.
                    </p>
                  </div>
                </label>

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
                      Bersihkan Tag Metadata &amp; Track Ekstra (Clean Container)
                    </p>
                    <p className="mt-0.5 text-slate-400">
                      Membuang tag encoder lama (<span className="font-mono">Lavf/©too</span>) dan track timecode QuickTime agar ingest platform lebih bersih.
                    </p>
                  </div>
                </label>

                {!isProcessing ? (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
                    <button
                      type="button"
                      onClick={() => runQuickAction('remux')}
                      className="min-h-[48px] px-4 py-3 rounded-xl bg-emerald-500 hover:bg-emerald-400 active:scale-[0.99] text-slate-950 font-bold text-sm inline-flex items-center justify-center gap-2 transition cursor-pointer"
                    >
                      <Layers className="w-4 h-4 shrink-0" />
                      <span>Perbaiki Kontainer (0% Loss)</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => runQuickAction('transcode')}
                      className="min-h-[48px] px-4 py-3 rounded-xl border border-emerald-500/40 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-200 font-semibold text-sm inline-flex items-center justify-center gap-2 transition cursor-pointer"
                    >
                      <Cpu className="w-4 h-4 shrink-0" />
                      <span>
                        Transcode {platform === 'whatsapp' ? 'WA Status HD' : 'TikTok / Reels'}
                      </span>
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
                        onClick={handleCancel}
                        className="min-h-[38px] px-4 py-1.5 rounded-lg border border-white/10 hover:bg-white/5 text-xs text-slate-300 cursor-pointer"
                      >
                        Batalkan
                      </button>
                    </div>
                  </div>
                )}

                {processError && (
                  <div
                    role="alert"
                    className="rounded-xl bg-amber-500/10 border border-amber-500/30 p-3.5 text-xs text-amber-200 flex items-start gap-2.5"
                  >
                    <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                    <p>{processError}</p>
                  </div>
                )}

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

          {/* Inline Result + Before/After Container Audit Diff */}
          {result && (result.mode === 'remux' || result.mode === 'optimize') && (
            <section className="rounded-2xl bg-[#131B22] border border-emerald-500/35 p-5 sm:p-6 space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
                <div className="flex items-start gap-2.5">
                  <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
                  <div>
                    <h2 className="font-display text-lg font-bold text-white">
                      {result.mode === 'remux'
                        ? 'Kontainer MP4 Diperbaiki (0% Re-Encode)'
                        : 'Transcode Selesai & Siap Unggah'}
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

              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
                <div className="lg:col-span-5 rounded-xl overflow-hidden bg-black border border-white/10 flex items-center justify-center max-h-[360px]">
                  <video
                    src={result.previewUrl}
                    controls
                    playsInline
                    preload="metadata"
                    className="w-full max-h-[360px] object-contain"
                  />
                </div>

                <div className="lg:col-span-7 space-y-4">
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
                      result.mode === 'remux' ? 'MP4 Repaired' : 'HD Transcode'
                    }
                    capabilities={capabilities}
                  />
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
