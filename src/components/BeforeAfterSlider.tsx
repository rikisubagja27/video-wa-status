import React, {useEffect, useRef, useState} from 'react';
import {Pause, Play, RotateCcw, Volume2, VolumeX} from 'lucide-react';
import {formatDuration} from '../utils/videoInspector';

interface BeforeAfterSliderProps {
  beforeUrl: string;
  afterUrl: string;
  beforeLabel?: string;
  afterLabel?: string;
  beforeMeta?: string;
  afterMeta?: string;
}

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
  const [splitPct, setSplitPct] = useState(50);
  const [isPlaying, setIsPlaying] = useState(false);
  const [isMuted, setIsMuted] = useState(true);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);

  useEffect(() => {
    setIsPlaying(false);
    setCurrentTime(0);
    setSplitPct(50);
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

  return (
    <div className="space-y-3">
      <div className="relative w-full aspect-[9/16] max-h-[500px] mx-auto rounded-xl overflow-hidden bg-black border border-white/10 select-none">
        {/* Bottom layer: Exported Result (visible on the right side) */}
        <video
          ref={afterRef}
          src={afterUrl}
          playsInline
          preload="metadata"
          muted={isMuted}
          className="absolute inset-0 w-full h-full object-contain bg-black"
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
            className="w-full h-full object-contain bg-black"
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

        {/* Accessible invisible drag overlay covering entire preview */}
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
      </div>

      {/* Synced Playback Controls */}
      <div className="rounded-xl bg-[#101820] border border-white/10 p-2.5 flex flex-wrap items-center gap-2">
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

      <p className="text-[11px] text-slate-400 text-center">
        Geser garis hijau ke kiri/kanan pada video untuk membandingkan detail <strong className="text-slate-200">{beforeLabel}</strong> vs <strong className="text-emerald-300">{afterLabel}</strong> ({splitPct}%).
      </p>
    </div>
  );
};
