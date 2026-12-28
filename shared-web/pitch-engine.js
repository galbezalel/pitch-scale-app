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

  // MSE fMP4 audio capture state (isolated per MediaSource so YouTube Music's gapless
  // next-track preloader never wipes the currently playing song's native audio timeline!)
  let mseAudioDetected = false;
  let latestAudioInit = null; // { timescale, stsdBox, defaultDuration, defaultSize }
  const rawSegments = [];     // Web Audio fallback segments (Safari Extension mode)
  const decodedSegments = []; // { id, startSec, endSec, bufferAtStartSec, overlapSec, buffer }
  let nextSegmentId = 1;
  let playheadSec = 0;
  let mseReadStarted = false;

  let nextStreamId = 1;
  let latestAudioStreamId = 0;
  let activeNativeStreamId = 0;
  let elementReloadedSinceSwitch = false;
  const streamStates = new Map();      // streamId -> { id, ms, init, rawSegments: [], rewriter: null }
  const blobUrlToStreamId = new Map(); // objectURL -> streamId

  function ensureStreamState(ms) {
    if (!ms) return null;
    if (!ms.__psStreamId) {
      ms.__psStreamId = nextStreamId++;
    }
    let st = streamStates.get(ms.__psStreamId);
    if (!st) {
      st = {
        id: ms.__psStreamId,
        ms,
        init: null,
        rawSegments: [],
        rewriter: null
      };
      streamStates.set(st.id, st);
      if (streamStates.size > 5) {
        for (const oldId of streamStates.keys()) {
          if (oldId !== activeNativeStreamId && oldId !== st.id) {
            streamStates.delete(oldId);
            if (streamStates.size <= 5) break;
          }
        }
      }
    }
    return st;
  }

  function patchCreateObjectURL(URLObj) {
    if (!URLObj || typeof URLObj.createObjectURL !== 'function' || URLObj.__psPatched) return;
    try {
      const origCreateObjectURL = URLObj.createObjectURL;
      URLObj.createObjectURL = function (obj) {
        const url = origCreateObjectURL.apply(this, arguments);
        try {
          const isMS =
            (typeof window.ManagedMediaSource !== 'undefined' && obj instanceof window.ManagedMediaSource) ||
            (typeof window.MediaSource !== 'undefined' && obj instanceof window.MediaSource);
          if (isMS && typeof url === 'string') {
            const st = ensureStreamState(obj);
            if (st) {
              blobUrlToStreamId.set(url, st.id);
              if (blobUrlToStreamId.size > 20) {
                const oldestUrl = blobUrlToStreamId.keys().next().value;
                blobUrlToStreamId.delete(oldestUrl);
              }
            }
          }
        } catch (_) { }
        return url;
      };
      URLObj.__psPatched = true;
    } catch (_) { }
  }

  patchCreateObjectURL(window.URL);
  if (window.webkitURL && window.webkitURL !== window.URL) {
    patchCreateObjectURL(window.webkitURL);
  }

  function getStreamIdForElement(el) {
    if (!el) return 0;
    try {
      if (el.srcObject && el.srcObject.__psStreamId) {
        return el.srcObject.__psStreamId;
      }
    } catch (_) { }
    const src = String(el.currentSrc || el.src || '');
    if (src && blobUrlToStreamId.has(src)) {
      return blobUrlToStreamId.get(src) || 0;
    }
    return 0;
  }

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
  // 0. Keep Web Players Alive in Background / Lock Screen (Page Visibility)
  // =========================================================================
  // YouTube, YouTube Music, and other mobile web players listen to `visibilitychange`
  // and read `document.hidden` / `document.visibilityState` to auto-pause when the app
  // moves to the Home screen or Lock screen.
  const BLOCKED_VISIBILITY_EVENTS = new Set([
    'visibilitychange',
    'webkitvisibilitychange',
    'mozvisibilitychange',
    'msvisibilitychange'
  ]);

  try {
    const visProps = {
      hidden: { configurable: true, enumerable: true, get() { return false; } },
      webkitHidden: { configurable: true, enumerable: true, get() { return false; } },
      visibilityState: { configurable: true, enumerable: true, get() { return 'visible'; } },
      webkitVisibilityState: { configurable: true, enumerable: true, get() { return 'visible'; } },
      onvisibilitychange: { configurable: true, enumerable: true, get() { return null; }, set() { } }
    };
    Object.defineProperties(Document.prototype, visProps);
  } catch (_) { }

  let lastManagedMediaSource = null;
  let activeKeepAliveResolve = null;
  let activeKeepAliveTimer = null;

  function releaseKeepAliveLease() {
    if (activeKeepAliveTimer) {
      clearTimeout(activeKeepAliveTimer);
      activeKeepAliveTimer = null;
    }
    if (activeKeepAliveResolve) {
      const r = activeKeepAliveResolve;
      activeKeepAliveResolve = null;
      try { r(true); } catch (_) { }
    }
  }

  try {
    const origAddEvt = EventTarget.prototype.addEventListener;
    if (typeof origAddEvt === 'function') {
      EventTarget.prototype.addEventListener = function (type, listener, options) {
        const lower = typeof type === 'string' ? type.toLowerCase() : '';
        if (
          lower &&
          BLOCKED_VISIBILITY_EVENTS.has(lower) &&
          (this === document || this === window || (typeof Document !== 'undefined' && this instanceof Document))
        ) {
          return;
        }
        // Prevent ManagedMediaSource `endstreaming` from putting YouTube's segment fetcher
        // to sleep while the app is running in the background / locked.
        if (
          lower === 'endstreaming' &&
          typeof listener === 'function' &&
          typeof window.ManagedMediaSource !== 'undefined' &&
          this instanceof window.ManagedMediaSource
        ) {
          const wrapped = function (evt) {
            if (hostInBackground) return;
            return listener.call(this, evt);
          };
          return origAddEvt.call(this, type, wrapped, options);
        }
        return origAddEvt.call(this, type, listener, options);
      };
    }
  } catch (_) { }

  if (window.ManagedMediaSource && window.ManagedMediaSource.prototype) {
    try {
      const mmsProto = window.ManagedMediaSource.prototype;
      const streamDesc = Object.getOwnPropertyDescriptor(mmsProto, 'streaming');
      if (streamDesc && typeof streamDesc.get === 'function') {
        Object.defineProperty(mmsProto, 'streaming', {
          configurable: true,
          enumerable: streamDesc.enumerable,
          get() {
            if (hostInBackground) return true;
            return streamDesc.get.call(this);
          }
        });
      }
      const onEndDesc = Object.getOwnPropertyDescriptor(mmsProto, 'onendstreaming');
      if (onEndDesc && typeof onEndDesc.set === 'function' && typeof onEndDesc.get === 'function') {
        Object.defineProperty(mmsProto, 'onendstreaming', {
          configurable: true,
          enumerable: onEndDesc.enumerable,
          get() {
            return onEndDesc.get.call(this);
          },
          set(fn) {
            if (typeof fn !== 'function') {
              onEndDesc.set.call(this, fn);
              return;
            }
            onEndDesc.set.call(this, function (evt) {
              if (hostInBackground) return;
              return fn.call(this, evt);
            });
          }
        });
      }
    } catch (_) { }
  }

  // Background transition state (coordinated with native iOS lifecycle notifications)
  let hostInBackground = false;
  let bgShouldKeepPlaying = false;
  let bgGuardUntil = 0;
  let mediaWaiting = false;
  let lastObservedMediaTime = -1;
  const disabledVideoTracks = new WeakMap();
  const hookedTrackLists = new WeakSet();

  function setElementVideoTracksEnabled(el, enabled) {
    if (!el || !el.videoTracks) return;
    try {
      const tracks = el.videoTracks;
      if (!hookedTrackLists.has(tracks) && typeof tracks.addEventListener === 'function') {
        hookedTrackLists.add(tracks);
        tracks.addEventListener('addtrack', (evt) => {
          if (hostInBackground && evt && evt.track) {
            try { evt.track.selected = false; } catch (_) { }
          }
        });
      }
      if (!enabled) {
        const saved = disabledVideoTracks.get(el) || [];
        for (let i = 0; i < tracks.length; i++) {
          if (tracks[i] && tracks[i].selected) {
            if (saved.indexOf(i) === -1) saved.push(i);
            tracks[i].selected = false;
          }
        }
        if (saved.length > 0) disabledVideoTracks.set(el, saved);
      } else {
        const saved = disabledVideoTracks.get(el);
        if (saved && saved.length > 0) {
          let restoredAny = false;
          for (let k = 0; k < saved.length; k++) {
            const idx = saved[k];
            if (tracks[idx]) {
              tracks[idx].selected = true;
              restoredAny = true;
            }
          }
          if (!restoredAny && tracks.length > 0 && tracks[0]) {
            tracks[0].selected = true;
          }
        } else if (tracks.length > 0) {
          let anySelected = false;
          for (let i = 0; i < tracks.length; i++) {
            if (tracks[i] && tracks[i].selected) anySelected = true;
          }
          if (!anySelected && tracks[0]) tracks[0].selected = true;
        }
        disabledVideoTracks.delete(el);
      }
    } catch (_) { }
  }

  function setAllVideoTracksEnabled(enabled) {
    try {
      const videos = document.querySelectorAll('video');
      for (let i = 0; i < videos.length; i++) {
        setElementVideoTracksEnabled(videos[i], enabled);
      }
    } catch (_) { }
  }

  function tryResumeInBackground(el) {
    if (!el || el.ended) return;
    setElementVideoTracksEnabled(el, false);
    try {
      const p = el.play();
      if (p && typeof p.catch === 'function') p.catch(() => { });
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
  // 2b. Silent-stream rewriter (native DSP mode only)
  // -------------------------------------------------------------------------
  // Instead of muting the page's <video>/<audio> element (which makes WebKit pause it in the
  // background, and lets the page unmute it at any moment), we replace every AAC frame appended
  // to the SourceBuffer with a bit-exact *silent* AAC frame of the same byte size. The element keeps
  // playing unmuted (so lock-screen / background playback and Now Playing keep working), while the
  // only audible output is the native renderer fed from the original (captured) bytes.
  // =========================================================================
  const SILENT_LC_FRAMES = {
    1: [0x00, 0xc8, 0x00, 0x80, 0x23, 0x80],
    2: [0x21, 0x00, 0x49, 0x90, 0x02, 0x19, 0x00, 0x23, 0x80]
  };

  function parseAacConfig(stsd) {
    if (!stsd) return null;
    for (let i = 0; i + 4 <= stsd.length; i++) {
      if (stsd[i] !== 0x65 || stsd[i + 1] !== 0x73 || stsd[i + 2] !== 0x64 || stsd[i + 3] !== 0x73) continue; // 'esds'
      let p = i + 8; // skip type + fullbox version/flags
      const end = stsd.length;
      const readDesc = () => {
        if (p >= end) return null;
        const tag = stsd[p++];
        let len = 0;
        for (let k = 0; k < 4 && p < end; k++) {
          const b = stsd[p++];
          len = (len << 7) | (b & 0x7f);
          if (!(b & 0x80)) break;
        }
        return { tag, len };
      };
      let d = readDesc();
      if (!d || d.tag !== 0x03) return null;
      p += 2; // ES_ID
      const flags = stsd[p++];
      if (flags & 0x80) p += 2;
      if (flags & 0x40) p += 1 + stsd[p];
      if (flags & 0x20) p += 2;
      d = readDesc();
      if (!d || d.tag !== 0x04) return null;
      p += 13;
      d = readDesc();
      if (!d || d.tag !== 0x05 || p + 2 > end) return null;
      let bitPos = p * 8;
      const readBits = (n) => {
        let v = 0;
        for (let k = 0; k < n; k++) {
          const byte = stsd[bitPos >> 3] || 0;
          v = (v << 1) | ((byte >> (7 - (bitPos & 7))) & 1);
          bitPos++;
        }
        return v;
      };
      let aot = readBits(5);
      if (aot === 31) aot = 32 + readBits(6);
      const sfi = readBits(4);
      if (sfi === 15) readBits(24);
      const ch = readBits(4);
      return { aot, ch };
    }
    return null;
  }

  function buildSilentFrame(ch, size) {
    const base = SILENT_LC_FRAMES[ch];
    if (!base || size < base.length) return null;
    if (size === base.length) return Uint8Array.from(base);
    // ID_END sits at the same bit position in both reference frames (2 bytes from the end, bit 6)
    const endBit = (base.length - 2) * 8 + 6;
    let avail = size * 8 - endBit - 3; // bits left for FIL elements + final byte alignment
    if (avail < 15) return null;

    const out = new Uint8Array(size);
    let bitPos = 0;
    const writeBits = (v, n) => {
      for (let k = n - 1; k >= 0; k--) {
        if ((v >> k) & 1) out[bitPos >> 3] |= (0x80 >> (bitPos & 7));
        bitPos++;
      }
    };
    for (let b = 0; b < endBit; b++) {
      writeBits((base[b >> 3] >> (7 - (b & 7))) & 1, 1);
    }
    const filCost = (cnt) => (cnt >= 15 ? 15 : 7) + 8 * cnt;
    while (avail >= 15) {
      let cnt = Math.min(269, Math.floor((avail - 7) / 8));
      while (cnt > 0) {
        const cost = filCost(cnt);
        const rem = avail - cost;
        if (cost <= avail && (rem <= 7 || rem >= 15)) break;
        cnt--;
      }
      if (cnt <= 0) return null;
      writeBits(6, 3); // ID_FIL
      if (cnt >= 15) {
        writeBits(15, 4);
        writeBits(cnt - 14, 8);
      } else {
        writeBits(cnt, 4);
      }
      writeBits(0x00, 8); // extension_type EXT_FILL + fill_nibble
      for (let k = 1; k < cnt; k++) writeBits(0xa5, 8);
      avail -= filCost(cnt);
    }
    writeBits(7, 3); // ID_END (remaining alignment bits stay zero)
    return out;
  }

  function createRewriter() {
    return {
      hdr: new Uint8Array(16),
      hdrLen: 0,
      type: null,
      size: 0,
      pos: 0,
      headerLen: 0,
      buf: null,
      init: null,
      ch: 0,
      active: false,
      broken: false,
      pendingMoof: null,
      bytesSinceMoof: 0,
      frames: null,
      cache: new Map()
    };
  }

  function resetRewriterParse(rw) {
    rw.hdrLen = 0;
    rw.type = null;
    rw.buf = null;
    rw.frames = null;
    rw.pendingMoof = null;
    rw.bytesSinceMoof = 0;
  }

  function rwSilentFrame(rw, size) {
    let f = rw.cache.get(size);
    if (f === undefined) {
      f = buildSilentFrame(rw.ch, size);
      if (rw.cache.size > 4096) rw.cache.clear();
      rw.cache.set(size, f);
    }
    return f;
  }

  function rwStartBox(rw, type, size, headerLen) {
    rw.type = type;
    rw.size = size;
    rw.pos = headerLen;
    rw.headerLen = headerLen;
    rw.buf = null;
    rw.frames = null;
    if ((type === 'moov' || type === 'moof') && size <= 4 * 1024 * 1024) {
      rw.buf = new Uint8Array(size);
      rw.buf.set(rw.hdr.subarray(0, headerLen), 0);
    }
    if (type === 'mdat' && rw.active && rw.pendingMoof && rw.pendingMoof.sampleSizes.length > 0) {
      const pm = rw.pendingMoof;
      const aacStart = pm.hasDataOffset ? (pm.dataOffset - rw.bytesSinceMoof) : headerLen;
      const sizes = pm.sampleSizes;
      const starts = new Array(sizes.length);
      let off = aacStart;
      for (let k = 0; k < sizes.length; k++) {
        starts[k] = off;
        off += sizes[k];
      }
      if (aacStart >= headerLen && off <= size) {
        rw.frames = { starts, sizes, idx: 0 };
      }
    }
  }

  function rwFinishBox(rw) {
    if (rw.type === 'moov' && rw.buf) {
      const info = parseInitMoov(rw.buf, rw.headerLen, rw.buf.byteLength);
      if (info) {
        rw.init = info;
        const cfg = parseAacConfig(info.stsdBox);
        rw.ch = cfg && cfg.aot === 2 && SILENT_LC_FRAMES[cfg.ch] ? cfg.ch : 0;
        rw.active = rw.ch > 0;
        rw.cache.clear();
      }
      rw.pendingMoof = null;
    } else if (rw.type === 'moof' && rw.buf && rw.init) {
      rw.pendingMoof = parseMoof(rw.buf, 0, rw.headerLen, rw.buf.byteLength, rw.init);
      rw.bytesSinceMoof = rw.size;
    } else if (rw.type === 'mdat') {
      rw.pendingMoof = null;
    } else if (rw.pendingMoof) {
      rw.bytesSinceMoof += rw.size;
    }
    rw.type = null;
    rw.buf = null;
    rw.frames = null;
    rw.hdrLen = 0;
  }

  function rwRewriteRange(rw, u8, chunkIdx, boxOff, len) {
    const fr = rw.frames;
    const endOff = boxOff + len;
    while (fr.idx < fr.sizes.length) {
      const fStart = fr.starts[fr.idx];
      const fSize = fr.sizes[fr.idx];
      const fEnd = fStart + fSize;
      if (fStart >= endOff) break;
      if (fEnd > boxOff) {
        const silent = rwSilentFrame(rw, fSize);
        if (silent) {
          const a = Math.max(fStart, boxOff);
          const b = Math.min(fEnd, endOff);
          u8.set(silent.subarray(a - fStart, b - fStart), chunkIdx + (a - boxOff));
        }
      }
      if (fEnd <= endOff) {
        fr.idx++;
      } else {
        break;
      }
    }
  }

  // Rewrites AAC payload bytes of `u8` in place. Box headers / moov / moof bytes are never modified.
  function rwProcess(rw, u8) {
    if (rw.broken) return;
    let i = 0;
    const n = u8.length;
    while (i < n) {
      if (rw.type === null) {
        rw.hdr[rw.hdrLen++] = u8[i++];
        if (rw.hdrLen < 8) continue;
        const hdv = new DataView(rw.hdr.buffer);
        let size = hdv.getUint32(0, false);
        let headerLen = 8;
        if (size === 1) {
          if (rw.hdrLen < 16) continue;
          size = hdv.getUint32(8, false) * 4294967296 + hdv.getUint32(12, false);
          headerLen = 16;
        }
        if (size < headerLen || size > 256 * 1024 * 1024) {
          rw.broken = true;
          return;
        }
        const type = String.fromCharCode(rw.hdr[4], rw.hdr[5], rw.hdr[6], rw.hdr[7]);
        rwStartBox(rw, type, size, headerLen);
        if (rw.pos >= rw.size) rwFinishBox(rw);
        continue;
      }
      const take = Math.min(rw.size - rw.pos, n - i);
      if (rw.buf) rw.buf.set(u8.subarray(i, i + take), rw.pos);
      if (rw.type === 'mdat' && rw.frames) rwRewriteRange(rw, u8, i, rw.pos, take);
      rw.pos += take;
      i += take;
      if (rw.pos >= rw.size) rwFinishBox(rw);
    }
  }

  let activeRewriter = null;

  function isSilentStreamActive(el) {
    const targetEl = el || getPrimaryMediaElement();
    const sid = getStreamIdForElement(targetEl);
    if (sid > 0) {
      const st = streamStates.get(sid);
      if (st && st.rewriter) {
        return Boolean(st.rewriter.active && !st.rewriter.broken);
      }
    }
    return Boolean(activeRewriter && activeRewriter.active && !activeRewriter.broken);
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

  function evictOldSegments(segList, refTimeSec, maxLen) {
    const limit = maxLen || 48;
    while (segList.length > limit) {
      segList.shift();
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

  function buildPaddedSegmentInputs(seg, segPool) {
    const pool = segPool || rawSegments;
    let prevSeg = null;
    for (let i = pool.length - 1; i >= 0; i--) {
      const cand = pool[i];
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

  function uint8ToBase64(u8) {
    const CHUNK = 0x8000;
    const parts = [];
    for (let i = 0; i < u8.byteLength; i += CHUNK) {
      const sub = u8.subarray(i, Math.min(i + CHUNK, u8.byteLength));
      parts.push(String.fromCharCode.apply(null, sub));
    }
    return btoa(parts.join(''));
  }

  function uint8ToBase64(u8) {
    const CHUNK = 0x8000;
    const parts = [];
    for (let i = 0; i < u8.byteLength; i += CHUNK) {
      const sub = u8.subarray(i, Math.min(i + CHUNK, u8.byteLength));
      parts.push(String.fromCharCode.apply(null, sub));
    }
    return btoa(parts.join(''));
  }

  function sendM4aToNative(seg, segPool) {
    if (!useNativeDsp || !seg.aacBytes) return;
    try {
      const padded = buildPaddedSegmentInputs(seg, segPool);
      const m4aBuffer = buildStandaloneM4A(seg.init, padded.sizes, padded.durs, padded.aac);
      const m4aBase64 = uint8ToBase64(new Uint8Array(m4aBuffer));
      postToHost({
        type: 'm4aSegment',
        startSec: seg.startSec,
        durationSec: seg.durationSec,
        expectedTotalSec: padded.expectedTotalSec,
        prependedSec: padded.prependedSec,
        overlapSec: padded.overlapSec,
        m4aBase64
      });
      seg.decoded = true;
      seg.aacBytes = null;
    } catch (_) { }
  }

  function syncActiveNativeStream(preferredEl) {
    if (!useNativeDsp) return;
    const el = preferredEl || getPrimaryMediaElement();
    let targetId = getStreamIdForElement(el);
    if (!targetId) {
      if (activeNativeStreamId === 0 && latestAudioStreamId > 0) {
        targetId = latestAudioStreamId;
      } else if (
        elementReloadedSinceSwitch &&
        latestAudioStreamId > activeNativeStreamId &&
        el &&
        (Number(el.currentTime) || 0) < 1.5
      ) {
        targetId = latestAudioStreamId;
      }
    }
    if (targetId > 0 && targetId !== activeNativeStreamId) {
      activeNativeStreamId = targetId;
      elementReloadedSinceSwitch = false;
      postToHost({ type: 'resetTimeline' });
      const st = streamStates.get(targetId);
      if (st) {
        for (let i = 0; i < st.rawSegments.length; i++) {
          if (!st.rawSegments[i].decoded) {
            sendM4aToNative(st.rawSegments[i], st.rawSegments);
          }
        }
      }
    }
  }

  let activeDecodeCount = 0;
  let cachedSegIdx = 0;

  function scheduleDecodeNext() {
    if (useNativeDsp) {
      syncActiveNativeStream();
      const activeSt = streamStates.get(activeNativeStreamId);
      if (activeSt) {
        for (let i = 0; i < activeSt.rawSegments.length; i++) {
          if (!activeSt.rawSegments[i].decoded) {
            sendM4aToNative(activeSt.rawSegments[i], activeSt.rawSegments);
          }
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
    const streamSt = sbState.streamState;
    const targetRawList = (useNativeDsp && streamSt) ? streamSt.rawSegments : rawSegments;

    if (type === 'moov') {
      const info = parseInitMoov(boxBytes, headerLen, boxBytes.byteLength);
      if (info) {
        latestAudioInit = info;
        sbState.init = info;
        if (streamSt) streamSt.init = info;
        mseAudioDetected = true;
      }
      sbState.pendingMoof = null;
      return;
    }

    const initInfo = sbState.init || (streamSt && streamSt.init) || latestAudioInit;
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

        for (let i = targetRawList.length - 1; i >= 0; i--) {
          const ex = targetRawList[i];
          if (ex.startSec < startSec + durationSec - 0.02 && (ex.startSec + ex.durationSec) > startSec + 0.02) {
            targetRawList.splice(i, 1);
          }
        }

        const seg = {
          id: nextSegmentId++,
          streamId: streamSt ? streamSt.id : 0,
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
        targetRawList.push(seg);
        mseAudioDetected = true;

        const isActiveStream = !useNativeDsp || !streamSt || streamSt.id === activeNativeStreamId || activeNativeStreamId === 0;
        const activeEl = getPrimaryMediaElement();
        evictOldSegments(targetRawList, activeEl ? activeEl.currentTime : startSec, isActiveStream ? 48 : 24);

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
      if (typeof window.ManagedMediaSource !== 'undefined' && this instanceof window.ManagedMediaSource) {
        lastManagedMediaSource = this;
      }
      if (hostInBackground && bgShouldKeepPlaying) {
        bgGuardUntil = Math.max(bgGuardUntil, Date.now() + 8000);
        setAllVideoTracksEnabled(false);
      }
      const sb = origAddSB.call(this, mime);
      if (sb && typeof mime === 'string' && (/audio\/mp4/i.test(mime) || /mp4a/i.test(mime)) && !sb.__psHooked) {
        sb.__psHooked = true;
        const streamSt = ensureStreamState(this);
        if (streamSt) {
          latestAudioStreamId = streamSt.id;
          streamSt.rawSegments.length = 0;
        }
        mseAudioDetected = true;

        if (!useNativeDsp) {
          rawSegments.length = 0;
          decodedSegments.length = 0;
          mseReadStarted = false;
        }

        const sbState = {
          sb,
          streamState: streamSt,
          init: streamSt ? streamSt.init : latestAudioInit,
          carry: null,
          pendingMoof: null,
          bytesSinceMoof: 0
        };

        const rw = useNativeDsp ? createRewriter() : null;
        if (rw) {
          activeRewriter = rw;
          if (streamSt) streamSt.rewriter = rw;
        }

        // Only reset native timeline if this MediaSource is ALREADY attached to the active element
        // (or no stream is active yet). If YouTube Music is preloading the NEXT song in the queue
        // while the current song is still playing, keep the current song's timeline untouched!
        if (useNativeDsp) {
          syncActiveNativeStream();
        }

        const origAppend = sb.appendBuffer;
        sb.appendBuffer = function (data) {
          let toAppend = data;
          try {
            const view = toUint8Array(data);
            if (view) {
              const captureCopy = view.slice();

              // Synchronously swap AAC payloads for silent frames before WebKit sees them
              if (rw && !rw.broken) {
                const wasActive = isSilentStreamActive();
                const out = view.slice();
                rwProcess(rw, out);
                if (!rw.broken) toAppend = out;
                const nowActive = isSilentStreamActive();
                if (nowActive && !wasActive) {
                  // Element is now silent at the source: never mute it
                  restoreAllSilencedElements();
                  pushNativeClockSync();
                }
              }

              // In native DSP mode, parse & dispatch M4A segments synchronously so background
              // DOMTimer throttling can never delay or drop incoming audio chunks!
              if (useNativeDsp) {
                try { tapMp4StreamChunk(sbState, captureCopy); } catch (_) { }
              } else {
                setTimeout(() => {
                  try { tapMp4StreamChunk(sbState, captureCopy); } catch (_) { }
                }, 4);
              }
            }
          } catch (_) { }
          return origAppend.call(this, toAppend);
        };

        if (typeof sb.abort === 'function') {
          const origAbort = sb.abort;
          sb.abort = function () {
            sbState.carry = null;
            sbState.pendingMoof = null;
            sbState.bytesSinceMoof = 0;
            if (rw) resetRewriterParse(rw);
            if (hostInBackground && bgShouldKeepPlaying) {
              bgGuardUntil = Math.max(bgGuardUntil, Date.now() + 8000);
            }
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

  // Fallback muting (used only when the silent-stream rewriter can't handle the stream).
  // While we hold an element muted, the page cannot unmute it (prevents bursts of unshifted audio);
  // the page still reads back the muted value it asked for.
  const mutedDesc = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted');

  function rawGetMuted(el) {
    return mutedDesc && mutedDesc.get ? mutedDesc.get.call(el) : el.muted;
  }

  function rawSetMuted(el, v) {
    if (mutedDesc && mutedDesc.set) mutedDesc.set.call(el, v);
    else el.muted = v;
  }

  function isMuteGuardActive() {
    if (!state.enabled || !mseAudioDetected) return false;
    if (useNativeDsp) return !isSilentStreamActive();
    return decodedSegments.length > 0;
  }

  if (mutedDesc && mutedDesc.configurable && mutedDesc.get && mutedDesc.set) {
    try {
      Object.defineProperty(HTMLMediaElement.prototype, 'muted', {
        configurable: true,
        enumerable: mutedDesc.enumerable,
        get() {
          const entry = silencedElements.get(this);
          if (entry) return entry.muted;
          return mutedDesc.get.call(this);
        },
        set(v) {
          const entry = silencedElements.get(this);
          if (entry) {
            entry.muted = Boolean(v);
            if (isMuteGuardActive()) {
              mutedDesc.set.call(this, true);
              return;
            }
          }
          mutedDesc.set.call(this, v);
        }
      });
    } catch (_) { }
  }

  function silenceNativeElement(el) {
    if (!el) return;
    if (useNativeDsp && isSilentStreamActive()) return;
    if (!silencedElements.has(el)) {
      silencedElements.set(el, { muted: rawGetMuted(el) });
    }
    if (!rawGetMuted(el)) {
      rawSetMuted(el, true);
    }
  }

  function restoreAllSilencedElements() {
    const entries = Array.from(silencedElements.entries());
    silencedElements.clear();
    entries.forEach(([el, orig]) => {
      try {
        rawSetMuted(el, orig.muted);
      } catch (_) { }
    });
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
    syncActiveNativeStream(el);
    const silentStream = isSilentStreamActive(el);
    if (isMuteGuardActive()) {
      silenceNativeElement(el);
    }
    // If iOS transiently paused <video> during the foreground -> background transition,
    // resume it immediately and keep the native renderer running seamlessly without a blip.
    if (hostInBackground && bgShouldKeepPlaying && el.paused && !el.ended && Date.now() < bgGuardUntil) {
      tryResumeInBackground(el);
      return;
    }
    // Only report stalled when actively seeking or truly starved below HAVE_CURRENT_DATA.
    // (When video tracks are disabled in background, <video>.readyState is often 2 while audio plays normally!)
    const stalled = Boolean(el.seeking) || (mediaWaiting && el.readyState < 2);
    // Without a silent stream, the element itself is audible when the engine is off: keep native quiet.
    const gated = !silentStream && !state.enabled;
    postToHost({
      type: 'clock',
      time: Number(el.currentTime) || 0,
      paused: Boolean(el.paused || el.ended || stalled || gated),
      rate: Number(el.playbackRate) || 1.0
    });
  }

  function onMediaEvent(e) {
    const t = e && e.target;
    const isMedia = t && (t.tagName === 'VIDEO' || t.tagName === 'AUDIO');
    if (isMedia) {
      if (isMuteGuardActive()) {
        silenceNativeElement(t);
      }
      const type = e.type;
      if (type === 'emptied' || type === 'loadstart' || type === 'loadedmetadata') {
        elementReloadedSinceSwitch = true;
      }
      if (type === 'waiting' || type === 'stalled') {
        mediaWaiting = true;
      } else if (type === 'playing' || type === 'canplay' || type === 'canplaythrough' || type === 'seeked') {
        mediaWaiting = false;
      } else if (type === 'timeupdate') {
        const cur = Number(t.currentTime) || 0;
        if (Math.abs(cur - lastObservedMediaTime) > 0.01) {
          mediaWaiting = false;
          lastObservedMediaTime = cur;
        }
      }

      if (hostInBackground) {
        if (type === 'loadedmetadata' || type === 'canplay' || type === 'playing') {
          setElementVideoTracksEnabled(t, false);
          if (type === 'playing') bgShouldKeepPlaying = true;
        } else if (type === 'ended' || type === 'emptied' || type === 'loadstart') {
          if (bgShouldKeepPlaying) {
            bgGuardUntil = Math.max(bgGuardUntil, Date.now() + 8000);
          }
          setElementVideoTracksEnabled(t, false);
        } else if (type === 'pause' && !t.ended) {
          const dur = Number(t.duration) || 0;
          const cur = Number(t.currentTime) || 0;
          const nearTrackEnd = dur > 0 && isFinite(dur) && (dur - cur) < 2.0;
          if (bgShouldKeepPlaying && nearTrackEnd) {
            // YouTube pauses briefly at the end of a track before loading the next song in queue
            bgGuardUntil = Math.max(bgGuardUntil, Date.now() + 8000);
            return;
          }
          if (bgShouldKeepPlaying && Date.now() < bgGuardUntil) {
            tryResumeInBackground(t);
            setTimeout(() => {
              if (hostInBackground && bgShouldKeepPlaying && t.paused && !t.ended) {
                tryResumeInBackground(t);
              }
            }, 80);
            return;
          }
          // Intentional user pause (e.g. Lock Screen / Control Center / AirPods)
          bgShouldKeepPlaying = false;
        }
      }
    }
    if (useNativeDsp) pushNativeClockSync();
  }

  ['play', 'playing', 'pause', 'seeking', 'seeked', 'ratechange', 'ended', 'waiting', 'stalled',
    'canplay', 'canplaythrough', 'timeupdate', 'emptied', 'loadstart', 'loadedmetadata', 'volumechange'].forEach((evt) => {
      document.addEventListener(evt, onMediaEvent, true);
    });

  if (useNativeDsp) {
    setInterval(pushNativeClockSync, 500);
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
          if (activeEl && isMuteGuardActive()) silenceNativeElement(activeEl);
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
    onHostBackground(isBackground) {
      const bg = Boolean(isBackground);
      const el = getPrimaryMediaElement();
      if (bg) {
        if (!hostInBackground) {
          hostInBackground = true;
          bgShouldKeepPlaying = Boolean(el && !el.paused && !el.ended);
        }
        if (bgShouldKeepPlaying) {
          bgGuardUntil = Math.max(bgGuardUntil, Date.now() + 3000);
        }
        setAllVideoTracksEnabled(false);
        if (bgShouldKeepPlaying && el && el.paused && !el.ended) {
          tryResumeInBackground(el);
        }
      } else {
        hostInBackground = false;
        bgShouldKeepPlaying = false;
        bgGuardUntil = 0;
        releaseKeepAliveLease();
        setAllVideoTracksEnabled(true);
        pushNativeClockSync();
      }
    },
    ensureBackgroundPlayback() {
      this.backgroundHeartbeat();
    },
    backgroundHeartbeat() {
      if (!hostInBackground) return;
      setAllVideoTracksEnabled(false);
      scheduleDecodeNext();
      const el = getPrimaryMediaElement();
      if (!el) return;

      if (bgShouldKeepPlaying && el.paused && !el.ended && Date.now() < bgGuardUntil) {
        tryResumeInBackground(el);
      }

      if (!el.paused && !el.ended) {
        let ahead = 999;
        try {
          const b = el.buffered;
          const t = Number(el.currentTime) || 0;
          ahead = 0;
          for (let i = 0; i < b.length; i++) {
            if (b.start(i) <= t + 0.5 && b.end(i) > t) {
              ahead = Math.max(ahead, b.end(i) - t);
            }
          }
        } catch (_) { }

        // Keep YouTube's ABR loader & ManagedMediaSource actively refilling segments in background
        // well before the ~60s read-ahead buffer ever runs low.
        if (ahead < 45) {
          try {
            if (lastManagedMediaSource) {
              lastManagedMediaSource.dispatchEvent(new Event('startstreaming'));
            }
          } catch (_) { }
          try { el.dispatchEvent(new Event('timeupdate')); } catch (_) { }
          try { el.dispatchEvent(new Event('progress')); } catch (_) { }
        }
      }

      pushNativeClockSync();
    },
    acquireKeepAliveLease() {
      // Settle previous lease AFTER this new callAsyncJavaScript IPC is already in flight,
      // maintaining an unbroken WebKit ProcessThrottler::BackgroundActivity assertion on WebContent.
      releaseKeepAliveLease();
      this.backgroundHeartbeat();
      return new Promise((resolve) => {
        activeKeepAliveResolve = resolve;
        activeKeepAliveTimer = setTimeout(() => {
          if (activeKeepAliveResolve === resolve) {
            activeKeepAliveResolve = null;
            activeKeepAliveTimer = null;
          }
          try { resolve(true); } catch (_) { }
        }, 4000);
      });
    },
    releaseKeepAlive() {
      releaseKeepAliveLease();
    },
    getState() {
      return { ...state, mse: mseAudioDetected, segments: decodedSegments.length };
    }
  };
})();
