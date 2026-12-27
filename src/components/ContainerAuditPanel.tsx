import React from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Layers,
  XCircle,
} from 'lucide-react';
import type {
  CheckStatus,
  ContainerAudit,
  TargetPlatform,
} from '../types/video';
import {formatBytes} from '../utils/videoInspector';

interface ContainerAuditPanelProps {
  audit: ContainerAudit;
  platform: TargetPlatform;
  onChangePlatform: (platform: TargetPlatform) => void;
}

const StatusIcon: React.FC<{status: CheckStatus}> = ({status}) => {
  if (status === 'pass') {
    return <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />;
  }
  if (status === 'warn') {
    return <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />;
  }
  return <XCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />;
};

export const ContainerAuditPanel: React.FC<ContainerAuditPanelProps> = ({
  audit,
  platform,
  onChangePlatform,
}) => {
  const report = audit.reports[platform];
  const scoreColor =
    report.score >= 90
      ? 'text-emerald-400'
      : report.score >= 70
        ? 'text-amber-400'
        : 'text-rose-400';
  const barColor =
    report.score >= 90
      ? 'bg-emerald-500'
      : report.score >= 70
        ? 'bg-amber-400'
        : 'bg-rose-500';

  const boxFlow =
    audit.topLevelBoxes.length > 0
      ? audit.topLevelBoxes.slice(0, 6).join(' → ')
      : 'Non-MP4 / Tidak terdeteksi';

  return (
    <section className="rounded-2xl bg-[#131B22] border border-white/10 p-5 sm:p-6 space-y-5">
      {/* Header + Platform Toggle */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h2 className="font-display text-base sm:text-lg font-semibold text-white flex items-center gap-2">
            <Layers className="w-4 h-4 text-emerald-400 shrink-0" />
            <span>Audit Kontainer &amp; Metadata Video</span>
          </h2>
          <p className="mt-0.5 text-xs text-slate-400">
            Analisis struktur atom MP4, posisi FastStart (<span className="font-mono">moov</span>), HDR/SDR, dan VFR langsung di browser.
          </p>
        </div>

        <div className="inline-flex items-center p-1 rounded-xl bg-[#101820] border border-white/10 self-start shrink-0">
          <button
            type="button"
            onClick={() => onChangePlatform('whatsapp')}
            className={`min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer whitespace-nowrap ${
              platform === 'whatsapp'
                ? 'bg-emerald-500 text-slate-950'
                : 'text-slate-300 hover:text-white'
            }`}
          >
            WhatsApp Status
          </button>
          <button
            type="button"
            onClick={() => onChangePlatform('reels-tiktok')}
            className={`min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer whitespace-nowrap ${
              platform === 'reels-tiktok'
                ? 'bg-emerald-500 text-slate-950'
                : 'text-slate-300 hover:text-white'
            }`}
          >
            TikTok / Reels
          </button>
        </div>
      </div>

      {/* Compatibility Score Summary */}
      <div className="rounded-xl bg-[#101820] border border-white/10 p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-xs text-slate-400">
              Skor Kompatibilitas {platform === 'whatsapp' ? 'WhatsApp Status HD' : 'TikTok / IG Reels / Shorts'}
            </p>
            <p className="mt-0.5 font-display text-sm sm:text-base font-bold text-white">
              {report.label}
            </p>
          </div>
          <span className={`font-mono text-2xl sm:text-3xl font-bold tabular-nums ${scoreColor}`}>
            {report.score}%
          </span>
        </div>

        <div className="w-full h-2 rounded-full bg-slate-800 overflow-hidden">
          <div
            className={`h-full transition-all duration-300 ${barColor}`}
            style={{width: `${Math.max(4, report.score)}%`}}
          />
        </div>

        <p className="text-xs text-slate-300 leading-relaxed">{report.summary}</p>
      </div>

      {/* Real Box / Atom Map */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
        <div className="rounded-xl bg-[#101820] border border-white/10 px-3.5 py-2.5">
          <p className="text-slate-400">Urutan Box MP4</p>
          <p className="mt-0.5 font-mono text-slate-100 truncate" title={boxFlow}>
            {boxFlow}
          </p>
        </div>
        <div className="rounded-xl bg-[#101820] border border-white/10 px-3.5 py-2.5">
          <p className="text-slate-400">Posisi Atom moov / mdat</p>
          <p className="mt-0.5 font-mono text-slate-100">
            {audit.moovOffset !== null && audit.mdatOffset !== null
              ? `${audit.isFastStart ? 'FastStart ✓' : 'Akhir File !'} (${formatBytes(audit.moovOffset)} / ${formatBytes(audit.mdatOffset)})`
              : audit.isFastStart === true
                ? 'FastStart ✓'
                : 'Belum terverifikasi'}
          </p>
        </div>
        <div className="rounded-xl bg-[#101820] border border-white/10 px-3.5 py-2.5">
          <p className="text-slate-400">Encoder / Tag Asli</p>
          <p className="mt-0.5 font-mono text-slate-100 truncate" title={audit.encoderTag ?? 'Tidak ada tag'}>
            {audit.encoderTag ?? 'Bersih / Tanpa Tag'}
          </p>
        </div>
      </div>

      {/* Detailed Check Matrix */}
      <div className="divide-y divide-white/10 rounded-xl border border-white/10 bg-[#101820]">
        {report.checks.map((item) => (
          <div
            key={item.id}
            className="flex items-start justify-between gap-3 px-4 py-3 text-xs sm:text-sm"
          >
            <div className="flex items-start gap-2.5 min-w-0">
              <StatusIcon status={item.status} />
              <div className="min-w-0">
                <p className="font-semibold text-white">{item.label}</p>
                <p className="mt-0.5 text-xs text-slate-400 leading-snug">{item.detail}</p>
              </div>
            </div>
            <span
              className={`font-mono text-xs font-semibold shrink-0 text-right ${
                item.status === 'pass'
                  ? 'text-emerald-300'
                  : item.status === 'warn'
                    ? 'text-amber-300'
                    : 'text-rose-300'
              }`}
            >
              {item.value}
            </span>
          </div>
        ))}
      </div>
    </section>
  );
};

interface ContainerDiffTableProps {
  beforeAudit: ContainerAudit;
  afterAudit: ContainerAudit;
  beforeSizeBytes: number;
  afterSizeBytes: number;
  beforeContainer: string;
  platform: TargetPlatform;
}

export const ContainerDiffTable: React.FC<ContainerDiffTableProps> = ({
  beforeAudit,
  afterAudit,
  beforeSizeBytes,
  afterSizeBytes,
  beforeContainer,
  platform,
}) => {
  const beforeScore = beforeAudit.reports[platform].score;
  const afterScore = afterAudit.reports[platform].score;

  const rows: Array<{label: string; before: string; after: string; improved: boolean}> = [
    {
      label: 'Skor Kompatibilitas',
      before: `${beforeScore}%`,
      after: `${afterScore}%`,
      improved: afterScore > beforeScore,
    },
    {
      label: 'Kontainer & Brand',
      before: `${beforeContainer}${beforeAudit.majorBrand ? ` (${beforeAudit.majorBrand})` : ''}`,
      after: `MP4 (${afterAudit.majorBrand ?? 'mp42'})`,
      improved: beforeContainer !== 'MP4',
    },
    {
      label: 'FastStart (Atom moov)',
      before: beforeAudit.isFastStart ? 'moov di Awal ✓' : 'moov di Akhir / Non-MP4',
      after: afterAudit.isFastStart ? 'moov di Awal ✓' : 'Dioptimalkan',
      improved: !beforeAudit.isFastStart && Boolean(afterAudit.isFastStart),
    },
    {
      label: 'Codec Video',
      before: beforeAudit.videoCodecFull ?? 'Tidak terdeteksi',
      after: afterAudit.videoCodecFull ?? 'H.264 / MP4',
      improved: beforeAudit.videoCodecFull !== afterAudit.videoCodecFull,
    },
    {
      label: 'Ruang Warna',
      before: beforeAudit.colorSpaceLabel,
      after: afterAudit.colorSpaceLabel,
      improved: beforeAudit.isHdr && !afterAudit.isHdr,
    },
    {
      label: 'Track Tambahan',
      before: beforeAudit.extraTrackCount > 0 ? `${beforeAudit.extraTrackCount} track ekstra` : 'Bersih (0)',
      after: afterAudit.extraTrackCount > 0 ? `${afterAudit.extraTrackCount} track ekstra` : 'Bersih (0)',
      improved: beforeAudit.extraTrackCount > afterAudit.extraTrackCount,
    },
    {
      label: 'Ukuran File',
      before: formatBytes(beforeSizeBytes),
      after: formatBytes(afterSizeBytes),
      improved: afterSizeBytes < beforeSizeBytes,
    },
  ];

  return (
    <div className="overflow-x-auto rounded-xl border border-white/10 bg-[#101820]">
      <table className="w-full text-left text-xs sm:text-sm">
        <thead className="border-b border-white/10 text-slate-400">
          <tr>
            <th className="py-2.5 px-4 font-medium">Audit Kontainer</th>
            <th className="py-2.5 px-4 font-medium">Sebelum</th>
            <th className="py-2.5 px-4 font-medium">Sesudah Perbaikan</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-white/10">
          {rows.map((row) => (
            <tr key={row.label}>
              <td className="py-2.5 px-4 text-slate-300">{row.label}</td>
              <td className="py-2.5 px-4 font-mono text-slate-400">{row.before}</td>
              <td className="py-2.5 px-4 font-mono">
                <span
                  className={`inline-flex items-center gap-1.5 font-semibold ${
                    row.improved ? 'text-emerald-400' : 'text-slate-100'
                  }`}
                >
                  {row.improved && <ArrowRight className="w-3.5 h-3.5 shrink-0" />}
                  {row.after}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
};
