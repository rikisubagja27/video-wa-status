import React, {useEffect, useRef, useState} from 'react';
import {Pause, Play, RotateCcw, Volume2, VolumeX, ZoomIn, ZoomOut} from 'lucide-react';
import {formatDuration} from '../utils/videoInspector';

interface BeforeAfterSliderProps {
  beforeUrl: string;
  afterUrl: string;
  beforeLabel?: string;
  afterLabel?: string;
  beforeMeta?: string;
  afterMeta?: string;
}

const ZOOM_LEVELS = [1, 2, 3] as const;

export const BeforeAfterSlider: React.FC<BeforeAfterSliderProps> = ({
  beforeUrl,
  afterUrl,
  beforeLabel = 'Asli',
  afterLabel = 'Hasil Export',
  beforeMeta,
  afterMeta,
}) => {
  const beforeRef = useRef<HTMLVideoElement>(null);
  const afterRef = useRef<HTMLVideoElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{startX: number; startY: number; basePanX: number; basePanY: number} | null>(null);
  const [splitPct, setSplitPct] = useState(50);
  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<{x: number; y: number}>({x: 0, y: 0});
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(true);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);

  useEffect(() => {
    setIsPlaying(false);
    setCurrentTime(0);
    setSplitPct(50);
    setZoom(1);
    setPan({x: 0, y: 0});
  }, [beforeUrl, afterUrl]);

  useEffect(() => {
    const afterEl = afterRef.current;
    const beforeEl = beforeRef.current;
    if (!afterEl) return;

    const handleTimeUpdate = () => {
      const t = afterEl.currentTime;
      setCurrentTime(t);
      if (beforeEl && Math.abs(beforeEl.currentTime - t) > 0.14) {
        try {
          beforeEl.currentTime = t;
        } catch {
          // Ignore seek errors while metadata loads
        }
      }
    };
    const handleLoaded = () => {
      if (Number.isFinite(afterEl.duration) && afterEl.duration > 0) {
        setDuration(afterEl.duration);
      }
    };
    const handleEnded = () => {
      setIsPlaying(false);
      if (beforeEl) beforeEl.pause();
    };

    afterEl.addEventListener('timeupdate', handleTimeUpdate);
    afterEl.addEventListener('loadedmetadata', handleLoaded);
    afterEl.addEventListener('ended', handleEnded);
    return () => {
      afterEl.removeEventListener('timeupdate', handleTimeUpdate);
      afterEl.removeEventListener('loadedmetadata', handleLoaded);
      afterEl.removeEventListener('ended', handleEnded);
    };
  }, [afterUrl, beforeUrl]);

  const clampPan = (x: number, y: number, scale: number) => {
    if (scale <= 1 || !stageRef.current) return {x: 0, y: 0};
    const rect = stageRef.current.getBoundingClientRect();
    const maxX = Math.max(0, (rect.width * (scale - 1)) / 2);
    const maxY = Math.max(0, (rect.height * (scale - 1)) / 2);
    return {
      x: Math.max(-maxX, Math.min(maxX, x)),
      y: Math.max(-maxY, Math.min(maxY, y)),
    };
  };

  const applyZoom = (nextZoom: number) => {
    const clamped = Math.max(1, Math.min(3, nextZoom));
    setZoom(clamped);
    setPan((prev) => clampPan(prev.x, prev.y, clamped));
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (zoom <= 1) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      basePanX: pan.x,
      basePanY: pan.y,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current || zoom <= 1) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    setPan(clampPan(dragRef.current.basePanX + dx, dragRef.current.basePanY + dy, zoom));
  };

  const handlePointerUp = () => {
    dragRef.current = null;
  };

  const togglePlay = async () => {
    const beforeEl = beforeRef.current;
    const afterEl = afterRef.current;
    if (!beforeEl || !afterEl) return;

    if (isPlaying) {
      beforeEl.pause();
      afterEl.pause();
      setIsPlaying(false);
      return;
    }

    try {
      beforeEl.currentTime = afterEl.currentTime;
    } catch {
      // Ignore seek error before ready
    }
    beforeEl.muted = true;
    afterEl.muted = isMuted;

    try {
      await Promise.all([afterEl.play(), beforeEl.play()]);
      setIsPlaying(true);
    } catch {
      setIsPlaying(false);
    }
  };

  const handleRestart = () => {
    const beforeEl = beforeRef.current;
    const afterEl = afterRef.current;
    if (!beforeEl || !afterEl) return;
    beforeEl.currentTime = 0;
    afterEl.currentTime = 0;
    setCurrentTime(0);
  };

  const toggleMute = () => {
    const next = !isMuted;
    setIsMuted(next);
    if (afterRef.current) {
      afterRef.current.muted = next;
    }
  };

  const handleScrub = (e: React.ChangeEvent<HTMLInputElement>) => {
    const nextTime = Number(e.target.value);
    setCurrentTime(nextTime);
    if (afterRef.current) afterRef.current.currentTime = nextTime;
    if (beforeRef.current) beforeRef.current.currentTime = nextTime;
  };

  const videoTransform =
    zoom > 1 ? `translate(${pan.x}px, ${pan.y}px) scale(${zoom})` : undefined;

  return (
    <div className="space-y-3">
      <div
        ref={stageRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        className={`relative w-full aspect-[9/16] max-h-[500px] mx-auto rounded-xl overflow-hidden bg-black border border-white/10 select-none ${
          zoom > 1 ? 'cursor-grab active:cursor-grabbing touch-none' : ''
        }`}
      >
        {/* Bottom layer: Exported Result (visible on the right side) */}
        <video
          ref={afterRef}
          src={afterUrl}
          playsInline
          preload="metadata"
          muted={isMuted}
          style={{transform: videoTransform, transformOrigin: 'center center'}}
          className="absolute inset-0 w-full h-full object-contain bg-black will-change-transform"
        />

        {/* Top layer: Original Source clipped to left side */}
        <div
          className="absolute inset-0 pointer-events-none"
          style={{clipPath: `inset(0 ${100 - splitPct}% 0 0)`}}
        >
          <video
            ref={beforeRef}
            src={beforeUrl}
            playsInline
            preload="metadata"
            muted
            style={{transform: videoTransform, transformOrigin: 'center center'}}
            className="w-full h-full object-contain bg-black will-change-transform"
          />
        </div>

        {/* Corner Labels */}
        <div className="absolute top-2.5 left-2.5 pointer-events-none rounded-md bg-black/75 border border-white/15 px-2 py-1 text-[11px] font-semibold text-slate-100">
          <span>{beforeLabel}</span>
          {beforeMeta && (
            <span className="ml-1.5 font-mono font-normal text-slate-300">
              {beforeMeta}
            </span>
          )}
        </div>
        <div className="absolute top-2.5 right-2.5 pointer-events-none rounded-md bg-emerald-950/85 border border-emerald-400/35 px-2 py-1 text-[11px] font-semibold text-emerald-200">
          <span>{afterLabel}</span>
          {afterMeta && (
            <span className="ml-1.5 font-mono font-normal text-emerald-300">
              {afterMeta}
            </span>
          )}
        </div>

        {/* Zoom badge when magnified */}
        {zoom > 1 && (
          <div className="absolute bottom-2.5 left-1/2 -translate-x-1/2 pointer-events-none rounded-md bg-black/80 border border-emerald-400/40 px-2.5 py-1 text-[11px] font-mono text-emerald-300">
            Zoom {zoom}× · geser untuk cek detail
          </div>
        )}

        {/* Vertical divider line & handle */}
        <div
          className="absolute top-0 bottom-0 w-0.5 bg-emerald-400 shadow-[0_0_8px_rgba(16,185,129,0.75)] pointer-events-none"
          style={{left: `${splitPct}%`}}
        >
          <div className="absolute top-1/2 -translate-x-1/2 -translate-y-1/2 w-9 h-9 rounded-full bg-[#0A0E12]/90 border-2 border-emerald-400 flex items-center justify-center shadow-lg">
            <span className="text-[11px] font-bold text-emerald-300 leading-none">
              &#8596;
            </span>
          </div>
        </div>

        {/* When 1x, dragging anywhere moves the split divider smoothly; when zoomed (>1x), dragging pans the frame */}
        {zoom <= 1 && (
          <input
            type="range"
            min={0}
            max={100}
            step={1}
            value={splitPct}
            onChange={(e) => setSplitPct(Number(e.target.value))}
            aria-label="Geser perbandingan video asli dan hasil export"
            className="absolute inset-0 w-full h-full opacity-0 cursor-ew-resize z-10 m-0"
          />
        )}
      </div>

      {/* Dedicated split slider when zoomed so user can pan the video AND scrub the divider */}
      {zoom > 1 && (
        <div className="rounded-xl bg-[#101820] border border-emerald-500/25 px-3 py-2 flex items-center gap-2.5">
          <span className="text-[11px] text-slate-300 shrink-0 font-medium">
            Garis Banding
          </span>
          <input
            type="range"
            min={0}
            max={100}
            step={1}
            value={splitPct}
            onChange={(e) => setSplitPct(Number(e.target.value))}
            aria-label="Geser garis perbandingan saat zoom"
            className="w-full accent-emerald-500 cursor-pointer"
          />
          <span className="font-mono text-[11px] text-emerald-300 shrink-0 tabular-nums w-9 text-right">
            {splitPct}%
          </span>
        </div>
      )}

      {/* Synced Playback & Zoom Controls */}
      <div className="rounded-xl bg-[#101820] border border-white/10 p-2.5 space-y-2">
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={togglePlay}
            className="min-h-[44px] min-w-[44px] px-3 rounded-lg bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold text-xs inline-flex items-center justify-center gap-1.5 transition cursor-pointer shrink-0"
            aria-label={isPlaying ? 'Jeda kedua video' : 'Putar kedua video bersamaan'}
          >
            {isPlaying ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4 fill-current" />}
            <span>{isPlaying ? 'Jeda' : 'Putar'}</span>
          </button>

          <button
            type="button"
            onClick={handleRestart}
            className="min-h-[44px] min-w-[44px] rounded-lg border border-white/10 hover:bg-white/5 text-slate-300 inline-flex items-center justify-center transition cursor-pointer shrink-0"
            aria-label="Ulang dari awal"
          >
            <RotateCcw className="w-4 h-4" />
          </button>

          <button
            type="button"
            onClick={toggleMute}
            className="min-h-[44px] min-w-[44px] rounded-lg border border-white/10 hover:bg-white/5 text-slate-300 inline-flex items-center justify-center transition cursor-pointer shrink-0"
            aria-label={isMuted ? 'Nyalakan audio hasil export' : 'Bisukan audio'}
          >
            {isMuted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4 text-emerald-400" />}
          </button>

          <div className="flex-1 min-w-[120px] flex items-center gap-2 px-1">
            <input
              type="range"
              min={0}
              max={duration > 0 ? duration : 1}
              step={0.05}
              value={Math.min(currentTime, duration > 0 ? duration : 1)}
              onChange={handleScrub}
              aria-label="Posisi waktu preview"
              className="w-full accent-emerald-500 cursor-pointer"
            />
            <span className="font-mono text-[11px] text-slate-400 shrink-0 tabular-nums">
              {formatDuration(currentTime)}
            </span>
          </div>
        </div>

        {/* Zoom inspection bar */}
        <div className="flex items-center justify-between gap-2 pt-2 border-t border-white/10">
          <span className="text-[11px] text-slate-400 inline-flex items-center gap-1.5">
            {zoom > 1 ? (
              <ZoomOut className="w-3.5 h-3.5 text-emerald-400" />
            ) : (
              <ZoomIn className="w-3.5 h-3.5 text-emerald-400" />
            )}
            <span>Cek Ketajaman Zoom</span>
          </span>
          <div className="flex items-center gap-1.5">
            {ZOOM_LEVELS.map((level) => (
              <button
                key={level}
                type="button"
                onClick={() => applyZoom(level)}
                className={`min-h-[34px] px-2.5 rounded-lg border text-[11px] font-mono font-semibold transition cursor-pointer ${
                  zoom === level
                    ? 'border-emerald-500 bg-emerald-500/15 text-emerald-300'
                    : 'border-white/10 bg-[#131B22] text-slate-300 hover:border-white/25'
                }`}
              >
                {level}×
              </button>
            ))}
          </div>
        </div>
      </div>

      <p className="text-[11px] text-slate-400 text-center">
        {zoom > 1
          ? `Zoom ${zoom}× aktif: seret layar video untuk cek detail piksel, lalu geser slider Garis Banding (${splitPct}%).`
          : `Geser garis hijau untuk membandingkan detail ${beforeLabel} vs ${afterLabel} (${splitPct}%), atau pilih zoom 2×/3×.`}
      </p>
    </div>
  );
};
