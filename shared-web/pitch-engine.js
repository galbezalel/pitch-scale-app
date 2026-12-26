// Shared Web Audio Pitch Scaler Engine (iOS WKWebView + iOS Safari Web Extension)
//
// Why this architecture is required on iOS WebKit:
// On iOS, YouTube & YouTube Music stream audio via ManagedMediaSource (fragmented MP4 / AAC).
// iOS WebKit renders ManagedMediaSource in an out-of-process GPU decoder that completely bypasses
// AudioContext.createMediaElementSource(). To shift pitch reliably in real time on iOS:
// 1. We nudge ManagedMediaSource.isTypeSupported to prefer AAC (audio/mp4) over WebM/Opus.
// 2. We non-invasively tap SourceBuffer.prototype.appendBuffer() to capture incoming fMP4 audio
//    init (moov) + media (moof/mdat) segments while letting YouTube's player run normally.
// 3. We remux each fMP4 AAC fragment into a standalone ISO-BMFF M4A buffer (with 1-frame AAC priming
//    for click-free boundaries) and decode it via WebKit's hardware audioCtx.decodeAudioData().
// 4. When Pitch Scaler is enabled, we silence the raw <video>/<audio> output and render the decoded
//    timeline synced to el.currentTime through our dual-tap Hann WSOLA pitch shifter (-12..+12 st).
// 5. For non-MSE standard HTML5 <audio>/<video> sites, we fall back to createMediaElementSource().
(function () {
  if (window.__PitchScalerEngine) return;

  let audioCtx = null;
  let processorNode = null;
  let unlocked = false;

  // Retain Web Audio source nodes so JavaScriptCore GC never collects them
  const hookedElements = new Map();
  const silencedElements = new Map();

  const state = {
    enabled: false,
    semitones: 0,
    amplitude: 0,
    attachedCount: 0
  };

  // MSE fMP4 audio capture state
  let mseAudioDetected = false;
  let latestAudioInit = null; // { timescale, stsdBox, defaultDuration, defaultSize }
  const rawSegments = [];     // { id, startSec, durationSec, init, sampleSizes, sampleDurations, aacBytes, firstFrameBytes, firstFrameDur, lastFrameBytes, lastFrameDur, decoded, decoding }
  const decodedSegments = []; // { id, startSec, endSec, trimStartSec, buffer }
  let nextSegmentId = 1;
  let playheadSec = 0;
  let mseReadStarted = false;

  function postToHost(payload) {
    try {
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.pitchScalerBridge) {
        window.webkit.messageHandlers.pitchScalerBridge.postMessage(payload);
      }
    } catch (_) { }
    try {
      window.postMessage({ source: 'pitch-scaler-engine', ...payload }, '*');
    } catch (_) { }
  }

  // =========================================================================
  // 1. Prefer AAC (audio/mp4) in ManagedMediaSource / MediaSource on iOS
  // =========================================================================
  function patchIsTypeSupported(MSClass) {
    if (!MSClass || typeof MSClass.isTypeSupported !== 'function' || MSClass.__psPatched) return;
    const orig = MSClass.isTypeSupported.bind(MSClass);
    MSClass.isTypeSupported = function (mime) {
      if (typeof mime === 'string' && /audio\/webm|codecs="opus"/i.test(mime)) {
        return false;
      }
      return orig(mime);
    };
    MSClass.__psPatched = true;
  }

  patchIsTypeSupported(window.ManagedMediaSource);
  patchIsTypeSupported(window.MediaSource);

  // =========================================================================
  // 2. ISO-BMFF (fMP4) Parser & Standalone M4A Remuxer
  // =========================================================================
  function readAscii(u8, off, len) {
    let s = '';
    for (let i = 0; i < len; i++) s += String.fromCharCode(u8[off + i]);
    return s;
  }

  function readU32(dv, off) {
    return dv.getUint32(off, false);
  }

  function readI32(dv, off) {
    return dv.getInt32(off, false);
  }

  function readU64(dv, off) {
    const hi = dv.getUint32(off, false);
    const lo = dv.getUint32(off + 4, false);
    return hi * 4294967296 + lo;
  }

  function iterBoxes(u8, start, end, cb) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let pos = start;
    while (pos + 8 <= end) {
      let size = readU32(dv, pos);
      const type = readAscii(u8, pos + 4, 4);
      let headerLen = 8;
      if (size === 1) {
        if (pos + 16 > end) break;
        size = readU64(dv, pos + 8);
        headerLen = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < headerLen || pos + size > end) break;
      cb(type, pos, pos + headerLen, pos + size);
      pos += size;
    }
  }

  function parseInitMoov(u8, moovPayload, moovEnd) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let audioInfo = null;
    let defaultDuration = 1024;
    let defaultSize = 0;

    iterBoxes(u8, moovPayload, moovEnd, (type, _boxStart, payload, boxEnd) => {
      if (type === 'mvex') {
        iterBoxes(u8, payload, boxEnd, (mType, _ms, mPay, mEnd) => {
          if (mType === 'trex' && mPay + 20 <= mEnd) {
            defaultDuration = readU32(dv, mPay + 12) || 1024;
            defaultSize = readU32(dv, mPay + 16) || 0;
          }
        });
      } else if (type === 'trak') {
        let timescale = 44100;
        let isAudio = false;
        let stsdBox = null;

        iterBoxes(u8, payload, boxEnd, (tType, _ts, tPay, tEnd) => {
          if (tType === 'mdia') {
            iterBoxes(u8, tPay, tEnd, (dType, _ds, dPay, dEnd) => {
              if (dType === 'mdhd' && dPay + 16 <= dEnd) {
                const ver = u8[dPay];
                timescale = ver === 1 ? readU32(dv, dPay + 20) : readU32(dv, dPay + 12);
              } else if (dType === 'hdlr' && dPay + 12 <= dEnd) {
                const handler = readAscii(u8, dPay + 8, 4);
                if (handler === 'soun') isAudio = true;
              } else if (dType === 'minf') {
                iterBoxes(u8, dPay, dEnd, (nType, _ns, nPay, nEnd) => {
                  if (nType === 'stbl') {
                    iterBoxes(u8, nPay, nEnd, (sType, sStart, _sPay, sEnd) => {
                      if (sType === 'stsd') {
                        stsdBox = u8.slice(sStart, sEnd);
                      }
                    });
                  }
                });
              }
            });
          }
        });

        if (isAudio && stsdBox) {
          audioInfo = { timescale: timescale || 44100, stsdBox, defaultDuration, defaultSize };
        }
      }
    });

    if (audioInfo) {
      audioInfo.defaultDuration = defaultDuration;
      audioInfo.defaultSize = defaultSize;
    }
    return audioInfo;
  }

  function parseMoof(u8, moofStart, moofPayload, moofEnd, initInfo) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let baseDecodeTime = 0;
    let defDur = initInfo.defaultDuration || 1024;
    let defSize = initInfo.defaultSize || 0;
    let hasDataOffset = false;
    let dataOffset = 0;
    const sampleSizes = [];
    const sampleDurations = [];

    iterBoxes(u8, moofPayload, moofEnd, (type, _bs, pay, end) => {
      if (type === 'traf') {
        iterBoxes(u8, pay, end, (fType, _fs, fPay, fEnd) => {
          if (fType === 'tfhd' && fPay + 8 <= fEnd) {
            const flags = readU32(dv, fPay) & 0x00ffffff;
            let p = fPay + 8;
            if (flags & 0x000001) p += 8; // base-data-offset
            if (flags & 0x000002) p += 4; // sample-description-index
            if (flags & 0x000008) { defDur = readU32(dv, p); p += 4; }
            if (flags & 0x000010) { defSize = readU32(dv, p); p += 4; }
          } else if (fType === 'tfdt' && fPay + 8 <= fEnd) {
            const ver = u8[fPay];
            baseDecodeTime = ver === 1 ? readU64(dv, fPay + 4) : readU32(dv, fPay + 4);
          } else if (fType === 'trun' && fPay + 8 <= fEnd) {
            const flags = readU32(dv, fPay) & 0x00ffffff;
            const count = readU32(dv, fPay + 4);
            let p = fPay + 8;
            if (flags & 0x000001) {
              dataOffset = readI32(dv, p);
              hasDataOffset = true;
              p += 4;
            }
            if (flags & 0x000004) p += 4; // first-sample-flags
            for (let i = 0; i < count && p <= fEnd; i++) {
              let dur = defDur;
              let sz = defSize;
              if (flags & 0x000100) { dur = readU32(dv, p); p += 4; }
              if (flags & 0x000200) { sz = readU32(dv, p); p += 4; }
              if (flags & 0x000400) p += 4;
              if (flags & 0x000800) p += 4;
              sampleSizes.push(sz);
              sampleDurations.push(dur);
            }
          }
        });
      }
    });

    return {
      moofStart,
      baseDecodeTime,
      hasDataOffset,
      dataOffset,
      sampleSizes,
      sampleDurations
    };
  }

  function makeBox(type, payloads) {
    let total = 8;
    for (let i = 0; i < payloads.length; i++) total += payloads[i].byteLength;
    const out = new Uint8Array(total);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, total, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    let off = 8;
    for (let i = 0; i < payloads.length; i++) {
      out.set(payloads[i], off);
      off += payloads[i].byteLength;
    }
    return out;
  }

  function buildStandaloneM4A(initInfo, sampleSizes, sampleDurations, aacBytes) {
    const timescale = initInfo.timescale;
    const sampleCount = sampleSizes.length;
    let totalDur = 0;
    for (let i = 0; i < sampleDurations.length; i++) totalDur += sampleDurations[i];

    // ftyp
    const ftypPay = new Uint8Array(20);
    const ftypDv = new DataView(ftypPay.buffer);
    ['M4A ', '\0\0\0\0', 'M4A ', 'mp42', 'isom'].forEach((s, idx) => {
      for (let c = 0; c < 4; c++) ftypPay[idx * 4 + c] = s.charCodeAt(c);
    });
    ftypDv.setUint32(4, 0, false);
    const ftypBox = makeBox('ftyp', [ftypPay]);

    // mvhd (100 bytes payload)
    const mvhdPay = new Uint8Array(100);
    const mvhdDv = new DataView(mvhdPay.buffer);
    mvhdDv.setUint32(12, timescale, false);
    mvhdDv.setUint32(16, totalDur, false);
    mvhdDv.setUint32(20, 0x00010000, false);
    mvhdDv.setUint16(24, 0x0100, false);
    mvhdDv.setUint32(36, 0x00010000, false);
    mvhdDv.setUint32(52, 0x00010000, false);
    mvhdDv.setUint32(68, 0x40000000, false);
    mvhdDv.setUint32(96, 2, false);
    const mvhdBox = makeBox('mvhd', [mvhdPay]);

    // tkhd (84 bytes payload)
    const tkhdPay = new Uint8Array(84);
    const tkhdDv = new DataView(tkhdPay.buffer);
    tkhdDv.setUint32(0, 0x00000007, false);
    tkhdDv.setUint32(12, 1, false);
    tkhdDv.setUint32(20, totalDur, false);
    tkhdDv.setUint16(36, 0x0100, false);
    tkhdDv.setUint32(40, 0x00010000, false);
    tkhdDv.setUint32(56, 0x00010000, false);
    tkhdDv.setUint32(72, 0x40000000, false);
    const tkhdBox = makeBox('tkhd', [tkhdPay]);

    // mdhd (24 bytes payload)
    const mdhdPay = new Uint8Array(24);
    const mdhdDv = new DataView(mdhdPay.buffer);
    mdhdDv.setUint32(12, timescale, false);
    mdhdDv.setUint32(16, totalDur, false);
    mdhdDv.setUint16(20, 0x55c4, false);
    const mdhdBox = makeBox('mdhd', [mdhdPay]);

    // hdlr
    const hdlrPay = new Uint8Array(37);
    ['soun'].forEach((s) => {
      for (let c = 0; c < 4; c++) hdlrPay[8 + c] = s.charCodeAt(c);
    });
    const name = 'SoundHandler';
    for (let c = 0; c < name.length; c++) hdlrPay[24 + c] = name.charCodeAt(c);
    const hdlrBox = makeBox('hdlr', [hdlrPay]);

    // smhd + dinf
    const smhdBox = makeBox('smhd', [new Uint8Array(8)]);
    const urlPay = new Uint8Array([0, 0, 0, 1]);
    const urlBox = makeBox('url ', [urlPay]);
    const drefHdr = new Uint8Array(8);
    new DataView(drefHdr.buffer).setUint32(4, 1, false);
    const drefBox = makeBox('dref', [drefHdr, urlBox]);
    const dinfBox = makeBox('dinf', [drefBox]);

    // stts (run-length encoded sample durations)
    const runs = [];
    for (let i = 0; i < sampleDurations.length; i++) {
      const d = sampleDurations[i];
      if (runs.length > 0 && runs[runs.length - 1][1] === d) {
        runs[runs.length - 1][0]++;
      } else {
        runs.push([1, d]);
      }
    }
    const sttsPay = new Uint8Array(8 + runs.length * 8);
    const sttsDv = new DataView(sttsPay.buffer);
    sttsDv.setUint32(4, runs.length, false);
    for (let i = 0; i < runs.length; i++) {
      sttsDv.setUint32(8 + i * 8, runs[i][0], false);
      sttsDv.setUint32(12 + i * 8, runs[i][1], false);
    }
    const sttsBox = makeBox('stts', [sttsPay]);

    // stsc (1 chunk containing all samples)
    const stscPay = new Uint8Array(20);
    const stscDv = new DataView(stscPay.buffer);
    stscDv.setUint32(4, 1, false);
    stscDv.setUint32(8, 1, false);
    stscDv.setUint32(12, sampleCount, false);
    stscDv.setUint32(16, 1, false);
    const stscBox = makeBox('stsc', [stscPay]);

    // stsz
    const stszPay = new Uint8Array(12 + sampleCount * 4);
    const stszDv = new DataView(stszPay.buffer);
    stszDv.setUint32(8, sampleCount, false);
    for (let i = 0; i < sampleCount; i++) {
      stszDv.setUint32(12 + i * 4, sampleSizes[i], false);
    }
    const stszBox = makeBox('stsz', [stszPay]);

    // stco (placeholder offset filled once moov size is known)
    const stcoPay = new Uint8Array(12);
    const stcoDv = new DataView(stcoPay.buffer);
    stcoDv.setUint32(4, 1, false);
    const stcoBox = makeBox('stco', [stcoPay]);

    const stblBox = makeBox('stbl', [initInfo.stsdBox, sttsBox, stscBox, stszBox, stcoBox]);
    const minfBox = makeBox('minf', [smhdBox, dinfBox, stblBox]);
    const mdiaBox = makeBox('mdia', [mdhdBox, hdlrBox, minfBox]);
    const trakBox = makeBox('trak', [tkhdBox, mdiaBox]);
    const moovBox = makeBox('moov', [mvhdBox, trakBox]);

    // Exact byte offset of mdat payload = ftyp + moov + 8-byte mdat header
    const mdatPayloadOffset = ftypBox.byteLength + moovBox.byteLength + 8;
    // Patch stco chunk_offset (located in the last 4 bytes of stcoBox inside moovBox)
    // Rebuild stco->moov cleanly with exact offset (microseconds, zero guesswork)
    stcoDv.setUint32(8, mdatPayloadOffset, false);
    const patchedStcoBox = makeBox('stco', [stcoPay]);
    const patchedStbl = makeBox('stbl', [initInfo.stsdBox, sttsBox, stscBox, stszBox, patchedStcoBox]);
    const patchedMinf = makeBox('minf', [smhdBox, dinfBox, patchedStbl]);
    const patchedMdia = makeBox('mdia', [mdhdBox, hdlrBox, patchedMinf]);
    const patchedTrak = makeBox('trak', [tkhdBox, patchedMdia]);
    const patchedMoov = makeBox('moov', [mvhdBox, patchedTrak]);

    const mdatBox = makeBox('mdat', [aacBytes]);

    const file = new Uint8Array(ftypBox.byteLength + patchedMoov.byteLength + mdatBox.byteLength);
    file.set(ftypBox, 0);
    file.set(patchedMoov, ftypBox.byteLength);
    file.set(mdatBox, ftypBox.byteLength + patchedMoov.byteLength);
    return file.buffer;
  }

  // =========================================================================
  // 3. Intercept SourceBuffer.appendBuffer & Decode Segments
  // =========================================================================
  function toUint8Array(data) {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    return null;
  }

  function evictOldSegments(refTimeSec) {
    while (rawSegments.length > 48) {
      rawSegments.shift();
    }
    for (let i = decodedSegments.length - 1; i >= 0; i--) {
      if (decodedSegments[i].endSec < refTimeSec - 20 || decodedSegments[i].startSec > refTimeSec + 180) {
        if (decodedSegments.length > 24) {
          decodedSegments.splice(i, 1);
        }
      }
    }
  }

  const useNativeDsp = Boolean(window.__PITCH_SCALER_HAS_NATIVE_DSP);

  function buildPaddedSegmentInputs(seg) {
    let prevSeg = null;
    for (let i = rawSegments.length - 1; i >= 0; i--) {
      const cand = rawSegments[i];
      if (cand.id !== seg.id && Math.abs((cand.startSec + cand.durationSec) - seg.startSec) < 0.06 && cand.tailBytes) {
        prevSeg = cand;
        break;
      }
    }

    const prefixSizes = [];
    const prefixDurs = [];
    const prefixChunks = [];
    let hasContiguousPrev = false;

    if (prevSeg && prevSeg.tailSizes && prevSeg.tailSizes.length > 0) {
      hasContiguousPrev = true;
      // Prepend >= 3 AAC frames (3072 samples > CoreAudio's 2112-sample priming strip)
      const firstTailBytes = prevSeg.tailBytes.subarray(0, prevSeg.tailSizes[0]);
      while (prefixSizes.length + prevSeg.tailSizes.length < 3) {
        prefixSizes.push(prevSeg.tailSizes[0]);
        prefixDurs.push(prevSeg.tailDurs[0]);
        prefixChunks.push(firstTailBytes);
      }
      for (let k = 0; k < prevSeg.tailSizes.length; k++) {
        prefixSizes.push(prevSeg.tailSizes[k]);
        prefixDurs.push(prevSeg.tailDurs[k]);
      }
      prefixChunks.push(prevSeg.tailBytes);
    } else if (seg.headBytes && seg.headSize > 0) {
      // First segment (t=0) or post-seek segment without buffered predecessor:
      // Prepend 3 copies of frame 0 (3072 samples) so CoreAudio's 2112-sample priming strip
      // lands inside the lead-in prefix and never truncates seg[0] by 48ms at the 10s seam.
      for (let k = 0; k < 3; k++) {
        prefixSizes.push(seg.headSize);
        prefixDurs.push(seg.headDur);
        prefixChunks.push(seg.headBytes);
      }
    }

    let prependedTicks = 0;
    for (let k = 0; k < prefixDurs.length; k++) prependedTicks += prefixDurs[k];

    let prefixByteLen = 0;
    for (let k = 0; k < prefixChunks.length; k++) prefixByteLen += prefixChunks[k].byteLength;

    const sizes = prefixSizes.length > 0 ? prefixSizes.concat(seg.sampleSizes) : seg.sampleSizes;
    const durs = prefixDurs.length > 0 ? prefixDurs.concat(seg.sampleDurations) : seg.sampleDurations;
    let aac = seg.aacBytes;
    if (prefixByteLen > 0) {
      aac = new Uint8Array(prefixByteLen + seg.aacBytes.byteLength);
      let off = 0;
      for (let k = 0; k < prefixChunks.length; k++) {
        aac.set(prefixChunks[k], off);
        off += prefixChunks[k].byteLength;
      }
      aac.set(seg.aacBytes, off);
    }

    let overlapSec = 0;
    if (hasContiguousPrev && prependedTicks > 2112) {
      // After CoreAudio strips 2112 priming samples from 3072 prepended samples,
      // 960 warmed-up samples (~21.7ms @ 44.1kHz, 20ms @ 48kHz) remain for crossfading.
      overlapSec = Math.min(0.02, (prependedTicks - 2112) / seg.init.timescale);
    }

    let totalM4aTicks = 0;
    for (let k = 0; k < durs.length; k++) totalM4aTicks += durs[k];
    const expectedTotalSec = totalM4aTicks / seg.init.timescale;
    const prependedSec = prependedTicks / seg.init.timescale;

    return {
      sizes,
      durs,
      aac,
      expectedTotalSec,
      prependedSec,
      overlapSec
    };
  }

  function sendM4aToNative(seg) {
    if (!useNativeDsp || !seg.aacBytes) return;
    try {
      const padded = buildPaddedSegmentInputs(seg);
      const m4aBuffer = buildStandaloneM4A(seg.init, padded.sizes, padded.durs, padded.aac);
      const blob = new Blob([m4aBuffer], { type: 'audio/mp4' });
      const reader = new FileReader();
      reader.onloadend = function () {
        const res = String(reader.result || '');
        const commaIdx = res.indexOf(',');
        if (commaIdx > 0) {
          postToHost({
            type: 'm4aSegment',
            startSec: seg.startSec,
            durationSec: seg.durationSec,
            expectedTotalSec: padded.expectedTotalSec,
            prependedSec: padded.prependedSec,
            overlapSec: padded.overlapSec,
            m4aBase64: res.slice(commaIdx + 1)
          });
        }
      };
      reader.readAsDataURL(blob);
      seg.decoded = true;
      seg.aacBytes = null;
    } catch (_) { }
  }

  let activeDecodeCount = 0;
  let cachedSegIdx = 0;

  function scheduleDecodeNext() {
    if (useNativeDsp) {
      for (let i = 0; i < rawSegments.length; i++) {
        if (!rawSegments[i].decoded) {
          sendM4aToNative(rawSegments[i]);
        }
      }
      return;
    }
    if (!audioCtx || activeDecodeCount > 0) return;
    for (let i = 0; i < rawSegments.length; i++) {
      if (!rawSegments[i].decoded && !rawSegments[i].decoding) {
        decodeSegment(rawSegments[i]);
        return;
      }
    }
  }

  function decodeSegment(seg) {
    if (!audioCtx || seg.decoded || seg.decoding || !seg.aacBytes) return;
    seg.decoding = true;
    activeDecodeCount++;

    try {
      const padded = buildPaddedSegmentInputs(seg);
      const m4aBuffer = buildStandaloneM4A(seg.init, padded.sizes, padded.durs, padded.aac);
      audioCtx.decodeAudioData(
        m4aBuffer,
        (audioBuffer) => {
          seg.decoded = true;
          seg.decoding = false;
          seg.aacBytes = null;
          activeDecodeCount = Math.max(0, activeDecodeCount - 1);

          // CoreAudio strips 2112 leading priming samples from standalone AAC M4As.
          // Since we prepended 3 AAC frames (3072 samples > 2112), 100% of seg.durationSec
          // remains intact at the tail of audioBuffer starting at audioBuffer.duration - seg.durationSec.
          const bufferAtStartSec = Math.max(0, audioBuffer.duration - seg.durationSec);
          const usableDur = Math.max(0, audioBuffer.duration - bufferAtStartSec);
          const startSec = seg.startSec;
          const endSec = startSec + Math.min(seg.durationSec + 0.005, usableDur);
          const validOverlapSec = padded.overlapSec > 0 ? Math.min(padded.overlapSec, bufferAtStartSec) : 0;

          for (let i = decodedSegments.length - 1; i >= 0; i--) {
            const ex = decodedSegments[i];
            if (ex.startSec < endSec - 0.02 && ex.endSec > startSec + 0.02) {
              decodedSegments.splice(i, 1);
            }
          }

          decodedSegments.push({
            id: seg.id,
            startSec,
            endSec,
            bufferAtStartSec,
            overlapSec: validOverlapSec,
            buffer: audioBuffer
          });
          decodedSegments.sort((a, b) => a.startSec - b.startSec);

          if (state.enabled) {
            const activeEl = getPrimaryMediaElement();
            if (activeEl && audioCtx && audioCtx.state === 'running') silenceNativeElement(activeEl);
          }

          // Yield 8ms before decoding next queued segment so main thread stays smooth
          setTimeout(scheduleDecodeNext, 8);
        },
        (_err) => {
          seg.decoding = false;
          activeDecodeCount = Math.max(0, activeDecodeCount - 1);
          setTimeout(scheduleDecodeNext, 16);
        }
      );
    } catch (_) {
      seg.decoding = false;
      activeDecodeCount = Math.max(0, activeDecodeCount - 1);
      setTimeout(scheduleDecodeNext, 16);
    }
  }

  function decodePendingSegments() {
    scheduleDecodeNext();
  }

  function processCompleteMp4Box(sbState, type, boxBytes, headerLen) {
    const sbOffset = Number(sbState.sb && sbState.sb.timestampOffset) || 0;

    if (type === 'moov') {
      const info = parseInitMoov(boxBytes, headerLen, boxBytes.byteLength);
      if (info) {
        latestAudioInit = info;
        sbState.init = info;
        mseAudioDetected = true;
      }
      sbState.pendingMoof = null;
      return;
    }

    const initInfo = sbState.init || latestAudioInit;
    if (type === 'moof' && initInfo) {
      sbState.pendingMoof = parseMoof(boxBytes, 0, headerLen, boxBytes.byteLength, initInfo);
      sbState.bytesSinceMoof = boxBytes.byteLength;
      return;
    }

    if (type === 'mdat' && sbState.pendingMoof && initInfo && sbState.pendingMoof.sampleSizes.length > 0) {
      const pm = sbState.pendingMoof;
      const aacStart = pm.hasDataOffset
        ? (pm.dataOffset - sbState.bytesSinceMoof)
        : headerLen;

      let totalBytes = 0;
      let totalTicks = 0;
      for (let i = 0; i < pm.sampleSizes.length; i++) {
        totalBytes += pm.sampleSizes[i];
        totalTicks += pm.sampleDurations[i];
      }

      if (aacStart >= 0 && aacStart + totalBytes <= boxBytes.byteLength && totalBytes > 0) {
        const aacBytes = boxBytes.slice(aacStart, aacStart + totalBytes);
        const nSamples = pm.sampleSizes.length;
        const tailCount = Math.min(3, nSamples);
        const tailSizes = [];
        const tailDurs = [];
        let tailBytesLen = 0;
        for (let t = nSamples - tailCount; t < nSamples; t++) {
          tailSizes.push(pm.sampleSizes[t]);
          tailDurs.push(pm.sampleDurations[t]);
          tailBytesLen += pm.sampleSizes[t];
        }
        const tailBytes = aacBytes.slice(totalBytes - tailBytesLen, totalBytes);
        const headSize = pm.sampleSizes[0];
        const headDur = pm.sampleDurations[0];
        const headBytes = aacBytes.slice(0, headSize);

        const startSec = Math.max(0, pm.baseDecodeTime / initInfo.timescale + sbOffset);
        const durationSec = totalTicks / initInfo.timescale;

        for (let i = rawSegments.length - 1; i >= 0; i--) {
          const ex = rawSegments[i];
          if (ex.startSec < startSec + durationSec - 0.02 && (ex.startSec + ex.durationSec) > startSec + 0.02) {
            rawSegments.splice(i, 1);
          }
        }

        const seg = {
          id: nextSegmentId++,
          startSec,
          durationSec,
          init: initInfo,
          sampleSizes: pm.sampleSizes,
          sampleDurations: pm.sampleDurations,
          aacBytes,
          headBytes,
          headSize,
          headDur,
          tailBytes,
          tailSizes,
          tailDurs,
          decoded: false,
          decoding: false
        };
        rawSegments.push(seg);
        mseAudioDetected = true;

        const activeEl = getPrimaryMediaElement();
        evictOldSegments(activeEl ? activeEl.currentTime : startSec);

        if (useNativeDsp || audioCtx) {
          scheduleDecodeNext();
        }
      }
      sbState.pendingMoof = null;
      sbState.bytesSinceMoof = 0;
      return;
    }

    if (sbState.pendingMoof) {
      sbState.bytesSinceMoof += boxBytes.byteLength;
    }
  }

  function tapMp4StreamChunk(sbState, incoming) {
    if (!incoming || incoming.byteLength === 0) return;

    let buf;
    if (sbState.carry && sbState.carry.byteLength > 0) {
      buf = new Uint8Array(sbState.carry.byteLength + incoming.byteLength);
      buf.set(sbState.carry, 0);
      buf.set(incoming, sbState.carry.byteLength);
    } else {
      buf = incoming;
    }

    const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let offset = 0;
    const end = buf.byteLength;

    while (offset + 8 <= end) {
      let size = readU32(dv, offset);
      const type = readAscii(buf, offset + 4, 4);
      let headerLen = 8;
      if (size === 1) {
        if (offset + 16 > end) break;
        size = readU64(dv, offset + 8);
        headerLen = 16;
      } else if (size === 0) {
        break;
      }
      if (size < headerLen || size > 64 * 1024 * 1024) {
        // Malformed box alignment — drop carry so we can resync cleanly on next append
        offset = end;
        break;
      }
      if (offset + size > end) {
        // Partial box (split across ReadableStream appendBuffer chunks) — wait for next chunk
        break;
      }

      const boxBytes = buf.subarray(offset, offset + size);
      processCompleteMp4Box(sbState, type, boxBytes, headerLen);
      offset += size;
    }

    sbState.carry = offset < end ? buf.slice(offset) : null;
  }

  function installMseHooks(MSClass) {
    if (!MSClass || !MSClass.prototype || MSClass.prototype.__psHooked) return;
    const origAddSB = MSClass.prototype.addSourceBuffer;
    if (typeof origAddSB !== 'function') return;

    MSClass.prototype.addSourceBuffer = function (mime) {
      const sb = origAddSB.call(this, mime);
      if (sb && typeof mime === 'string' && (/audio\/mp4/i.test(mime) || /mp4a/i.test(mime)) && !sb.__psHooked) {
        sb.__psHooked = true;
        rawSegments.length = 0;
        decodedSegments.length = 0;
        mseReadStarted = false;
        if (useNativeDsp) {
          postToHost({ type: 'resetTimeline' });
        }

        const sbState = {
          sb,
          init: latestAudioInit,
          carry: null,
          pendingMoof: null,
          bytesSinceMoof: 0
        };

        const origAppend = sb.appendBuffer;
        sb.appendBuffer = function (data) {
          try {
            const view = toUint8Array(data);
            if (view) {
              // Copy bytes and parse asynchronously off YouTube's synchronous appendBuffer stack
              const copy = view.slice();
              setTimeout(() => {
                try { tapMp4StreamChunk(sbState, copy); } catch (_) { }
              }, 4);
            }
          } catch (_) { }
          return origAppend.call(this, data);
        };

        if (typeof sb.abort === 'function') {
          const origAbort = sb.abort;
          sb.abort = function () {
            sbState.carry = null;
            sbState.pendingMoof = null;
            sbState.bytesSinceMoof = 0;
            return origAbort.call(this);
          };
        }

        if (typeof sb.remove === 'function') {
          const origRemove = sb.remove;
          sb.remove = function (start, end) {
            try {
              for (let i = decodedSegments.length - 1; i >= 0; i--) {
                if (decodedSegments[i].startSec >= start && decodedSegments[i].endSec <= end) {
                  decodedSegments.splice(i, 1);
                }
              }
            } catch (_) { }
            return origRemove.call(this, start, end);
          };
        }
      }
      return sb;
    };
    MSClass.prototype.__psHooked = true;
  }

  installMseHooks(window.ManagedMediaSource);
  installMseHooks(window.MediaSource);

  // =========================================================================
  // 4. Native Element Silencing & Media Element Lookup
  // =========================================================================
  function getPrimaryMediaElement() {
    const els = document.querySelectorAll('video, audio');
    let fallback = null;
    for (let i = 0; i < els.length; i++) {
      const el = els[i];
      if (!el.paused && (el.currentSrc || el.src || el.readyState > 0)) return el;
      if (el.currentSrc || el.src || el.readyState > 0) fallback = el;
    }
    return fallback || els[0] || null;
  }

  function silenceNativeElement(el) {
    if (!el) return;
    if (!silencedElements.has(el)) {
      silencedElements.set(el, { volume: el.volume, muted: el.muted });
    }
    try {
      el.volume = 0;
    } catch (_) { }
    if (!el.muted) {
      el.muted = true;
    }
  }

  function restoreAllSilencedElements() {
    silencedElements.forEach((orig, el) => {
      try {
        el.volume = orig.volume;
        el.muted = orig.muted;
      } catch (_) { }
    });
    silencedElements.clear();
  }

  // =========================================================================
  // 5. Web Audio Unlock + WSOLA Real-Time Pitch Shifter
  // =========================================================================
  function unlockAudioContextSync() {
    try {
      if (!audioCtx) {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        audioCtx = new Ctx();
      }
      if (audioCtx.state === 'suspended') {
        audioCtx.resume().catch(() => { });
      }
      if (!unlocked && audioCtx) {
        const silentBuf = audioCtx.createBuffer(1, 1, audioCtx.sampleRate || 48000);
        const src = audioCtx.createBufferSource();
        src.buffer = silentBuf;
        src.connect(audioCtx.destination);
        src.start(0);
        unlocked = true;
      }
      if (rawSegments.length > 0) {
        decodePendingSegments();
      }
    } catch (_) { }
  }

  function sampleFromSegment(seg, timeSec, outLROffset, outArr) {
    const buf = seg.buffer;
    const localSec = (timeSec - seg.startSec) + seg.bufferAtStartSec;
    const pos = localSec * buf.sampleRate;
    const idx = Math.floor(pos);
    if (idx < 0 || idx >= buf.length) return false;
    const frac = pos - idx;
    const idx1 = idx + 1 < buf.length ? idx + 1 : idx;
    const ch0 = buf.getChannelData(0);
    const ch1 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : ch0;
    outArr[outLROffset] = ch0[idx] * (1.0 - frac) + ch0[idx1] * frac;
    outArr[outLROffset + 1] = ch1[idx] * (1.0 - frac) + ch1[idx1] * frac;
    return true;
  }

  const xfadeScratch = new Float32Array(4);

  function readMseSamplePair(timeSec, outPair) {
    const n = decodedSegments.length;
    if (n === 0) {
      outPair[0] = 0;
      outPair[1] = 0;
      return false;
    }

    // O(1) cached lookup for current segment
    let hitIdx = -1;
    if (cachedSegIdx >= 0 && cachedSegIdx < n) {
      const c = decodedSegments[cachedSegIdx];
      if (timeSec >= c.startSec && timeSec < c.endSec) {
        hitIdx = cachedSegIdx;
      } else if (cachedSegIdx + 1 < n) {
        const cNext = decodedSegments[cachedSegIdx + 1];
        if (timeSec >= cNext.startSec && timeSec < cNext.endSec) {
          cachedSegIdx++;
          hitIdx = cachedSegIdx;
        }
      }
    }

    if (hitIdx === -1) {
      for (let i = 0; i < n; i++) {
        const seg = decodedSegments[i];
        if (timeSec >= seg.startSec && timeSec < seg.endSec) {
          cachedSegIdx = i;
          hitIdx = i;
          break;
        }
      }
    }

    // Bridge any sub-millisecond MP4 timestamp gap using next segment's warmed-up overlap prefix
    if (hitIdx === -1) {
      for (let i = 0; i < n; i++) {
        const seg = decodedSegments[i];
        const ov = seg.overlapSec || 0;
        if (ov > 0 && timeSec >= seg.startSec - ov && timeSec < seg.endSec) {
          cachedSegIdx = i;
          hitIdx = i;
          break;
        }
      }
    }

    if (hitIdx === -1) {
      outPair[0] = 0;
      outPair[1] = 0;
      return false;
    }

    const seg = decodedSegments[hitIdx];
    if (!sampleFromSegment(seg, timeSec, 0, xfadeScratch)) {
      outPair[0] = 0;
      outPair[1] = 0;
      return false;
    }

    // Smooth 20ms crossfade into next contiguous segment near 10s boundary
    if (hitIdx + 1 < n) {
      const nextSeg = decodedSegments[hitIdx + 1];
      const ov = nextSeg.overlapSec || 0;
      if (ov > 0.002 && timeSec >= nextSeg.startSec - ov && timeSec < nextSeg.startSec) {
        if (sampleFromSegment(nextSeg, timeSec, 2, xfadeScratch)) {
          const alpha = (timeSec - (nextSeg.startSec - ov)) / ov;
          outPair[0] = xfadeScratch[0] * (1.0 - alpha) + xfadeScratch[2] * alpha;
          outPair[1] = xfadeScratch[1] * (1.0 - alpha) + xfadeScratch[3] * alpha;
          return true;
        }
      }
    }

    outPair[0] = xfadeScratch[0];
    outPair[1] = xfadeScratch[1];
    return true;
  }

  function ensureProcessorSync() {
    unlockAudioContextSync();
    if (!audioCtx) return false;
    if (processorNode) return true;

    // 4096-frame (~85ms) buffer absorbs YouTube's 10-second fetch/ABR main-thread ticks without underruns
    const node = audioCtx.createScriptProcessor(4096, 2, 2);
    const bufSize = 16384;
    const bufMask = bufSize - 1;
    const windowSize = 2400;
    const ringL = new Float32Array(bufSize);
    const ringR = new Float32Array(bufSize);
    const samplePair = new Float32Array(2);
    let writeIndex = 0;
    let phase = 0.0;

    function readLinear(buf, pos) {
      const fl = Math.floor(pos);
      const i0 = fl & bufMask;
      const i1 = (i0 + 1) & bufMask;
      const frac = pos - fl;
      return buf[i0] * (1.0 - frac) + buf[i1] * frac;
    }

    node.onaudioprocess = function (event) {
      const inBuf = event.inputBuffer;
      const outBuf = event.outputBuffer;
      const len = outBuf.length;
      const outL = outBuf.getChannelData(0);
      const outR = outBuf.numberOfChannels > 1 ? outBuf.getChannelData(1) : null;

      if (!state.enabled) {
        const inL = inBuf.numberOfChannels > 0 ? inBuf.getChannelData(0) : null;
        const inR = inBuf.numberOfChannels > 1 ? inBuf.getChannelData(1) : inL;
        for (let i = 0; i < len; i++) {
          outL[i] = mseAudioDetected ? 0 : (inL ? inL[i] : 0);
          if (outR) outR[i] = mseAudioDetected ? 0 : (inR ? inR[i] : 0);
        }
        return;
      }

      const useMse = mseAudioDetected && decodedSegments.length > 0;
      const activeEl = getPrimaryMediaElement();
      const sr = audioCtx.sampleRate || 48000;
      const invSr = 1.0 / sr;
      let stepRate = activeEl && activeEl.playbackRate ? activeEl.playbackRate : 1.0;

      if (useMse && activeEl) {
        silenceNativeElement(activeEl);
        if (activeEl.paused) {
          for (let i = 0; i < len; i++) {
            outL[i] = 0;
            if (outR) outR[i] = 0;
          }
          return;
        }
        const elTime = activeEl.currentTime;
        const drift = elTime - playheadSec;
        if (!mseReadStarted || Math.abs(drift) > 0.85) {
          // Only hard-snap on initial start or an explicit user scrub/seek
          playheadSec = elTime;
          mseReadStarted = true;
        } else if (Math.abs(drift) > 0.04) {
          // Gentle PLL clock steering (max ±0.35%, completely inaudible) — zero periodic skips!
          const nudge = Math.max(-0.0035, Math.min(0.0035, drift * 0.015));
          stepRate *= (1.0 + nudge);
        }
      }

      const inL = !useMse && inBuf.numberOfChannels > 0 ? inBuf.getChannelData(0) : null;
      const inR = !useMse && inBuf.numberOfChannels > 1 ? inBuf.getChannelData(1) : inL;

      const activeSt = state.semitones;
      const bypassPitch = Math.abs(activeSt) < 0.01;
      const ratio = bypassPitch ? 1.0 : Math.pow(2.0, activeSt / 12.0);
      const rateDelta = (1.0 - ratio) / windowSize;
      const playheadDelta = invSr * stepRate;

      for (let i = 0; i < len; i++) {
        let sL = 0;
        let sR = 0;
        if (useMse) {
          readMseSamplePair(playheadSec, samplePair);
          sL = samplePair[0];
          sR = samplePair[1];
          playheadSec += playheadDelta;
        } else if (inL) {
          sL = inL[i] || 0;
          sR = inR ? (inR[i] || 0) : sL;
        }

        ringL[writeIndex] = sL;
        ringR[writeIndex] = sR;

        if (bypassPitch) {
          outL[i] = sL;
          if (outR) outR[i] = sR;
        } else {
          let p1 = phase;
          let p2 = p1 + 0.5;
          if (p2 >= 1.0) p2 -= 1.0;

          const d1 = p1 * windowSize;
          const d2 = p2 * windowSize;
          const g1 = 0.5 * (1.0 - Math.cos(2.0 * Math.PI * p1));
          const g2 = 0.5 * (1.0 - Math.cos(2.0 * Math.PI * p2));

          const r1 = writeIndex - d1;
          const r2 = writeIndex - d2;

          outL[i] = readLinear(ringL, r1) * g1 + readLinear(ringL, r2) * g2;
          if (outR) {
            outR[i] = readLinear(ringR, r1) * g1 + readLinear(ringR, r2) * g2;
          }

          phase += rateDelta;
          if (phase >= 1.0) phase -= 1.0;
          if (phase < 0.0) phase += 1.0;
        }

        writeIndex = (writeIndex + 1) & bufMask;
      }
    };

    node.connect(audioCtx.destination);
    processorNode = node;
    return true;
  }

  // Fallback for non-MSE websites (e.g. direct MP3/WAV <audio> elements)
  function attachFallbackIfNonMse() {
    if (mseAudioDetected || rawSegments.length > 0) return;
    if (!ensureProcessorSync() || !audioCtx || !processorNode) return;
    const els = document.querySelectorAll('video, audio');
    els.forEach((el) => {
      if (hookedElements.has(el)) return;
      const srcUrl = String(el.currentSrc || el.src || '');
      if (!srcUrl || /^blob:/i.test(srcUrl)) return;
      try {
        const mediaSrc = audioCtx.createMediaElementSource(el);
        mediaSrc.connect(processorNode);
        hookedElements.set(el, mediaSrc);
        state.attachedCount++;
      } catch (_) { }
    });
  }

  // When running inside the native iOS app, keep native CoreAudio + C++ SoundTouch synced to <video>/<audio>
  function pushNativeClockSync() {
    if (!useNativeDsp) return;
    const el = getPrimaryMediaElement();
    if (!el) return;
    if (state.enabled && mseAudioDetected) {
      silenceNativeElement(el);
    }
    postToHost({
      type: 'clock',
      time: Number(el.currentTime) || 0,
      paused: Boolean(el.paused),
      rate: Number(el.playbackRate) || 1.0
    });
  }

  if (useNativeDsp) {
    setInterval(pushNativeClockSync, 500);
    ['play', 'playing', 'pause', 'seeking', 'seeked', 'ratechange', 'ended'].forEach((evt) => {
      document.addEventListener(evt, pushNativeClockSync, true);
    });
  }

  // Unlock AudioContext AND keep ScriptProcessorNode continuously ticking (only needed in pure-Web Safari Extension mode)
  ['touchstart', 'touchend', 'pointerdown', 'click'].forEach((evt) => {
    window.addEventListener(
      evt,
      () => {
        if (useNativeDsp) {
          pushNativeClockSync();
          return;
        }
        ensureProcessorSync();
        if (audioCtx && audioCtx.state !== 'running') {
          audioCtx.resume().catch(() => { });
        }
      },
      { passive: true, capture: true }
    );
  });

  document.addEventListener(
    'playing',
    () => {
      if (useNativeDsp) {
        pushNativeClockSync();
        scheduleDecodeNext();
        return;
      }
      if (audioCtx && audioCtx.state !== 'running') {
        audioCtx.resume().catch(() => { });
      }
      if (rawSegments.length > 0) {
        decodePendingSegments();
      }
    },
    true
  );

  window.__PitchScalerEngine = {
    setEnabled(enabled) {
      state.enabled = Boolean(enabled);

      if (useNativeDsp) {
        if (state.enabled) {
          scheduleDecodeNext();
          const activeEl = getPrimaryMediaElement();
          if (activeEl) silenceNativeElement(activeEl);
          pushNativeClockSync();
          postToHost({ type: 'status', message: 'Active Pitch Shifting (Native SoundTouch)' });
        } else {
          restoreAllSilencedElements();
          pushNativeClockSync();
        }
        postToHost({ type: 'state', ...state });
        return;
      }

      if (state.enabled) {
        ensureProcessorSync();
        if (audioCtx && audioCtx.state !== 'running') {
          audioCtx.resume().catch(() => { });
        }
        decodePendingSegments();
        mseReadStarted = false;

        if (mseAudioDetected || rawSegments.length > 0) {
          const activeEl = getPrimaryMediaElement();
          if (activeEl && decodedSegments.length > 0 && audioCtx && audioCtx.state === 'running') {
            silenceNativeElement(activeEl);
            playheadSec = activeEl.currentTime;
            mseReadStarted = true;
            postToHost({ type: 'status', message: 'Active Pitch Shifting (MSE • ' + decodedSegments.length + ' chunks)' });
          } else if (audioCtx && audioCtx.state !== 'running') {
            postToHost({ type: 'status', message: 'Tap player once to unlock iOS audio' });
          } else {
            postToHost({ type: 'status', message: 'Buffering MSE Audio...' });
          }
        } else {
          attachFallbackIfNonMse();
          const activeEl = getPrimaryMediaElement();
          const srcScheme = activeEl ? String(activeEl.currentSrc || activeEl.src || '').split(':')[0] : 'none';
          postToHost({ type: 'status', message: 'Direct stream (' + srcScheme + ')' });
        }
      } else {
        mseReadStarted = false;
        state.amplitude = 0;
        restoreAllSilencedElements();
        postToHost({ type: 'amplitude', amplitude: 0 });
      }
      postToHost({ type: 'state', ...state });
    },
    setSemitones(semitones) {
      state.semitones = Math.max(-12, Math.min(12, Number(semitones) || 0));
      postToHost({ type: 'state', ...state });
    },
    attachAll() {
      decodePendingSegments();
    },
    getState() {
      return { ...state, mse: mseAudioDetected, segments: decodedSegments.length };
    }
  };
})();
