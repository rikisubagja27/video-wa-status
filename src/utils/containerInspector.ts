import type {
  CheckStatus,
  ContainerAudit,
  ContainerCheckItem,
  PlatformAuditReport,
  TargetPlatform,
} from '../types/video';

interface Mp4BoxScanResult {
  majorBrand: string | null;
  compatibleBrands: string[];
  topLevelBoxes: string[];
  moovOffset: number | null;
  mdatOffset: number | null;
  isFastStart: boolean | null;
  encoderTag: string | null;
  hasDataOrTimecodeTrack: boolean;
}

function readAscii(view: DataView, offset: number, length: number): string {
  let out = '';
  const end = Math.min(view.byteLength, offset + length);
  for (let i = offset; i < end; i++) {
    const code = view.getUint8(i);
    out += code >= 32 && code <= 126 ? String.fromCharCode(code) : ' ';
  }
  return out;
}

function findBytesAscii(bytes: Uint8Array, needle: string): number {
  const target = Array.from(needle).map((c) => c.charCodeAt(0));
  outer: for (let i = 0; i <= bytes.length - target.length; i++) {
    for (let j = 0; j < target.length; j++) {
      if (bytes[i + j] !== target[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function extractEncoderTag(moovBytes: Uint8Array): string | null {
  // Look for ISO/iTunes ©too atom (0xA9 0x74 0x6F 0x6F) followed by 'data'
  const pattern = [0xa9, 0x74, 0x6f, 0x6f];
  for (let i = 0; i <= moovBytes.length - 20; i++) {
    if (
      moovBytes[i] === pattern[0] &&
      moovBytes[i + 1] === pattern[1] &&
      moovBytes[i + 2] === pattern[2] &&
      moovBytes[i + 3] === pattern[3]
    ) {
      const sliceEnd = Math.min(moovBytes.length, i + 96);
      const windowSlice = moovBytes.subarray(i, sliceEnd);
      const dataPos = findBytesAscii(windowSlice, 'data');
      if (dataPos !== -1 && dataPos + 12 < windowSlice.length) {
        const view = new DataView(
          windowSlice.buffer,
          windowSlice.byteOffset,
          windowSlice.byteLength,
        );
        const atomSize = dataPos >= 4 ? view.getUint32(dataPos - 4, false) : 0;
        const textStart = dataPos + 12;
        const textLen = atomSize > 16 ? Math.min(atomSize - 16, windowSlice.length - textStart) : Math.min(40, windowSlice.length - textStart);
        if (textLen > 0) {
          const decoded = new TextDecoder('utf-8', {fatal: false})
            .decode(windowSlice.subarray(textStart, textStart + textLen))
            .replace(/[\x00-\x1F\x7F]+/g, '')
            .trim();
          if (decoded.length > 0 && decoded.length <= 64) {
            return decoded;
          }
        }
      }
    }
  }
  return null;
}

/**
 * Walks top-level ISO BMFF / MP4 / MOV boxes using small byte-range slices
 * so large videos never blow up mobile Safari RAM.
 */
async function scanMp4Boxes(file: File): Promise<Mp4BoxScanResult> {
  const result: Mp4BoxScanResult = {
    majorBrand: null,
    compatibleBrands: [],
    topLevelBoxes: [],
    moovOffset: null,
    mdatOffset: null,
    isFastStart: null,
    encoderTag: null,
    hasDataOrTimecodeTrack: false,
  };

  const fileSize = file.size;
  if (fileSize < 12) return result;

  let offset = 0;
  let guard = 0;

  while (offset + 8 <= fileSize && guard < 128) {
    guard++;
    const headerBuf = await file.slice(offset, Math.min(fileSize, offset + 16)).arrayBuffer();
    if (headerBuf.byteLength < 8) break;
    const view = new DataView(headerBuf);
    const size32 = view.getUint32(0, false);
    const type = readAscii(view, 4, 4);

    if (!/^[a-zA-Z0-9\x20_-]{4}$/.test(type)) {
      break;
    }

    let boxSize = size32;
    let headerSize = 8;

    if (size32 === 1) {
      if (headerBuf.byteLength < 16) break;
      const hi = view.getUint32(8, false);
      const lo = view.getUint32(12, false);
      boxSize = hi * 0x100000000 + lo;
      headerSize = 16;
    } else if (size32 === 0) {
      boxSize = fileSize - offset;
    }

    if (boxSize < headerSize || offset + boxSize > fileSize + 8) {
      break;
    }

    result.topLevelBoxes.push(type.trim() || type);

    if (type === 'ftyp') {
      const ftypLen = Math.min(boxSize, 128);
      const ftypBuf = await file.slice(offset, offset + ftypLen).arrayBuffer();
      const ftypView = new DataView(ftypBuf);
      if (ftypBuf.byteLength >= 16) {
        result.majorBrand = readAscii(ftypView, 8, 4).trim();
        for (let b = 16; b + 4 <= ftypBuf.byteLength; b += 4) {
          const brand = readAscii(ftypView, b, 4).trim();
          if (brand && !result.compatibleBrands.includes(brand)) {
            result.compatibleBrands.push(brand);
          }
        }
      }
    } else if (type === 'moov' && result.moovOffset === null) {
      result.moovOffset = offset;
      // Only scan up to 2 MB of moov metadata atom for ©too encoder tag & tmcd/text tracks
      const scanLen = Math.min(boxSize, 2 * 1024 * 1024);
      const moovBuf = await file.slice(offset, offset + scanLen).arrayBuffer();
      const moovBytes = new Uint8Array(moovBuf);
      result.encoderTag = extractEncoderTag(moovBytes);
      if (
        findBytesAscii(moovBytes, 'tmcd') !== -1 ||
        findBytesAscii(moovBytes, 'mebx') !== -1
      ) {
        result.hasDataOrTimecodeTrack = true;
      }
    } else if (type === 'mdat' && result.mdatOffset === null) {
      result.mdatOffset = offset;
    }

    offset += boxSize;
  }

  if (result.moovOffset !== null && result.mdatOffset !== null) {
    result.isFastStart = result.moovOffset < result.mdatOffset;
  }

  return result;
}

function buildPlatformReport(
  platform: TargetPlatform,
  params: {
    container: string;
    sizeBytes: number;
    durationSec: number;
    width: number;
    height: number;
    fps: number | null;
    majorBrand: string | null;
    isFastStart: boolean | null;
    videoCodecFull: string | null;
    audioCodecFull: string | null;
    audioSampleRate: number | null;
    isHdr: boolean;
    colorSpaceLabel: string;
    isVfrSuspected: boolean | null;
    extraTrackCount: number;
    hasSubtitleOrDataTrack: boolean;
    estimatedBitrateBps: number | null;
  },
): PlatformAuditReport {
  const checks: ContainerCheckItem[] = [];
  const isMP4 = params.container === 'MP4';
  const mbSize = params.sizeBytes / (1024 * 1024);
  const shortSide = Math.min(params.width, params.height);
  const longSide = Math.max(params.width, params.height);
  const codecLower = (params.videoCodecFull ?? '').toLowerCase();
  const isH264 = codecLower.startsWith('avc') || codecLower.includes('h.264');
  const isHevc =
    codecLower.startsWith('hvc') ||
    codecLower.startsWith('hev') ||
    codecLower.includes('h.265') ||
    codecLower.includes('hevc');
  const audioLower = (params.audioCodecFull ?? '').toLowerCase();
  const isAac = audioLower.includes('mp4a') || audioLower.includes('aac');
  const bitrateMbps = params.estimatedBitrateBps ? params.estimatedBitrateBps / 1_000_000 : 0;

  let score = 100;
  let needsContainerRepair = false;
  let needsTranscode = false;

  const penalize = (status: CheckStatus, warnPts: number, failPts: number) => {
    if (status === 'warn') score -= warnPts;
    if (status === 'fail') score -= failPts;
  };

  // 1. Container format check
  const containerStatus: CheckStatus = isMP4 ? 'pass' : 'fail';
  penalize(containerStatus, 0, 18);
  if (!isMP4) needsContainerRepair = true;
  checks.push({
    id: 'container',
    label: 'Kontainer & Brand',
    value: isMP4
      ? `MP4 (${params.majorBrand ?? 'isom'})`
      : `${params.container}${params.majorBrand ? ` (${params.majorBrand})` : ''}`,
    status: containerStatus,
    detail: isMP4
      ? 'Format MP4 standar siap di-ingest platform.'
      : 'Disarankan remux ke kontainer MP4 (mp42/isom) agar tidak diproses kasar oleh platform.',
  });

  // 2. FastStart (moov atom position)
  if (params.isFastStart !== null) {
    const fsStatus: CheckStatus = params.isFastStart ? 'pass' : 'fail';
    penalize(fsStatus, 0, 16);
    if (!params.isFastStart) needsContainerRepair = true;
    checks.push({
      id: 'faststart',
      label: 'Struktur Atom (FastStart)',
      value: params.isFastStart ? 'moov di Awal File' : 'moov di Akhir File',
      status: fsStatus,
      detail: params.isFastStart
        ? 'Header index berada di depan sehingga pemutaran & ingest jauh lebih bersih.'
        : 'Atom moov belum di awal. Perbaiki dengan Remux Kontainer MP4 (0% loss) untuk memindahkannya.',
    });
  } else {
    checks.push({
      id: 'faststart',
      label: 'Struktur Atom (FastStart)',
      value: isMP4 ? 'Perlu Remux Cepat' : 'Non-MP4',
      status: 'warn',
      detail: 'Struktur atom tidak standar; remux MP4 memastikan +faststart aktif.',
    });
    penalize('warn', 8, 0);
    needsContainerRepair = true;
  }

  // 3. Video Codec check
  const codecStatus: CheckStatus = isH264 ? 'pass' : isHevc ? 'warn' : 'fail';
  penalize(codecStatus, 14, 24);
  if (!isH264) needsTranscode = true;
  checks.push({
    id: 'video-codec',
    label: 'Codec Video',
    value: params.videoCodecFull ?? 'Tidak terdeteksi',
    status: codecStatus,
    detail: isH264
      ? 'H.264/AVC didukung penuh tanpa konversi paksa codec.'
      : isHevc
        ? 'HEVC/H.265 berisiko dikonversi ulang lebih berat di WhatsApp / web player.'
        : 'Codec non-H.264 wajib di-transcode ke H.264 High Profile.',
  });

  // 4. Color Space (SDR vs HDR)
  const colorStatus: CheckStatus = params.isHdr ? 'fail' : 'pass';
  penalize(colorStatus, 0, 18);
  if (params.isHdr) needsTranscode = true;
  checks.push({
    id: 'color',
    label: 'Ruang Warna (SDR/HDR)',
    value: params.colorSpaceLabel,
    status: colorStatus,
    detail: params.isHdr
      ? 'Video HDR (BT.2020/HLG/PQ) sering terlihat pucat atau abu-abu setelah diunggah ke WhatsApp/Reels/TikTok.'
      : 'Ruang warna SDR standar kompatibel di semua layar & platform.',
  });

  // 5. Frame Rate / VFR vs CFR
  if (params.isVfrSuspected === true) {
    penalize('warn', 10, 0);
    needsTranscode = true;
    checks.push({
      id: 'fps',
      label: 'Frame Rate & Sinkronisasi',
      value: params.fps ? `~${params.fps} fps (VFR)` : 'VFR Terdeteksi',
      status: 'warn',
      detail: 'Variable Frame Rate dapat memicu gerakan patah-patah atau audio meleset setelah diunggah.',
    });
  } else {
    const fpsStatus: CheckStatus =
      params.fps && params.fps > 60.5 ? 'warn' : 'pass';
    penalize(fpsStatus, 6, 0);
    checks.push({
      id: 'fps',
      label: 'Frame Rate & Sinkronisasi',
      value: params.fps ? `${params.fps} fps (CFR)` : 'Stabil',
      status: fpsStatus,
      detail:
        fpsStatus === 'pass'
          ? 'Timing frame terdeteksi konstan dan ramah encoder platform.'
          : 'FPS > 60 disarankan diturunkan ke 30/60 fps agar alokasi bitrate per frame lebih padat.',
    });
  }

  // 6. Platform-specific Resolution & Size checks
  if (platform === 'whatsapp') {
    const resStatus: CheckStatus =
      shortSide > 1080 || longSide > 1920 ? 'warn' : shortSide >= 720 ? 'pass' : 'warn';
    penalize(resStatus, 10, 0);
    if (shortSide > 1080 || longSide > 1920) needsTranscode = true;
    checks.push({
      id: 'resolution',
      label: 'Resolusi (WA Status)',
      value: `${params.width}×${params.height}`,
      status: resStatus,
      detail:
        shortSide > 1080 || longSide > 1920
          ? 'Resolusi > 1080p memaksa WhatsApp menurunkan resolusi secara agresif.'
          : shortSide >= 720
            ? 'Resolusi berada di rentang ideal HD 720p–1080p untuk Status WA.'
            : 'Resolusi sumber di bawah 720p (gunakan mode Pulihkan HD jika tampak buram).',
    });

    const sizeStatus: CheckStatus = mbSize <= 14.5 ? 'pass' : mbSize <= 24 ? 'warn' : 'fail';
    penalize(sizeStatus, 14, 24);
    if (mbSize > 14.5) needsTranscode = true;
    checks.push({
      id: 'size',
      label: 'Ukuran File (Batas WA)',
      value: `${mbSize.toFixed(1)} MB`,
      status: sizeStatus,
      detail:
        mbSize <= 14.5
          ? 'Di bawah ambang batas aman ~14.5 MB untuk upload Status WA.'
          : 'Melebihi ~14.5 MB — disarankan Transcode Target 12 MB agar kompresi tetap terkendali.',
    });

    if (params.durationSec > 30) {
      penalize('warn', 6, 0);
      checks.push({
        id: 'duration',
        label: 'Durasi Klip Status',
        value: `${Math.round(params.durationSec)} dtk`,
        status: 'warn',
        detail: 'Melebihi 30 detik per klip Status WhatsApp; video akan terpotong otomatis.',
      });
    }
  } else {
    // TikTok / Instagram Reels / YouTube Shorts profile
    const resStatus: CheckStatus =
      shortSide === 1080 && longSide === 1920
        ? 'pass'
        : shortSide >= 720 && shortSide <= 1080
          ? 'pass'
          : shortSide > 1080
            ? 'warn'
            : 'fail';
    penalize(resStatus, 8, 16);
    if (shortSide > 1080) needsTranscode = true;
    checks.push({
      id: 'resolution',
      label: 'Resolusi (Reels/TikTok)',
      value: `${params.width}×${params.height}`,
      status: resStatus,
      detail:
        shortSide === 1080 && longSide === 1920
          ? 'Ideal 1080×1920 Full HD vertikal tanpa downscale paksa.'
          : shortSide > 1080
            ? 'Sumber > 1080p; downscale bersih ke 1080p menghasilkan ketajaman optimal.'
            : 'Sumber di bawah 720p berisiko tampak lembut di layar HP modern.',
    });

    const brStatus: CheckStatus =
      bitrateMbps >= 3.5 && bitrateMbps <= 14
        ? 'pass'
        : bitrateMbps > 14
          ? 'warn'
          : 'warn';
    penalize(brStatus, 8, 0);
    checks.push({
      id: 'bitrate',
      label: 'Bitrate Video',
      value: bitrateMbps > 0 ? `${bitrateMbps.toFixed(1)} Mbps` : 'Tidak tersedia',
      status: brStatus,
      detail:
        bitrateMbps >= 3.5 && bitrateMbps <= 14
          ? 'Ideal untuk ingest TikTok / IG Reels / YouTube Shorts (6–12 Mbps).'
          : bitrateMbps > 14
            ? 'Bitrate sangat tinggi (>14 Mbps); kompres ke ~8 Mbps agar efisien & cepat diunggah.'
            : 'Bitrate cukup rendah; hindari encoding ulang berlapis jika tidak perlu.',
    });
  }

  // 7. Audio & extra metadata/timecode tracks
  if (params.audioCodecFull) {
    const srOk = !params.audioSampleRate || params.audioSampleRate >= 44100;
    const audioStatus: CheckStatus = isAac && srOk ? 'pass' : 'warn';
    penalize(audioStatus, 8, 0);
    if (!isAac) needsContainerRepair = true;
    checks.push({
      id: 'audio',
      label: 'Stream Audio',
      value: `${params.audioCodecFull}${params.audioSampleRate ? ` · ${Math.round(params.audioSampleRate / 1000)} kHz` : ''}`,
      status: audioStatus,
      detail: isAac
        ? 'Audio AAC kompatibel penuh di iOS, Android, WhatsApp, dan platform sosial.'
        : 'Audio non-AAC sebaiknya dikonversi ke AAC agar tidak senyap atau gagal diputar.',
    });
  }

  if (params.extraTrackCount > 0 || params.hasSubtitleOrDataTrack) {
    penalize('warn', 8, 0);
    needsContainerRepair = true;
    checks.push({
      id: 'extra-tracks',
      label: 'Track Tambahan (Metadata/Timecode)',
      value: `${Math.max(1, params.extraTrackCount)} track ekstra`,
      status: 'warn',
      detail: 'File memuat track non-media (mis. QuickTime timecode/mebx). Remux MP4 akan membersihkannya.',
    });
  }

  score = Math.max(0, Math.min(100, score));

  const label =
    score >= 90
      ? 'Siap Unggah Optimal'
      : score >= 70
        ? 'Perlu Perbaikan Ringan'
        : 'Wajib Perbaikan / Transcode';

  const summary =
    !needsContainerRepair && !needsTranscode
      ? 'Struktur kontainer MP4, FastStart, codec, dan warna sudah sesuai standar platform.'
      : needsTranscode
        ? 'Ditemukan parameter codec, warna HDR, resolusi, atau ukuran file yang sebaiknya ditranscode.'
        : 'Frame video sudah aman! Cukup jalankan Perbaiki Kontainer MP4 (Remux 0% Loss) tanpa re-encode.';

  return {
    platform,
    score,
    label,
    summary,
    checks,
    needsContainerRepair,
    needsTranscode,
  };
}

export async function inspectContainerAudit(
  file: File,
  basicMeta: {
    width: number;
    height: number;
    durationSec: number;
    fps: number | null;
    container: string;
    codecHint: string | null;
    estimatedBitrateBps: number | null;
  },
): Promise<ContainerAudit> {
  const boxScan = await scanMp4Boxes(file).catch(
    (): Mp4BoxScanResult => ({
      majorBrand: null,
      compatibleBrands: [],
      topLevelBoxes: [],
      moovOffset: null,
      mdatOffset: null,
      isFastStart: null,
      encoderTag: null,
      hasDataOrTimecodeTrack: false,
    }),
  );

  let videoCodecFull: string | null = basicMeta.codecHint;
  let audioCodecFull: string | null = null;
  let audioSampleRate: number | null = null;
  let audioChannels: number | null = null;
  let isHdr = false;
  let colorSpaceLabel = 'SDR (BT.709 / Standar)';
  let rotation = 0;
  let isVfrSuspected: boolean | null = null;
  let videoTrackCount = 0;
  let audioTrackCount = 0;
  let extraTrackCount = 0;
  let fpsFromTrack: number | null = basicMeta.fps;

  if (typeof Blob !== 'undefined') {
    const {ALL_FORMATS, BlobSource, Input} = await import('mediabunny');
    const input = new Input({
      formats: ALL_FORMATS,
      source: new BlobSource(file),
    });

    try {
      const [allTracks, videoTracks, audioTracks] = await Promise.all([
        input.getTracks().catch(() => []),
        input.getVideoTracks().catch(() => []),
        input.getAudioTracks().catch(() => []),
      ]);

      videoTrackCount = videoTracks.length;
      audioTrackCount = audioTracks.length;
      extraTrackCount = Math.max(0, allTracks.length - videoTrackCount - audioTrackCount);

      const primaryVideo = videoTracks[0];
      if (primaryVideo) {
        const [codecStr, shortCodec, colorSpace, rot, frMetrics] = await Promise.all([
          primaryVideo.getCodecParameterString().catch(() => null),
          primaryVideo.getCodec().catch(() => null),
          primaryVideo.getColorSpace().catch(() => null),
          primaryVideo.getRotation().catch(() => 0),
          primaryVideo.computeFrameRateMetrics({targetPacketCount: 120}).catch(() => null),
        ]);

        if (codecStr) {
          videoCodecFull = codecStr;
        } else if (shortCodec) {
          videoCodecFull =
            shortCodec === 'avc'
              ? 'H.264 (AVC)'
              : shortCodec === 'hevc'
                ? 'H.265 (HEVC)'
                : shortCodec.toUpperCase();
        }

        rotation = rot ?? 0;

        if (colorSpace) {
          const primaries = colorSpace.primaries ? String(colorSpace.primaries).toLowerCase() : null;
          const transfer = colorSpace.transfer ? String(colorSpace.transfer).toLowerCase() : null;
          if (transfer === 'pq' || transfer === 'hlg' || transfer === 'smpte2084' || transfer === 'arib-std-b67') {
            isHdr = true;
            const hdrTag = transfer === 'smpte2084' ? 'PQ' : transfer === 'arib-std-b67' ? 'HLG' : transfer.toUpperCase();
            colorSpaceLabel = `HDR (${hdrTag}${primaries ? ` · ${primaries.toUpperCase()}` : ''})`;
          } else if (primaries === 'bt2020') {
            isHdr = true;
            colorSpaceLabel = 'HDR (BT.2020)';
          } else if (primaries === 'bt709') {
            colorSpaceLabel = 'SDR (BT.709)';
          } else if (primaries === 'smpte170m' || primaries === 'bt470bg') {
            colorSpaceLabel = 'SDR (BT.601)';
          }
        }

        if (frMetrics) {
          if (frMetrics.frameRateIsConstant) {
            isVfrSuspected = false;
          } else if (frMetrics.underlyingFrameRate === null || !frMetrics.frameRateIsConstant) {
            isVfrSuspected = true;
          }
          if (!fpsFromTrack && frMetrics.bestGuessFrameRate > 0) {
            fpsFromTrack = Math.round(frMetrics.bestGuessFrameRate * 100) / 100;
          }
        }
      }

      const primaryAudio = audioTracks[0];
      if (primaryAudio) {
        const [aCodecStr, aShortCodec, sr, ch] = await Promise.all([
          primaryAudio.getCodecParameterString().catch(() => null),
          primaryAudio.getCodec().catch(() => null),
          Promise.resolve(primaryAudio.getSampleRate()),
          Promise.resolve(primaryAudio.getNumberOfChannels()),
        ]);

        if (aCodecStr) {
          audioCodecFull = aCodecStr;
        } else if (aShortCodec) {
          audioCodecFull = aShortCodec.toUpperCase();
        }
        audioSampleRate = Number.isFinite(sr) && sr > 0 ? sr : null;
        audioChannels = Number.isFinite(ch) && ch > 0 ? ch : null;
      }
    } catch {
      // Gracefully keep binary box-scan results if container isn't demuxable by Mediabunny
    } finally {
      input.dispose();
    }
  }

  const sharedParams = {
    container: basicMeta.container,
    sizeBytes: file.size,
    durationSec: basicMeta.durationSec,
    width: basicMeta.width,
    height: basicMeta.height,
    fps: fpsFromTrack,
    majorBrand: boxScan.majorBrand,
    isFastStart: boxScan.isFastStart,
    videoCodecFull,
    audioCodecFull,
    audioSampleRate,
    isHdr,
    colorSpaceLabel,
    isVfrSuspected,
    extraTrackCount,
    hasSubtitleOrDataTrack: boxScan.hasDataOrTimecodeTrack,
    estimatedBitrateBps: basicMeta.estimatedBitrateBps,
  };

  return {
    majorBrand: boxScan.majorBrand,
    compatibleBrands: boxScan.compatibleBrands,
    topLevelBoxes: boxScan.topLevelBoxes,
    moovOffset: boxScan.moovOffset,
    mdatOffset: boxScan.mdatOffset,
    isFastStart: boxScan.isFastStart,
    encoderTag: boxScan.encoderTag,
    videoCodecFull,
    audioCodecFull,
    audioSampleRate,
    audioChannels,
    colorSpaceLabel,
    isHdr,
    rotation,
    isVfrSuspected,
    videoTrackCount,
    audioTrackCount,
    extraTrackCount,
    hasSubtitleOrDataTrack: boxScan.hasDataOrTimecodeTrack,
    reports: {
      whatsapp: buildPlatformReport('whatsapp', sharedParams),
      'reels-tiktok': buildPlatformReport('reels-tiktok', sharedParams),
    },
  };
}
