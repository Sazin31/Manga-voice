/* Manga Voice Extension — Guided Full-Page Reader (Phase 5).
 * Displays chapter pages cleanly, highlights active speech bubbles (box_2d),
 * supports optional smooth auto-zoom (default OFF), strict MAX_PREFETCH_PAGES = 1,
 * and never touches any API key (all Gemini calls route through background.js).
 */
(function initMveReader() {
  "use strict";

  const {
    BROWSER_TTS_MODEL,
    LIMITS,
    PLAYBACK_RATES,
    STORAGE_KEYS,
    DEFAULT_SETTINGS,
    READING_ORDERS,
    MSG
  } = globalThis.MVE_CONSTANTS;

  const els = {
    chapterTitle: document.getElementById("rd-chapter-title"),
    status: document.getElementById("rd-status"),
    urlForm: document.getElementById("rd-url-form"),
    urlInput: document.getElementById("rd-url-input"),
    loadBtn: document.getElementById("rd-load-btn"),
    openPdfBtn: document.getElementById("rd-open-pdf-btn"),
    pdfInput: document.getElementById("rd-pdf-input"),
    prevBtn: document.getElementById("rd-prev-btn"),
    pageSelect: document.getElementById("rd-page-select"),
    playBtn: document.getElementById("rd-play-btn"),
    stopBtn: document.getElementById("rd-stop-btn"),
    nextBtn: document.getElementById("rd-next-btn"),
    dirBtn: document.getElementById("rd-dir-btn"),
    speedSelect: document.getElementById("rd-speed-select"),
    zoomBtn: document.getElementById("rd-zoom-btn"),
    subBtn: document.getElementById("rd-sub-btn"),
    pfTag: document.getElementById("rd-pf-tag"),
    emptyState: document.getElementById("rd-empty-state"),
    viewport: document.getElementById("rd-viewport"),
    zoomLayer: document.getElementById("rd-zoom-layer"),
    pageFrame: document.getElementById("rd-page-frame"),
    pageImg: document.getElementById("rd-page-img"),
    pdfCanvas: document.getElementById("rd-pdf-canvas"),
    bubbleHighlight: document.getElementById("rd-bubble-highlight"),
    errorBanner: document.getElementById("rd-error-banner"),
    chapterEnd: document.getElementById("rd-chapter-end"),
    nextChapterBtn: document.getElementById("rd-next-chapter-btn"),
    subtitlePill: document.getElementById("rd-subtitle-pill"),
    subSpeaker: document.getElementById("rd-sub-speaker"),
    subText: document.getElementById("rd-sub-text")
  };

  const state = {
    chapterUrl: "",
    chapterTitle: "",
    nextChapterUrl: "",
    pages: [],
    currentPageIndex: 0,
    isPlaying: false,
    isPaused: false,
    isLoading: false,
    readingOrder: DEFAULT_SETTINGS.readingOrder,
    playbackRate: DEFAULT_SETTINGS.playbackRate,
    maleVoiceName: DEFAULT_SETTINGS.maleVoiceName,
    femaleVoiceName: DEFAULT_SETTINGS.femaleVoiceName,
    ttsModel: DEFAULT_SETTINGS.ttsModel,
    autoAdvance: DEFAULT_SETTINGS.autoAdvance,
    autoPrefetch: DEFAULT_SETTINGS.autoPrefetch,
    showSubtitles: DEFAULT_SETTINGS.showSubtitles,
    autoNextChapter: DEFAULT_SETTINGS.autoNextChapter,
    zoomToBubble: DEFAULT_SETTINGS.zoomToBubble, // OFF by default
    activeRunId: 0,
    activeRequestId: null,
    activeAudioBlobUrl: null,
    activeAudioUrlKey: null,
    activeSchedule: [],
    lastLineIdx: -1,
    usingBrowserSpeech: false,
    endOfChapter: false,
    consecutiveEmptySkips: 0,
    mode: "manga", // "manga" | "pdf" | "comic"
    pdfName: "",
    pdfId: "",
    pdfNumPages: 0,
    renderedPdfPageNum: 0,
    savedMangaSubtitles: DEFAULT_SETTINGS.showSubtitles
  };

  let pdfDoc = null;
  let comicArchive = null;
  let pdfRenderTask = null;
  let pdfRenderChain = Promise.resolve();
  const pdfHeaderFooterSeen = new Map();

  function isLocalDocMode() {
    return state.mode === "pdf" || state.mode === "comic";
  }
  let pdfScriptCache = {};

  const sessionCache = new Map();
  let activePrefetch = null;
  let retryCountdownTimer = null;
  let emptySkipTimer = null;
  let autoNextChapterTimer = null;

  const audioEl = new Audio();
  audioEl.preload = "auto";

  function currentVoiceKey() {
    return `${state.maleVoiceName}:${state.femaleVoiceName}`;
  }

  function setStatus(text, kind = "") {
    els.status.textContent = text;
    els.status.className = "rd-status" + (kind ? ` is-${kind}` : "");
    els.status.title = text;
    if (els.errorBanner) {
      if (kind === "error" && text) {
        els.errorBanner.textContent = text;
        els.errorBanner.classList.remove("mve-hidden");
      } else {
        els.errorBanner.textContent = "";
        els.errorBanner.classList.add("mve-hidden");
      }
    }
  }

  function clearRetryCountdown() {
    if (retryCountdownTimer !== null) {
      window.clearInterval(retryCountdownTimer);
      retryCountdownTimer = null;
    }
  }

  function clearEmptySkipTimer() {
    if (emptySkipTimer !== null) {
      window.clearTimeout(emptySkipTimer);
      emptySkipTimer = null;
    }
  }

  function clearAutoNextChapterTimer() {
    if (autoNextChapterTimer !== null) {
      window.clearTimeout(autoNextChapterTimer);
      autoNextChapterTimer = null;
    }
  }

  function cancelActiveRequest() {
    clearRetryCountdown();
    if (!state.activeRequestId) return;
    const reqId = state.activeRequestId;
    state.activeRequestId = null;
    chrome.runtime.sendMessage({
      type: MSG.CANCEL_REQUEST,
      payload: { requestId: reqId }
    }).catch(() => {});
  }

  function cancelActivePrefetch() {
    if (!activePrefetch) return;
    const pf = activePrefetch;
    activePrefetch = null;
    pf.cancelled = true;
    if (pf.requestId) {
      chrome.runtime.sendMessage({
        type: MSG.CANCEL_REQUEST,
        payload: { requestId: pf.requestId }
      }).catch(() => {});
    }
  }

  function revokeBlobUrl(url) {
    if (!url) return;
    try {
      URL.revokeObjectURL(url);
    } catch {}
  }

  function setCacheEntry(url, entry) {
    const existing = sessionCache.get(url);
    if (existing && existing.audioBlobUrl && existing.audioBlobUrl !== entry.audioBlobUrl && existing.audioBlobUrl !== state.activeAudioBlobUrl) {
      revokeBlobUrl(existing.audioBlobUrl);
    }
    sessionCache.set(url, { ...entry, url, lastUsedAt: Date.now() });
    while (sessionCache.size > LIMITS.MAX_SESSION_CACHE_ENTRIES) {
      let oldestKey = null;
      let oldestTime = Infinity;
      for (const [k, v] of sessionCache.entries()) {
        if (k === state.activeAudioUrlKey) continue;
        if (v.lastUsedAt < oldestTime) {
          oldestTime = v.lastUsedAt;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      const evicted = sessionCache.get(oldestKey);
      sessionCache.delete(oldestKey);
      if (evicted && evicted.audioBlobUrl && evicted.audioBlobUrl !== state.activeAudioBlobUrl) {
        revokeBlobUrl(evicted.audioBlobUrl);
      }
    }
  }

  function invalidateCachedAudioKeepScripts() {
    for (const entry of sessionCache.values()) {
      if (entry.audioBlobUrl && entry.audioBlobUrl !== state.activeAudioBlobUrl) {
        revokeBlobUrl(entry.audioBlobUrl);
      }
      entry.audioBlobUrl = null;
      entry.voiceKey = "";
      if (entry.status === "ready") {
        entry.status = "script_only";
      }
    }
  }

  function clearSessionCache() {
    for (const entry of sessionCache.values()) {
      if (entry.audioBlobUrl && entry.audioBlobUrl !== state.activeAudioBlobUrl) {
        revokeBlobUrl(entry.audioBlobUrl);
      }
      if (entry.imageBlobUrl) {
        revokeBlobUrl(entry.imageBlobUrl);
      }
    }
    sessionCache.clear();
  }

  function base64ToBlobUrl(base64, mimeType) {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    return URL.createObjectURL(new Blob([bytes], { type: mimeType }));
  }

  function resetZoom() {
    els.zoomLayer.style.transform = "translate(0px, 0px) scale(1)";
  }

  function hideBubbleHighlight() {
    els.bubbleHighlight.classList.add("mve-hidden");
    resetZoom();
  }

  function hideSubtitle() {
    els.subtitlePill.classList.add("mve-hidden");
  }

  let browserTurnTimer = null;
  let pendingBrowserNext = null;

  function clearBrowserTurnTimer() {
    if (browserTurnTimer !== null) {
      window.clearTimeout(browserTurnTimer);
      browserTurnTimer = null;
    }
    pendingBrowserNext = null;
  }

  function stopBrowserSpeech() {
    clearBrowserTurnTimer();
    if (window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch {}
    }
    state.usingBrowserSpeech = false;
  }

  function splitSpeechChunks(text, maxChunkChars = 150) {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean) return [];
    if (clean.length <= maxChunkChars) return [clean];

    const sentences = clean.match(/[^.!?…]+(?:[.!?…]+|$)/g) || [clean];
    const chunks = [];
    let current = "";

    const pushPiece = (piece) => {
      const p = piece.trim();
      if (!p) return;
      if (p.length <= maxChunkChars) {
        if (!current) {
          current = p;
        } else if (current.length + 1 + p.length <= maxChunkChars) {
          current = `${current} ${p}`;
        } else {
          chunks.push(current);
          current = p;
        }
        return;
      }
      // Split overly long sentence on clause punctuation first.
      const clauses = p.match(/[^,;:—–]+(?:[,;:—–]+|$)/g) || [p];
      for (const clause of clauses) {
        const c = clause.trim();
        if (!c) continue;
        if (c.length <= maxChunkChars) {
          if (!current) {
            current = c;
          } else if (current.length + 1 + c.length <= maxChunkChars) {
            current = `${current} ${c}`;
          } else {
            chunks.push(current);
            current = c;
          }
        } else {
          // Last resort: split cleanly at word boundaries.
          const words = c.split(/\s+/);
          for (const w of words) {
            if (!current) {
              current = w;
            } else if (current.length + 1 + w.length <= maxChunkChars) {
              current = `${current} ${w}`;
            } else {
              chunks.push(current);
              current = w;
            }
          }
        }
      }
    };

    for (const s of sentences) {
      pushPiece(s);
    }
    if (current) chunks.push(current);
    return chunks.length > 0 ? chunks : [clean];
  }

  let loggedBrowserVoiceMap = false;

  function cleanTextForBrowserSpeech(text) {
    let s = String(text || "").replace(/\s+/g, " ").trim();
    if (!s) return "";

    // Normalize comic typography so TTS pauses naturally instead of reading punctuation oddly.
    s = s
      .replace(/\.{3,}/g, "… ")
      .replace(/—+/g, ", ")
      .replace(/--+/g, ", ")
      .replace(/[“”]/g, '"')
      .replace(/[‘’]/g, "'")
      .replace(/([!?]){2,}/g, "$1")
      .trim();

    // If the bubble is mostly ALL-CAPS comic lettering, lowercase it (preserving I/OK/TV/US/UK/etc.)
    // so Edge Natural voices read it smoothly instead of shouting or spelling words.
    const letters = s.match(/[A-Za-z]/g) || [];
    const uppers = s.match(/[A-Z]/g) || [];
    if (letters.length >= 6 && uppers.length / letters.length >= 0.78) {
      const keepUpper = new Set(["I", "OK", "TV", "US", "UK", "ID", "DNA", "FBI", "CIA", "VIP", "AI", "PC"]);
      s = s.toLowerCase().replace(/\b([a-z]+)(?:'([a-z]+))?\b/g, (full, word, suffix) => {
        const up = word.toUpperCase();
        if (keepUpper.has(up)) {
          return suffix ? `${up}'${suffix}` : up;
        }
        return full;
      });
      // Re-capitalize sentence starts & standalone I.
      s = s.replace(/(^|[.!?…]\s+)([a-z])/g, (_, pre, ch) => `${pre}${ch.toUpperCase()}`);
    }

    return s;
  }

  function pickVoiceByPriority(pool, rules, preferDistinctFrom = []) {
    let best = null;
    let bestScore = -1;

    for (const v of pool) {
      const n = v.name.toLowerCase();
      const lang = String(v.lang || "");
      const isNatural = /natural|neural|online/i.test(n);

      let score = 0;
      for (let i = 0; i < rules.length; i += 1) {
        const r = rules[i];
        if (r.pattern.test(n) && (!r.lang || r.lang.test(lang))) {
          score = 1000 - i * 35;
          break;
        }
      }
      if (score === 0 && isNatural) score = 50;
      if (isNatural) score += 250;
      if (/^en-(us|gb)\b/i.test(lang)) score += 10;
      if (preferDistinctFrom.includes(v.name)) score -= 6;

      if (score > bestScore) {
        bestScore = score;
        best = v;
      }
    }
    return best;
  }

  function pickBrowserVoices() {
    const voices = (window.speechSynthesis && window.speechSynthesis.getVoices()) || [];
    const enVoices = voices.filter((v) => /^en\b/i.test(v.lang));
    const pool = enVoices.length > 0 ? enVoices : voices;
    if (pool.length === 0) {
      return { male: null, female: null, boy: null, girl: null, narrator: null };
    }

    const maleRules = [
      { pattern: /\bandrewmultilingual\b/ },
      { pattern: /\bandrew\b/ },
      { pattern: /\bbrianmultilingual\b/ },
      { pattern: /\bbrian\b/ },
      { pattern: /\bguy\b/ },
      { pattern: /\bchristopher\b/ },
      { pattern: /\bdavis\b/ },
      { pattern: /\beric\b/ },
      { pattern: /\bsteffan\b/ },
      { pattern: /\broger\b/ },
      { pattern: /\bmark\b/ },
      { pattern: /\bdavid\b/ },
      { pattern: /\bdaniel\b/ },
      { pattern: /\bgeorge\b/ },
      { pattern: /\bmale\b/ }
    ];

    const femaleRules = [
      { pattern: /\bavamultilingual\b/ },
      { pattern: /\bava\b/ },
      { pattern: /\baria\b/ },
      { pattern: /\bjenny\b/ },
      { pattern: /\bemma\b/ },
      { pattern: /\bmichelle\b/ },
      { pattern: /\bsonia\b/ },
      { pattern: /\blibby\b/ },
      { pattern: /\bzira\b/ },
      { pattern: /\bsamantha\b/ },
      { pattern: /\bkaren\b/ },
      { pattern: /\bfemale\b/ }
    ];

    const narratorRules = [
      { pattern: /\bryan\b/, lang: /en-gb/i },
      { pattern: /\bryan\b/ },
      { pattern: /\bchristopher\b/ },
      { pattern: /\bbrianmultilingual\b/ },
      { pattern: /\bbrian\b/ },
      { pattern: /\bgeorge\b/ },
      { pattern: /\bdaniel\b/ },
      { pattern: /\bguy\b/ }
    ];

    const girlRules = [
      { pattern: /\bana\b/ },
      { pattern: /\bemma\b/ },
      { pattern: /\bavamultilingual\b/ },
      { pattern: /\baria\b/ }
    ];

    const male = pickVoiceByPriority(pool, maleRules);
    const female = pickVoiceByPriority(pool, femaleRules, male ? [male.name] : []);
    const narrator = pickVoiceByPriority(pool, narratorRules, male ? [male.name] : []) || male;

    // Only pick a dedicated child voice (Ana) for boy; otherwise fall back to male with higher pitch.
    const anaVoice = pool.find((v) => /\bana\b/i.test(v.name) && /natural|neural|online/i.test(v.name)) ||
      pool.find((v) => /\bana\b/i.test(v.name)) || null;
    const boy = anaVoice || male;

    // Prefer Ana / Emma for girl; otherwise fall back to female with higher pitch.
    const girl = anaVoice || pickVoiceByPriority(pool, girlRules, female ? [female.name] : []) || female;

    const map = { male, female, boy, girl, narrator };
    if (!loggedBrowserVoiceMap) {
      loggedBrowserVoiceMap = true;
      console.info("[MVE:READER] Browser/Edge TTS voices selected:", {
        male: male?.name || "default",
        female: female?.name || "default",
        boy: boy?.name || "default",
        girl: girl?.name || "default",
        narrator: narrator?.name || "default"
      });
    }
    return map;
  }

  function resolveBrowserVoiceConfig(speaker, voiceMap) {
    const s = normalizeSpeaker(speaker);
    const chosenVoice = voiceMap[s] || (s === "female" || s === "girl" ? voiceMap.female : voiceMap.male);
    const nameLower = (chosenVoice?.name || "").toLowerCase();
    const isAna = /\bana\b/.test(nameLower);
    const sharesMale = chosenVoice && voiceMap.male && chosenVoice.name === voiceMap.male.name;
    const sharesFemale = chosenVoice && voiceMap.female && chosenVoice.name === voiceMap.female.name;

    switch (s) {
      case "female":
        return { voice: chosenVoice, pitch: 1.0, rateMult: 1.0 };
      case "girl":
        return {
          voice: chosenVoice,
          pitch: isAna ? 1.06 : sharesFemale ? 1.2 : 1.08,
          rateMult: 1.02
        };
      case "boy":
        return {
          voice: chosenVoice,
          pitch: isAna ? 0.96 : sharesMale ? 1.18 : 1.08,
          rateMult: 1.02
        };
      case "narrator":
        return {
          voice: chosenVoice,
          pitch: sharesMale ? 0.86 : 0.94,
          rateMult: 0.94
        };
      case "male":
      default:
        return { voice: chosenVoice, pitch: 0.98, rateMult: 1.0 };
    }
  }

  function getActiveMediaElement() {
    return isLocalDocMode() ? els.pdfCanvas : els.pageImg;
  }

  const SPEAKER_CYCLE = ["male", "female", "boy", "girl", "narrator"];

  function normalizeSpeaker(raw) {
    const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    return SPEAKER_CYCLE.includes(s) ? s : "male";
  }

  function applyHighlightBox(box, speaker, scheduleItem = null) {
    const isLocalDoc = isLocalDocMode();
    const isLocalTextPdf = state.mode === "pdf" && scheduleItem?.scriptSource === "pdf-local";
    const normalizedSpeaker = normalizeSpeaker(speaker);
    let displayBox;

    if (isLocalTextPdf) {
      // Exact pdf.js text coordinates: keep tight yellow marker.
      displayBox = padBox2d(box, 6, 4);
    } else if (isLocalDoc) {
      // Scanned PDF / CBZ / CBR comic page (Vision box_2d): snap to actual white/cream bubble interior.
      if (scheduleItem && !scheduleItem.snapAttempted) {
        scheduleItem.snapAttempted = true;
        scheduleItem.snappedBox_2d = snapBoxToWhiteBubbleOnCanvas(box, els.pdfCanvas);
      }
      const snapped = scheduleItem ? scheduleItem.snappedBox_2d : snapBoxToWhiteBubbleOnCanvas(box, els.pdfCanvas);
      displayBox = snapped || padBox2d(box, 16, 12);
    } else {
      displayBox = padBox2d(box, 18, 12);
    }

    const [ymin, xmin, ymax, xmax] = displayBox;
    els.bubbleHighlight.style.top = `${ymin / 10}%`;
    els.bubbleHighlight.style.left = `${xmin / 10}%`;
    els.bubbleHighlight.style.height = `${(ymax - ymin) / 10}%`;
    els.bubbleHighlight.style.width = `${(xmax - xmin) / 10}%`;
    els.bubbleHighlight.className = isLocalTextPdf
      ? "rd-bubble-highlight is-pdf-local"
      : `rd-bubble-highlight is-${normalizedSpeaker}`;
    applyZoomToBox(displayBox);
  }

  function renderScheduleItem(item, idx) {
    if (!item) return;
    const speaker = normalizeSpeaker(item.speaker);

    if (state.showSubtitles) {
      els.subSpeaker.textContent = speaker.toUpperCase();
      els.subSpeaker.className = `rd-sub-speaker is-${speaker}`;
      const tailHint = item.tail_points_to ? `Tail: ${item.tail_points_to} — ` : "";
      els.subSpeaker.title = `${tailHint}Click to change speaker (male → female → boy → girl → narrator)`;
      els.subText.textContent = item.text;
      els.subtitlePill.classList.remove("mve-hidden");
    } else {
      hideSubtitle();
    }

    if (item.box_2d) {
      applyHighlightBox(item.box_2d, speaker, item);
    } else {
      hideBubbleHighlight();
    }

    state.lastLineIdx = idx;
  }

  function cycleActiveLineSpeaker() {
    const idx = state.lastLineIdx;
    if (idx < 0 || idx >= state.activeSchedule.length) return;
    const item = state.activeSchedule[idx];
    const currentSpeaker = normalizeSpeaker(item.speaker);
    const nextSpeaker = SPEAKER_CYCLE[(SPEAKER_CYCLE.indexOf(currentSpeaker) + 1) % SPEAKER_CYCLE.length];

    item.speaker = nextSpeaker;
    item.is_narration = nextSpeaker === "narrator";
    renderScheduleItem(item, idx);

    // Persist override inside sessionCache (and pdfScriptCache in PDF mode) — 0 API cost.
    const cacheKey = state.activeAudioUrlKey || state.pages[state.currentPageIndex]?.url;
    const entry = cacheKey ? sessionCache.get(cacheKey) : null;
    if (entry && entry.script && Array.isArray(entry.script.lines)) {
      const targetLine = entry.script.lines[item.lineIndex ?? idx];
      if (targetLine) {
        targetLine.speaker = nextSpeaker;
        targetLine.is_narration = nextSpeaker === "narrator";
      }
      // If a Gemini TTS blob was cached for the old speaker, mark script_only so next replay picks it up.
      if (entry.status === "ready" && entry.audioBlobUrl && entry.audioBlobUrl !== state.activeAudioBlobUrl) {
        revokeBlobUrl(entry.audioBlobUrl);
        entry.audioBlobUrl = null;
        entry.voiceKey = "";
        entry.status = "script_only";
      }
      if (isLocalDocMode()) {
        savePdfScriptsBatch({ [entry.pageIndex]: entry.script });
      }
    }
  }

  function detachAudio() {
    stopBrowserSpeech();
    audioEl.onended = null;
    audioEl.onerror = null;
    audioEl.ontimeupdate = null;
    try {
      audioEl.pause();
      audioEl.currentTime = 0;
    } catch {}
    if (state.activeAudioBlobUrl) {
      let retained = false;
      for (const entry of sessionCache.values()) {
        if (entry.audioBlobUrl === state.activeAudioBlobUrl) {
          retained = true;
          break;
        }
      }
      if (!retained) revokeBlobUrl(state.activeAudioBlobUrl);
      state.activeAudioBlobUrl = null;
    }
    audioEl.removeAttribute("src");
    state.activeAudioUrlKey = null;
    state.isPlaying = false;
    state.isPaused = false;
    state.activeSchedule = [];
    state.lastLineIdx = -1;
    hideBubbleHighlight();
    hideSubtitle();
  }

  function estimateSpokenDurationWeight(line) {
    const raw = typeof line?.text === "string" ? line.text.trim() : "";
    if (!raw) return 4;

    // Expand digits and short acronyms slightly because they take longer to speak than raw char count.
    const digitCount = (raw.match(/\d/g) || []).length;
    const ellipsisCount = (raw.match(/\.{3}|…/g) || []).length;
    const sentencePauseCount = (raw.match(/[.!?]+/g) || []).length;
    const clausePauseCount = (raw.match(/[,;:—–]+/g) || []).length;

    const baseChars = Math.max(4, raw.length);
    let weight = baseChars + 4; // small flat overhead so short lines don't steal time from long sentences
    weight += digitCount * 2.5;
    weight += ellipsisCount * 6;
    weight += sentencePauseCount * 4;
    weight += clausePauseCount * 2.5;

    const style = typeof line?.style === "string" ? line.style.toLowerCase() : "";
    const speaker = normalizeSpeaker(line?.speaker);
    if (speaker === "narrator" || /whisper|sad|calm|slow|somber/.test(style)) {
      weight *= 1.1;
    } else if (/excited|shouting|angry|panicked|fast|urgent/.test(style)) {
      weight *= 0.92;
    }

    return Math.max(6, weight);
  }

  function buildLineSchedule(script) {
    const lines = Array.isArray(script?.lines) ? script.lines : [];
    if (lines.length === 0) return [];
    const weights = lines.map(estimateSpokenDurationWeight);
    const total = weights.reduce((s, w) => s + w, 0) || 1;
    let cursor = 0;
    const scriptSource = script?.scriptSource || null;
    return lines.map((line, i) => {
      const startRatio = cursor / total;
      cursor += weights[i];
      const endRatio = cursor / total;
      return {
        speaker: normalizeSpeaker(line.speaker),
        style: typeof line.style === "string" ? line.style : "neutral",
        text: line.text,
        tail_points_to: typeof line.tail_points_to === "string" ? line.tail_points_to : "",
        is_narration: Boolean(line.is_narration) || normalizeSpeaker(line.speaker) === "narrator",
        lineIndex: i,
        box_2d: Array.isArray(line.box_2d) && line.box_2d.length === 4 ? line.box_2d : null,
        scriptSource,
        snapAttempted: false,
        snappedBox_2d: null,
        startRatio,
        endRatio
      };
    });
  }

  function parsePcm16WavEnvelope(arrayBuffer, frameMs = 20) {
    const view = new DataView(arrayBuffer);
    if (view.byteLength < 44) return null;
    // "RIFF" ... "WAVE"
    if (view.getUint32(0, false) !== 0x52494646 || view.getUint32(8, false) !== 0x57415645) {
      return null;
    }

    let offset = 12;
    let audioFormat = 0;
    let numChannels = 0;
    let sampleRate = 0;
    let bitsPerSample = 0;
    let dataOffset = 0;
    let dataSize = 0;

    while (offset + 8 <= view.byteLength) {
      const chunkId = view.getUint32(offset, false);
      const chunkSize = view.getUint32(offset + 4, true);
      const bodyStart = offset + 8;
      if (chunkId === 0x666d7420 && chunkSize >= 16 && bodyStart + 16 <= view.byteLength) {
        // "fmt "
        audioFormat = view.getUint16(bodyStart, true);
        numChannels = view.getUint16(bodyStart + 2, true);
        sampleRate = view.getUint32(bodyStart + 4, true);
        bitsPerSample = view.getUint16(bodyStart + 14, true);
      } else if (chunkId === 0x64617461) {
        // "data"
        dataOffset = bodyStart;
        dataSize = Math.min(chunkSize, view.byteLength - bodyStart);
        break;
      }
      offset = bodyStart + chunkSize + (chunkSize & 1);
    }

    if (audioFormat !== 1 || bitsPerSample !== 16 || numChannels < 1 || sampleRate < 4000 || dataSize < 2) {
      return null;
    }

    const bytesPerSampleFrame = numChannels * 2;
    const totalSamples = Math.floor(dataSize / bytesPerSampleFrame);
    const totalDurationSec = totalSamples / sampleRate;
    const samplesPerEnvFrame = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
    const frameCount = Math.floor(totalSamples / samplesPerEnvFrame);
    if (frameCount < 10) return null;

    const rms = new Float32Array(frameCount);
    const stride = numChannels;
    for (let f = 0; f < frameCount; f += 1) {
      const startSample = f * samplesPerEnvFrame;
      let sumSq = 0;
      let count = 0;
      // Downsample slightly inside very long frames for speed while staying accurate.
      const step = samplesPerEnvFrame > 640 ? 2 : 1;
      for (let s = 0; s < samplesPerEnvFrame; s += step) {
        const byteIdx = dataOffset + (startSample + s) * bytesPerSampleFrame;
        let sampleSum = 0;
        for (let c = 0; c < stride; c += 1) {
          sampleSum += view.getInt16(byteIdx + c * 2, true) / 32768;
        }
        const v = sampleSum / stride;
        sumSq += v * v;
        count += 1;
      }
      rms[f] = count > 0 ? Math.sqrt(sumSq / count) : 0;
    }

    return { rms, frameSec: samplesPerEnvFrame / sampleRate, totalDurationSec };
  }

  function findWavSilenceGaps(env) {
    const { rms, frameSec, totalDurationSec } = env;
    const n = rms.length;
    if (n < 10) return null;

    // Determine adaptive noise floor from non-zero RMS distribution.
    const sorted = Array.from(rms).sort((a, b) => a - b);
    const peak = sorted[Math.min(n - 1, Math.floor(n * 0.96))] || 0;
    if (peak < 0.005) return null;
    const floor = sorted[Math.floor(n * 0.1)] || 0;
    const threshold = Math.max(0.008, Math.min(peak * 0.22, floor + (peak - floor) * 0.13));

    let firstActive = 0;
    while (firstActive < n && rms[firstActive] < threshold) firstActive += 1;
    let lastActive = n - 1;
    while (lastActive > firstActive && rms[lastActive] < threshold) lastActive -= 1;
    if (lastActive - firstActive < 5) return null;

    // Collect contiguous silent runs >= 160ms between first and last active speech.
    const minGapFrames = Math.max(4, Math.round(0.16 / frameSec));
    const gaps = [];
    let i = firstActive;
    while (i <= lastActive) {
      if (rms[i] < threshold) {
        const start = i;
        while (i <= lastActive && rms[i] < threshold) i += 1;
        const len = i - start;
        if (len >= minGapFrames) {
          gaps.push({
            centerSec: ((start + i) * 0.5) * frameSec,
            durationSec: len * frameSec
          });
        }
      } else {
        i += 1;
      }
    }

    return {
      gaps,
      firstSpeechSec: firstActive * frameSec,
      lastSpeechSec: (lastActive + 1) * frameSec,
      totalDurationSec
    };
  }

  async function alignScheduleWithWavSilence(schedule, audioBlobUrl, cacheEntry = null) {
    if (!Array.isArray(schedule) || schedule.length < 2 || !audioBlobUrl) return false;

    // Reuse cached ratios when replaying a page.
    if (cacheEntry && Array.isArray(cacheEntry.alignedRatios) && cacheEntry.alignedRatios.length === schedule.length) {
      for (let i = 0; i < schedule.length; i += 1) {
        schedule[i].startRatio = cacheEntry.alignedRatios[i][0];
        schedule[i].endRatio = cacheEntry.alignedRatios[i][1];
      }
      return true;
    }

    try {
      const resp = await fetch(audioBlobUrl);
      const buf = await resp.arrayBuffer();
      const env = parsePcm16WavEnvelope(buf, 20);
      if (!env) return false;

      const info = findWavSilenceGaps(env);
      if (!info || info.gaps.length === 0) return false;

      const { gaps, firstSpeechSec, lastSpeechSec, totalDurationSec } = info;
      const speechSpan = Math.max(0.5, lastSpeechSec - firstSpeechSec);
      const numLines = schedule.length;
      const numBounds = numLines - 1;

      // Compute expected cumulative boundary times inside [firstSpeechSec, lastSpeechSec].
      const expectedSec = [];
      for (let i = 0; i < numBounds; i += 1) {
        expectedSec.push(firstSpeechSec + schedule[i].endRatio * speechSpan);
      }

      const m = gaps.length;
      let chosenTimes = null;

      if (m >= numBounds) {
        // Dynamic Programming: assign strictly increasing silence gaps to line boundaries.
        // Cost = squared timing drift (normalized to speechSpan) minus bonus for longer pauses.
        const avgLineSec = speechSpan / numLines;
        const INF = 1e12;
        const dp = Array.from({ length: numBounds }, () => new Float64Array(m).fill(INF));
        const prev = Array.from({ length: numBounds }, () => new Int16Array(m).fill(-1));

        const pauseBonus = (dur) => Math.min(0.9, dur * 1.4);
        const driftCost = (gapSec, targetSec) => {
          const d = (gapSec - targetSec) / Math.max(0.8, avgLineSec);
          return d * d;
        };

        for (let j = 0; j < m - (numBounds - 1); j += 1) {
          dp[0][j] = driftCost(gaps[j].centerSec, expectedSec[0]) - pauseBonus(gaps[j].durationSec);
        }

        for (let i = 1; i < numBounds; i += 1) {
          const minJ = i;
          const maxJ = m - (numBounds - i);
          const expectedDur = expectedSec[i] - expectedSec[i - 1];
          for (let j = minJ; j <= maxJ; j += 1) {
            const c = driftCost(gaps[j].centerSec, expectedSec[i]) - pauseBonus(gaps[j].durationSec);
            let bestCost = INF;
            let bestK = -1;
            for (let k = i - 1; k < j; k += 1) {
              const segDur = gaps[j].centerSec - gaps[k].centerSec;
              const segRatio = segDur / Math.max(0.4, expectedDur);
              // Penalize unrealistically tiny or huge segments relative to expected spoken length.
              const segPenalty =
                segRatio < 0.35 || segRatio > 2.8 ? 1.8 : 0.35 * Math.pow(Math.log(Math.max(0.1, segRatio)), 2);
              const total = dp[i - 1][k] + c + segPenalty;
              if (total < bestCost) {
                bestCost = total;
                bestK = k;
              }
            }
            dp[i][j] = bestCost;
            prev[i][j] = bestK;
          }
        }

        let bestEnd = numBounds - 1;
        for (let j = numBounds; j < m; j += 1) {
          if (dp[numBounds - 1][j] < dp[numBounds - 1][bestEnd]) bestEnd = j;
        }

        const picked = new Array(numBounds);
        let cur = bestEnd;
        for (let i = numBounds - 1; i >= 0; i -= 1) {
          if (cur < 0) return false;
          picked[i] = gaps[cur].centerSec;
          cur = prev[i][cur];
        }
        chosenTimes = picked;
      } else {
        // Fewer clear pauses than lines: snap only high-confidence nearby pauses as anchors.
        chosenTimes = expectedSec.slice();
        const maxSnapDist = Math.min(1.4, (speechSpan / numLines) * 0.55);
        for (let i = 0; i < numBounds; i += 1) {
          let bestGap = null;
          let bestDist = maxSnapDist;
          for (const g of gaps) {
            const dist = Math.abs(g.centerSec - expectedSec[i]);
            if (dist < bestDist) {
              bestDist = dist;
              bestGap = g;
            }
          }
          if (bestGap) {
            const prevBound = i > 0 ? chosenTimes[i - 1] + 0.15 : firstSpeechSec + 0.15;
            const nextBound = i < numBounds - 1 ? expectedSec[i + 1] - 0.15 : lastSpeechSec - 0.15;
            if (bestGap.centerSec > prevBound && bestGap.centerSec < nextBound) {
              chosenTimes[i] = bestGap.centerSec;
            }
          }
        }
      }

      // Apply monotonic normalized ratios across [0, 1].
      const ratios = [];
      for (let i = 0; i < numLines; i += 1) {
        const startRatio = i === 0 ? 0 : Math.min(0.999, Math.max(0, chosenTimes[i - 1] / totalDurationSec));
        const endRatio =
          i === numLines - 1 ? 1 : Math.min(1, Math.max(startRatio + 0.001, chosenTimes[i] / totalDurationSec));
        schedule[i].startRatio = startRatio;
        schedule[i].endRatio = endRatio;
        ratios.push([startRatio, endRatio]);
      }

      if (cacheEntry) cacheEntry.alignedRatios = ratios;
      return true;
    } catch {
      return false;
    }
  }

  function padBox2d(box, padX = 18, padY = 12) {
    // Expand normalized 0-1000 bubble boxes gently so Flash-Lite boxes never clip outer letters.
    const ymin = Math.max(0, box[0] - padY);
    const xmin = Math.max(0, box[1] - padX);
    const ymax = Math.min(1000, box[2] + padY);
    const xmax = Math.min(1000, box[3] + padX);
    return [ymin, xmin, ymax, xmax];
  }

  function snapBoxToWhiteBubbleOnCanvas(box, canvas) {
    if (!Array.isArray(box) || box.length !== 4 || !canvas) return null;
    const canvasW = canvas.width;
    const canvasH = canvas.height;
    if (canvasW < 100 || canvasH < 100) return null;

    const bx0 = Math.max(0, Math.min(canvasW - 1, (box[1] / 1000) * canvasW));
    const by0 = Math.max(0, Math.min(canvasH - 1, (box[0] / 1000) * canvasH));
    const bx1 = Math.max(bx0 + 1, Math.min(canvasW - 1, (box[3] / 1000) * canvasW));
    const by1 = Math.max(by0 + 1, Math.min(canvasH - 1, (box[2] / 1000) * canvasH));
    const boxW = bx1 - bx0;
    const boxH = by1 - by0;
    const origArea = boxW * boxH;
    if (origArea < 40) return null;

    const marginX = Math.max(boxW * 0.65, canvasW * 0.045);
    const marginY = Math.max(boxH * 0.65, canvasH * 0.045);
    const roiX0 = Math.max(0, Math.floor(bx0 - marginX));
    const roiY0 = Math.max(0, Math.floor(by0 - marginY));
    const roiX1 = Math.min(canvasW - 1, Math.ceil(bx1 + marginX));
    const roiY1 = Math.min(canvasH - 1, Math.ceil(by1 + marginY));
    const roiW = roiX1 - roiX0 + 1;
    const roiH = roiY1 - roiY0 + 1;
    if (roiW < 6 || roiH < 6) return null;

    let imgData;
    try {
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      imgData = ctx.getImageData(roiX0, roiY0, roiW, roiH);
    } catch {
      return null;
    }

    const data = imgData.data;
    // Keep grid <= ~45k pixels so 4-neighbor BFS completes in < 5ms while keeping step=1 on most bubbles.
    const step = Math.max(1, Math.ceil(Math.sqrt((roiW * roiH) / 45000)));
    const gw = Math.ceil(roiW / step);
    const gh = Math.ceil(roiH / step);
    const gridSize = gw * gh;

    function isBubblePixel(gx, gy) {
      const px = Math.min(roiW - 1, gx * step);
      const py = Math.min(roiH - 1, gy * step);
      const i = (py * roiW + px) * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
      // Matches white, off-white, cream, and pale yellow comic narration boxes.
      return lum >= 190 && maxC - minC <= 72;
    }

    function toGx(canvasX) {
      return Math.max(0, Math.min(gw - 1, Math.round((canvasX - roiX0) / step)));
    }
    function toGy(canvasY) {
      return Math.max(0, Math.min(gh - 1, Math.round((canvasY - roiY0) / step)));
    }

    // Pick seed starting from center of Gemini's box, falling back to an inner 3x3 ring.
    const cx = (bx0 + bx1) / 2;
    const cy = (by0 + by1) / 2;
    const seedCandidates = [
      [cx, cy],
      [cx - boxW * 0.2, cy],
      [cx + boxW * 0.2, cy],
      [cx, cy - boxH * 0.2],
      [cx, cy + boxH * 0.2],
      [cx - boxW * 0.2, cy - boxH * 0.2],
      [cx + boxW * 0.2, cy - boxH * 0.2],
      [cx - boxW * 0.2, cy + boxH * 0.2],
      [cx + boxW * 0.2, cy + boxH * 0.2]
    ];

    let seedIdx = -1;
    for (const [sx, sy] of seedCandidates) {
      const gx = toGx(sx);
      const gy = toGy(sy);
      if (isBubblePixel(gx, gy)) {
        seedIdx = gy * gw + gx;
        break;
      }
    }

    // Coarse fallback scan inside Gemini's inner 80% box if center fell onto dark ink/hair.
    if (seedIdx === -1) {
      const xStart = toGx(bx0 + boxW * 0.1);
      const xEnd = toGx(bx1 - boxW * 0.1);
      const yStart = toGy(by0 + boxH * 0.1);
      const yEnd = toGy(by1 - boxH * 0.1);
      const stride = Math.max(1, Math.floor(Math.min(xEnd - xStart, yEnd - yStart) / 6));
      for (let gy = yStart; gy <= yEnd && seedIdx === -1; gy += stride) {
        for (let gx = xStart; gx <= xEnd; gx += stride) {
          if (isBubblePixel(gx, gy)) {
            seedIdx = gy * gw + gx;
            break;
          }
        }
      }
    }

    if (seedIdx === -1) return null;

    const visited = new Uint8Array(gridSize);
    const queue = new Int32Array(gridSize);
    let head = 0;
    let tail = 0;
    visited[seedIdx] = 1;
    queue[tail++] = seedIdx;

    let minGx = seedIdx % gw;
    let maxGx = minGx;
    let minGy = (seedIdx / gw) | 0;
    let maxGy = minGy;
    let count = 0;
    const maxPixels = Math.floor(gridSize * 0.72);

    while (head < tail) {
      const idx = queue[head++];
      count += 1;
      if (count > maxPixels) return null;

      const gx = idx % gw;
      const gy = (idx / gw) | 0;
      if (gx < minGx) minGx = gx;
      if (gx > maxGx) maxGx = gx;
      if (gy < minGy) minGy = gy;
      if (gy > maxGy) maxGy = gy;

      if (gx > 0) {
        const n = idx - 1;
        if (!visited[n] && isBubblePixel(gx - 1, gy)) {
          visited[n] = 1;
          queue[tail++] = n;
        }
      }
      if (gx + 1 < gw) {
        const n = idx + 1;
        if (!visited[n] && isBubblePixel(gx + 1, gy)) {
          visited[n] = 1;
          queue[tail++] = n;
        }
      }
      if (gy > 0) {
        const n = idx - gw;
        if (!visited[n] && isBubblePixel(gx, gy - 1)) {
          visited[n] = 1;
          queue[tail++] = n;
        }
      }
      if (gy + 1 < gh) {
        const n = idx + gw;
        if (!visited[n] && isBubblePixel(gx, gy + 1)) {
          visited[n] = 1;
          queue[tail++] = n;
        }
      }
    }

    // Reject leaks that touch too many ROI borders.
    let edgesTouched = 0;
    if (minGx === 0) edgesTouched += 1;
    if (maxGx === gw - 1) edgesTouched += 1;
    if (minGy === 0) edgesTouched += 1;
    if (maxGy === gh - 1) edgesTouched += 1;

    const sx0 = roiX0 + minGx * step;
    const sy0 = roiY0 + minGy * step;
    const sx1 = Math.min(roiX1, roiX0 + maxGx * step);
    const sy1 = Math.min(roiY1, roiY0 + maxGy * step);
    const snappedArea = Math.max(1, (sx1 - sx0) * (sy1 - sy0));

    if (edgesTouched >= 3) return null;
    if (edgesTouched >= 2 && snappedArea > origArea * 2.5) return null;
    if (snappedArea > origArea * 4.5 || snappedArea < origArea * 0.35) return null;

    // Require meaningful overlap with Gemini's original box so we never snap to a neighboring bubble.
    const interX0 = Math.max(bx0, sx0);
    const interY0 = Math.max(by0, sy0);
    const interX1 = Math.min(bx1, sx1);
    const interY1 = Math.min(by1, sy1);
    if (interX1 <= interX0 || interY1 <= interY0) return null;
    const interArea = (interX1 - interX0) * (interY1 - interY0);
    if (interArea < Math.min(origArea, snappedArea) * 0.2) return null;

    const norm = [
      (sy0 / canvasH) * 1000,
      (sx0 / canvasW) * 1000,
      (sy1 / canvasH) * 1000,
      (sx1 / canvasW) * 1000
    ];
    return padBox2d(norm, 8, 6);
  }

  function applyZoomToBox(box) {
    if (!state.zoomToBubble || !box) {
      resetZoom();
      return;
    }

    const mediaEl = getActiveMediaElement();
    const frameW = mediaEl.offsetWidth || 0;
    const frameH = mediaEl.offsetHeight || 0;
    const vpW = els.viewport.clientWidth || 0;
    const vpH = els.viewport.clientHeight || 0;
    if (frameW <= 0 || frameH <= 0 || vpW <= 0 || vpH <= 0) {
      resetZoom();
      return;
    }

    const [ymin, xmin, ymax, xmax] = box;
    const bw = Math.max(0.02, (xmax - xmin) / 1000);
    const bh = Math.max(0.02, (ymax - ymin) / 1000);
    const cx = (xmin + xmax) / 2000;
    const cy = (ymin + ymax) / 2000;

    const isPdf = state.mode === "pdf";
    const maxScale = isPdf ? LIMITS.PDF_MAX_ZOOM_SCALE : LIMITS.MAX_ZOOM_SCALE;
    const padFactor = isPdf ? 1.55 : 2.6;
    const rawScale = Math.min(
      vpW / (frameW * bw * padFactor),
      vpH / (frameH * bh * padFactor)
    );
    const scale = Math.min(maxScale, Math.max(isPdf ? 1.1 : 1.15, rawScale));

    // Pixel-accurate shift of the image/canvas frame, clamped strictly so portrait pages stay
    // centered horizontally when narrower than the viewport (no giant black side voids).
    const scaledW = frameW * scale;
    const scaledH = frameH * scale;
    const maxTx = scaledW > vpW ? (scaledW - vpW) / 2 : 0;
    const maxTy = scaledH > vpH ? (scaledH - vpH) / 2 : 0;

    const desiredTx = (0.5 - cx) * scaledW;
    const desiredTy = (0.5 - cy) * scaledH;
    const tx = Math.max(-maxTx, Math.min(maxTx, desiredTx));
    const ty = Math.max(-maxTy, Math.min(maxTy, desiredTy));

    els.zoomLayer.style.transform = `translate(${tx.toFixed(1)}px, ${ty.toFixed(1)}px) scale(${scale.toFixed(3)})`;
  }

  function updateHighlightAndSubtitle() {
    if (state.activeSchedule.length === 0 || (!state.isPlaying && !state.isPaused)) {
      hideBubbleHighlight();
      hideSubtitle();
      return;
    }

    const duration = audioEl.duration;
    let idx = 0;
    if (Number.isFinite(duration) && duration > 0) {
      const ratio = Math.min(0.9999, Math.max(0, audioEl.currentTime / duration));
      for (let i = 0; i < state.activeSchedule.length; i += 1) {
        if (ratio >= state.activeSchedule[i].startRatio && ratio <= state.activeSchedule[i].endRatio) {
          idx = i;
          break;
        }
      }
    }

    const item = state.activeSchedule[idx];
    if (!item) return;
    renderScheduleItem(item, idx);
  }

  function renderControls() {
    const total = state.pages.length;
    const hasPages = total > 0;
    els.prevBtn.disabled = !hasPages || state.currentPageIndex <= 0;
    els.nextBtn.disabled = !hasPages || state.currentPageIndex >= total - 1;
    els.pageSelect.disabled = !hasPages;
    if (hasPages && String(els.pageSelect.value) !== String(state.currentPageIndex)) {
      els.pageSelect.value = String(state.currentPageIndex);
    }

    els.playBtn.disabled = !hasPages || state.isLoading;
    if (state.isLoading) {
      els.playBtn.textContent = "Loading…";
    } else if (state.isPlaying) {
      els.playBtn.textContent = "⏸ Pause";
    } else if (state.isPaused && (state.activeAudioBlobUrl || state.usingBrowserSpeech)) {
      els.playBtn.textContent = "▶ Resume";
    } else {
      els.playBtn.textContent = "▶ Play";
    }
    els.playBtn.classList.toggle("is-playing", state.isPlaying);
    els.stopBtn.disabled = !state.isLoading && !state.isPlaying && !state.isPaused && !state.activeAudioBlobUrl && !state.usingBrowserSpeech;

    const isRtl = state.readingOrder === READING_ORDERS.RTL;
    els.dirBtn.textContent = isRtl ? "RTL" : "LTR";
    els.dirBtn.classList.toggle("is-ltr", !isRtl);
    els.speedSelect.value = String(state.playbackRate);

    els.zoomBtn.textContent = state.zoomToBubble ? "Zoom: ON" : "Zoom: OFF";
    els.zoomBtn.setAttribute("aria-pressed", state.zoomToBubble ? "true" : "false");
    els.zoomBtn.classList.toggle("is-on", state.zoomToBubble);

    els.subBtn.setAttribute("aria-pressed", state.showSubtitles ? "true" : "false");
    els.subBtn.classList.toggle("is-on", state.showSubtitles);

    els.chapterEnd.classList.toggle("mve-hidden", !state.endOfChapter);
    els.nextChapterBtn.classList.toggle("mve-hidden", !state.nextChapterUrl);

    if (activePrefetch && !activePrefetch.cancelled) {
      els.pfTag.textContent = `PF p.${activePrefetch.pageIndex + 1}…`;
    } else {
      const nextIdx = state.currentPageIndex + 1;
      const nextPage = state.pages[nextIdx];
      const nextCached = nextPage ? sessionCache.get(nextPage.url) : null;
      if (nextCached && nextCached.status === "ready" && nextCached.voiceKey === currentVoiceKey()) {
        els.pfTag.textContent = `PF p.${nextIdx + 1} ✓`;
      } else {
        els.pfTag.textContent = "";
      }
    }
  }

  function displayPageImage(index) {
    const page = state.pages[index];
    if (!page) return;
    hideBubbleHighlight();
    if (state.mode === "pdf") {
      els.pageImg.hidden = true;
      els.pdfCanvas.hidden = false;
      renderPdfPageToCanvas(index + 1).catch((err) => {
        setStatus(`PDF render error: ${err?.message || String(err)}`, "error");
      });
      return;
    }
    if (state.mode === "comic") {
      els.pageImg.hidden = true;
      els.pdfCanvas.hidden = false;
      renderComicPageToCanvas(index + 1).catch((err) => {
        setStatus(`Comic render error: ${err?.message || String(err)}`, "error");
      });
      return;
    }
    els.pageImg.hidden = false;
    els.pdfCanvas.hidden = true;
    const cached = sessionCache.get(page.url);
    els.pageImg.onerror = async () => {
      // Fallback via CORS-safe background worker fetch if direct CDN display is blocked.
      if (els.pageImg.dataset.fallbackTried === page.url) return;
      els.pageImg.dataset.fallbackTried = page.url;
      const res = await chrome.runtime.sendMessage({
        type: MSG.FETCH_IMAGE_BASE64,
        payload: { imageUrl: page.url }
      }).catch(() => null);
      if (res && res.ok && res.data && state.pages[state.currentPageIndex]?.url === page.url) {
        const blobUrl = base64ToBlobUrl(res.data.base64, res.data.mimeType);
        els.pageImg.src = blobUrl;
      }
    };
    els.pageImg.dataset.fallbackTried = "";
    els.pageImg.src = (cached && cached.imageBlobUrl) ? cached.imageBlobUrl : page.url;
  }

  function destroyPdfDoc() {
    if (pdfRenderTask) {
      try {
        pdfRenderTask.cancel();
      } catch {}
      pdfRenderTask = null;
    }
    if (pdfDoc) {
      try {
        pdfDoc.destroy();
      } catch {}
      pdfDoc = null;
    }
    if (comicArchive) {
      try {
        comicArchive.destroy();
      } catch {}
      comicArchive = null;
    }
    pdfHeaderFooterSeen.clear();
    state.renderedPdfPageNum = 0;
  }

  async function renderComicPageToCanvas(pageNum) {
    if (!comicArchive) return null;
    const run = pdfRenderChain.catch(() => {}).then(async () => {
      if (!comicArchive) return null;
      const blob = await comicArchive.getPageBlob(pageNum - 1);
      const bitmap = await createImageBitmap(blob);
      try {
        const targetW = Math.min(1400, Math.max(820, bitmap.width));
        const scale = Math.min(1, targetW / Math.max(1, bitmap.width));
        els.pdfCanvas.width = Math.round(bitmap.width * scale);
        els.pdfCanvas.height = Math.round(bitmap.height * scale);
        const ctx = els.pdfCanvas.getContext("2d");
        ctx.drawImage(bitmap, 0, 0, els.pdfCanvas.width, els.pdfCanvas.height);
        state.renderedPdfPageNum = pageNum;
        return { width: els.pdfCanvas.width, height: els.pdfCanvas.height };
      } finally {
        if (typeof bitmap.close === "function") bitmap.close();
      }
    });
    pdfRenderChain = run;
    return run;
  }

  async function comicBlobToJpegBase64(blob, maxWidth = 896, quality = 0.72) {
    const bitmap = await createImageBitmap(blob);
    try {
      const ratio = bitmap.width > maxWidth ? maxWidth / Math.max(1, bitmap.width) : 1;
      const off = document.createElement("canvas");
      off.width = Math.round(bitmap.width * ratio);
      off.height = Math.round(bitmap.height * ratio);
      const ctx = off.getContext("2d");
      ctx.drawImage(bitmap, 0, 0, off.width, off.height);
      const b64 = off.toDataURL("image/jpeg", quality).split(",")[1] || "";
      off.width = 0;
      off.height = 0;
      return b64;
    } finally {
      if (typeof bitmap.close === "function") bitmap.close();
    }
  }

  async function openLocalComicArchive(file) {
    if (!file) return;
    if (!globalThis.MveComicArchive) {
      setStatus("Comic archive helper failed to load.", "error");
      return;
    }

    state.activeRunId += 1;
    clearEmptySkipTimer();
    clearAutoNextChapterTimer();
    cancelActiveRequest();
    cancelActivePrefetch();
    detachAudio();
    clearSessionCache();
    destroyPdfDoc();

    setStatus(`Opening ${file.name}…`, "loading");
    let archive;
    try {
      archive = await globalThis.MveComicArchive.openComicArchive(file, (msg) => {
        setStatus(msg, "loading");
      });
    } catch (err) {
      setStatus(`Failed opening comic: ${err?.message || String(err)}`, "error");
      return;
    }

    comicArchive = archive;
    state.mode = "comic";
    state.pdfName = file.name.replace(/\.(cbr|cbz|rar|zip)$/i, "");
    state.pdfId = `${archive.format}:${file.name}:${file.size}:${archive.pageCount}`;
    state.pdfNumPages = archive.pageCount;
    state.renderedPdfPageNum = 0;
    await loadPdfScriptCache();
    state.chapterUrl = "";
    state.chapterTitle = state.pdfName;
    state.nextChapterUrl = "";
    state.readingOrder = READING_ORDERS.LTR;
    state.showSubtitles = state.savedMangaSubtitles;
    state.pages = archive.pages.map((p, idx) => ({
      pageIndex: idx,
      url: `${archive.format}:${state.pdfName}#page=${idx + 1}`,
      name: p.name
    }));
    state.currentPageIndex = 0;
    state.endOfChapter = false;

    const label = archive.format.toUpperCase();
    els.chapterTitle.textContent = `${label} · ${state.pdfName}`;
    els.urlInput.value = "";
    els.pageSelect.innerHTML = "";
    state.pages.forEach((_, idx) => {
      const opt = document.createElement("option");
      opt.value = String(idx);
      opt.textContent = `${idx + 1}/${state.pages.length}`;
      els.pageSelect.appendChild(opt);
    });

    els.emptyState.hidden = true;
    els.viewport.hidden = false;
    els.pageImg.hidden = true;
    els.pdfCanvas.hidden = false;

    await renderComicPageToCanvas(1);
    setStatus(`${label} loaded · ${archive.pageCount} pages (3-page Vision batch + local cache)`);
    renderControls();
  }

  async function openLocalFile(file) {
    if (!file) return;
    if (globalThis.MveComicArchive && typeof globalThis.MveComicArchive.detectArchiveType === "function") {
      try {
        const kind = await globalThis.MveComicArchive.detectArchiveType(file);
        if (kind === "zip" || kind === "rar") {
          await openLocalComicArchive(file);
          return;
        }
        if (kind === "pdf") {
          await openLocalPdfFile(file);
          return;
        }
      } catch (err) {
        setStatus(`Could not inspect file: ${err?.message || String(err)}`, "error");
        return;
      }
    }
    await openLocalPdfFile(file);
  }

  function makePdfCacheKey(pageIndex) {
    if (!state.pdfId) return "";
    return `${state.pdfId}|${state.readingOrder}|p${pageIndex}`;
  }

  async function loadPdfScriptCache() {
    try {
      const stored = await chrome.storage.local.get([STORAGE_KEYS.PDF_SCRIPT_CACHE]);
      const raw = stored?.[STORAGE_KEYS.PDF_SCRIPT_CACHE];
      pdfScriptCache = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    } catch {
      pdfScriptCache = {};
    }
  }

  function getCachedPdfScript(pageIndex) {
    const key = makePdfCacheKey(pageIndex);
    if (!key) return null;
    const entry = pdfScriptCache[key];
    if (!entry || !entry.script) return null;
    entry.lastUsedAt = Date.now();
    return entry.script;
  }

  async function savePdfScriptsBatch(entriesByPageIndex) {
    if (!state.pdfId || !entriesByPageIndex) return;
    const now = Date.now();
    let changed = false;
    for (const [idxStr, script] of Object.entries(entriesByPageIndex)) {
      const idx = Number(idxStr);
      if (!Number.isInteger(idx) || !script) continue;
      const key = makePdfCacheKey(idx);
      if (!key) continue;
      pdfScriptCache[key] = { script, lastUsedAt: now };
      changed = true;
    }
    if (!changed) return;

    const maxPages = LIMITS.MAX_PERSISTENT_SCRIPT_CACHE_PAGES || 500;
    const keys = Object.keys(pdfScriptCache);
    if (keys.length > maxPages) {
      keys.sort((a, b) => (pdfScriptCache[a]?.lastUsedAt || 0) - (pdfScriptCache[b]?.lastUsedAt || 0));
      const toRemove = keys.length - maxPages;
      for (let i = 0; i < toRemove; i += 1) {
        delete pdfScriptCache[keys[i]];
      }
    }

    try {
      await chrome.storage.local.set({ [STORAGE_KEYS.PDF_SCRIPT_CACHE]: pdfScriptCache });
    } catch (err) {
      console.warn("[MVE:READER] Could not persist PDF script cache:", err?.message || err);
    }
  }

  async function isPdfPageScanned(pageNum) {
    if (!pdfDoc) return false;
    try {
      const p = await pdfDoc.getPage(pageNum);
      const tc = await p.getTextContent();
      const text = (tc?.items || []).map((it) => (typeof it.str === "string" ? it.str : "")).join(" ");
      const alphaCount = (text.match(/[a-z0-9]/gi) || []).length;
      return alphaCount < LIMITS.PDF_MIN_TEXT_CHARS;
    } catch {
      return false;
    }
  }

  async function renderPdfPageToJpegBase64(pageNum, maxWidth = 896, quality = 0.72) {
    if (!pdfDoc) return null;
    const p = await pdfDoc.getPage(pageNum);
    const baseVp = p.getViewport({ scale: 1 });
    const scale = Math.min(2.0, maxWidth / Math.max(1, baseVp.width));
    const vp = p.getViewport({ scale });

    const offscreen = document.createElement("canvas");
    offscreen.width = Math.round(vp.width);
    offscreen.height = Math.round(vp.height);
    const ctx = offscreen.getContext("2d");
    await p.render({ canvasContext: ctx, viewport: vp }).promise;

    const dataUrl = offscreen.toDataURL("image/jpeg", quality);
    offscreen.width = 0;
    offscreen.height = 0;
    return dataUrl.split(",")[1] || "";
  }

  function canvasToJpegBase64(canvas, maxWidth = 896, quality = 0.72) {
    if (!canvas) return "";
    if (canvas.width <= maxWidth) {
      return canvas.toDataURL("image/jpeg", quality).split(",")[1] || "";
    }
    const ratio = maxWidth / Math.max(1, canvas.width);
    const tmp = document.createElement("canvas");
    tmp.width = Math.round(canvas.width * ratio);
    tmp.height = Math.round(canvas.height * ratio);
    const ctx = tmp.getContext("2d");
    ctx.drawImage(canvas, 0, 0, tmp.width, tmp.height);
    const b64 = tmp.toDataURL("image/jpeg", quality).split(",")[1] || "";
    tmp.width = 0;
    tmp.height = 0;
    return b64;
  }

  function isLikelyPageNumberOrMarginJunk(text, normYTop, normYBottom) {
    const trimmed = text.trim();
    if (!trimmed) return true;
    const inTopBand = normYTop < 75; // top 7.5%
    const inBottomBand = normYBottom > 925; // bottom 7.5%

    // Standalone page numbers or "Page 12 of 340".
    if (/^(?:[-–—]\s*)?\d{1,5}(?:\s*[-–—])?$/.test(trimmed)) return true;
    if (/^page\s+\d+(?:\s*(?:of|\/)\s*\d+)?$/i.test(trimmed)) return true;
    if ((inTopBand || inBottomBand) && /^[ivxlcdm]{1,6}$/i.test(trimmed)) return true;

    // Running headers / footers repeating across pages in margin bands.
    if (inTopBand || inBottomBand) {
      const normalized = trimmed.toLowerCase().replace(/\d+/g, "#").replace(/\s+/g, " ");
      const count = (pdfHeaderFooterSeen.get(normalized) || 0) + 1;
      pdfHeaderFooterSeen.set(normalized, count);
      if (count >= 2 && trimmed.length <= 90) return true;
      if (trimmed.length <= 45 && (inTopBand || inBottomBand) && /copyright|all rights reserved|www\.|https?:\/\//i.test(trimmed)) {
        return true;
      }
    }

    return false;
  }

  async function renderPdfPageToCanvas(pageNum) {
    if (!pdfDoc) return null;
    if (pdfRenderTask) {
      try {
        pdfRenderTask.cancel();
      } catch {}
    }

    // Serialize pdf.js canvas renders so two render() calls never overlap on the same canvas.
    const run = pdfRenderChain.catch(() => {}).then(async () => {
      if (!pdfDoc) return null;
      const pdfPage = await pdfDoc.getPage(pageNum);
      const baseVp = pdfPage.getViewport({ scale: 1 });
      const targetW = Math.min(1280, Math.max(820, window.innerWidth * 0.9));
      const scale = Math.min(2.2, targetW / Math.max(1, baseVp.width));
      const viewport = pdfPage.getViewport({ scale });

      els.pdfCanvas.width = Math.round(viewport.width);
      els.pdfCanvas.height = Math.round(viewport.height);

      const ctx = els.pdfCanvas.getContext("2d");
      const task = pdfPage.render({ canvasContext: ctx, viewport });
      pdfRenderTask = task;
      try {
        await task.promise;
        state.renderedPdfPageNum = pageNum;
        return { pdfPage, viewport };
      } catch (err) {
        if (err && err.name === "RenderingCancelledException") {
          return null;
        }
        throw err;
      } finally {
        if (pdfRenderTask === task) pdfRenderTask = null;
      }
    });

    pdfRenderChain = run;
    return run;
  }

  async function extractPdfLinesLocally(pdfPage, viewport) {
    const textContent = await pdfPage.getTextContent();
    const rawItems = Array.isArray(textContent?.items) ? textContent.items : [];
    const items = [];

    for (const item of rawItems) {
      const str = typeof item.str === "string" ? item.str : "";
      if (!str || !str.trim()) continue;
      if (!Array.isArray(item.transform) || item.transform.length !== 6) continue;

      const tx = globalThis.pdfjsLib.Util.transform(viewport.transform, item.transform);
      const fontHeight = Math.max(4, Math.hypot(tx[2], tx[3]) || Math.abs(item.height * viewport.scale) || 12);
      const x = tx[4];
      const yBottom = tx[5];
      const yTop = yBottom - fontHeight;
      const w = Math.max(2, (item.width || 0) * viewport.scale);

      const xmin = Math.max(0, Math.min(1000, (x / viewport.width) * 1000));
      const xmax = Math.max(xmin, Math.min(1000, ((x + w) / viewport.width) * 1000));
      const ymin = Math.max(0, Math.min(1000, (yTop / viewport.height) * 1000));
      const ymax = Math.max(ymin, Math.min(1000, (yBottom / viewport.height) * 1000));

      items.push({ str, ymin, xmin, ymax, xmax, midY: (ymin + ymax) / 2, h: ymax - ymin });
    }

    // Sort top-to-bottom, then left-to-right into visual reading lines.
    items.sort((a, b) => {
      const tol = Math.max(4, Math.min(a.h, b.h) * 0.55);
      if (Math.abs(a.midY - b.midY) > tol) return a.midY - b.midY;
      return a.xmin - b.xmin;
    });

    const lines = [];
    for (const it of items) {
      const last = lines[lines.length - 1];
      const sameRow = last && Math.abs(it.midY - last.midY) <= Math.max(5, Math.min(it.h, last.h) * 0.6);
      if (sameRow) {
        const gap = it.xmin - last.xmax;
        const needsSpace = gap > 2 && !last.text.endsWith(" ") && !it.str.startsWith(" ");
        last.text += (needsSpace ? " " : "") + it.str;
        last.xmin = Math.min(last.xmin, it.xmin);
        last.xmax = Math.max(last.xmax, it.xmax);
        last.ymin = Math.min(last.ymin, it.ymin);
        last.ymax = Math.max(last.ymax, it.ymax);
        last.midY = (last.ymin + last.ymax) / 2;
      } else {
        lines.push({
          text: it.str,
          ymin: it.ymin,
          xmin: it.xmin,
          ymax: it.ymax,
          xmax: it.xmax,
          midY: it.midY,
          h: it.h
        });
      }
    }

    const filtered = [];
    let alphaCount = 0;
    for (const line of lines) {
      const clean = line.text.replace(/\s+/g, " ").trim();
      if (!clean) continue;
      if (isLikelyPageNumberOrMarginJunk(clean, line.ymin, line.ymax)) continue;
      alphaCount += (clean.match(/[a-z0-9]/gi) || []).length;
      filtered.push({
        speaker: "Male",
        style: "neutral",
        text: clean,
        box_2d: [
          Math.round(line.ymin),
          Math.round(line.xmin),
          Math.round(line.ymax),
          Math.round(line.xmax)
        ]
      });
    }

    return {
      isScanned: alphaCount < LIMITS.PDF_MIN_TEXT_CHARS,
      lines: filtered
    };
  }

  async function openLocalPdfFile(file) {
    if (!file) return;
    if (!globalThis.pdfjsLib) {
      setStatus("Bundled pdf.js library failed to load.", "error");
      return;
    }

    globalThis.pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL("lib/pdf.worker.min.js");

    state.activeRunId += 1;
    clearEmptySkipTimer();
    clearAutoNextChapterTimer();
    cancelActiveRequest();
    cancelActivePrefetch();
    detachAudio();
    clearSessionCache();
    destroyPdfDoc();

    setStatus(`Opening ${file.name}…`, "loading");
    let arrayBuffer;
    try {
      arrayBuffer = await file.arrayBuffer();
      pdfDoc = await globalThis.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    } catch (err) {
      setStatus(`Failed opening PDF: ${err?.message || String(err)}`, "error");
      return;
    }

    state.savedMangaSubtitles = state.showSubtitles;
    state.mode = "pdf";
    state.pdfName = file.name.replace(/\.pdf$/i, "");
    state.pdfId = `${file.name}:${file.size}:${pdfDoc.numPages}`;
    state.pdfNumPages = pdfDoc.numPages;
    state.renderedPdfPageNum = 0;
    await loadPdfScriptCache();
    state.chapterUrl = "";
    state.chapterTitle = state.pdfName;
    state.nextChapterUrl = "";
    state.readingOrder = READING_ORDERS.LTR;
    state.showSubtitles = false; // PDF mode: bottom subtitle pill OFF by default.
    state.pages = Array.from({ length: pdfDoc.numPages }, (_, idx) => ({
      pageIndex: idx,
      url: `pdf:${state.pdfName}#page=${idx + 1}`
    }));
    state.currentPageIndex = 0;
    state.endOfChapter = false;

    els.chapterTitle.textContent = `PDF · ${state.pdfName}`;
    els.urlInput.value = "";
    els.pageSelect.innerHTML = "";
    state.pages.forEach((_, idx) => {
      const opt = document.createElement("option");
      opt.value = String(idx);
      opt.textContent = `${idx + 1}/${state.pages.length}`;
      els.pageSelect.appendChild(opt);
    });

    els.emptyState.hidden = true;
    els.viewport.hidden = false;
    els.pageImg.hidden = true;
    els.pdfCanvas.hidden = false;
    els.bubbleHighlight.classList.add("is-pdf");

    await renderPdfPageToCanvas(1);
    setStatus(`PDF loaded · ${pdfDoc.numPages} pages (0 Gemini calls for text pages)`);
    renderControls();
  }

  function applySession(session) {
    destroyPdfDoc();
    if (state.mode === "pdf") {
      state.showSubtitles = state.savedMangaSubtitles;
    }
    state.mode = "manga";
    els.pageImg.hidden = false;
    els.pdfCanvas.hidden = true;
    els.bubbleHighlight.classList.remove("is-pdf");
    state.renderedPdfPageNum = 0;

    state.activeRunId += 1;
    clearEmptySkipTimer();
    clearAutoNextChapterTimer();
    cancelActiveRequest();
    cancelActivePrefetch();
    detachAudio();
    clearSessionCache();

    state.chapterUrl = session.chapterUrl || "";
    state.chapterTitle = session.chapterTitle || session.chapterUrl || "Chapter";
    state.nextChapterUrl = session.nextChapterUrl || "";
    state.pages = Array.isArray(session.pages) ? session.pages : [];
    state.currentPageIndex = Number.isInteger(session.startPageIndex)
      ? Math.min(Math.max(0, session.startPageIndex), Math.max(0, state.pages.length - 1))
      : 0;
    state.endOfChapter = false;
    if (session.readingOrder === "ltr" || session.readingOrder === "rtl") {
      state.readingOrder = session.readingOrder;
    }

    els.chapterTitle.textContent = state.chapterTitle;
    els.urlInput.value = state.chapterUrl;
    els.pageSelect.innerHTML = "";
    state.pages.forEach((p, idx) => {
      const opt = document.createElement("option");
      opt.value = String(idx);
      opt.textContent = `${idx + 1}/${state.pages.length}`;
      els.pageSelect.appendChild(opt);
    });

    if (state.pages.length > 0) {
      els.emptyState.hidden = true;
      els.viewport.hidden = false;
      displayPageImage(state.currentPageIndex);
      setStatus(`Loaded ${state.pages.length} pages · click Play to start`);
    } else {
      els.emptyState.hidden = false;
      els.viewport.hidden = true;
      setStatus("No manga pages found.", "error");
    }

    renderControls();
  }

  async function fetchScriptAndAudio(page, opts = {}) {
    const {
      isPrefetch = false,
      prefix = "rd",
      existingScript = null,
      onStatus = () => {},
      onRequestId = () => {},
      isCancelled = () => false
    } = opts;

    const voiceKey = currentVoiceKey();
    let script = existingScript;
    let imageBlobUrl = null;

    if (!script) {
      if (isLocalDocMode()) {
        const isComic = state.mode === "comic";
        // 1. Check persistent local script cache first (0 Gemini calls).
        const persistentHit = getCachedPdfScript(page.pageIndex);
        if (persistentHit) {
          onStatus(`Loaded p.${page.pageIndex + 1} from cache (0 calls)…`);
          // Never touch the visible canvas during background prefetch.
          if (!isPrefetch && state.renderedPdfPageNum !== page.pageIndex + 1) {
            const renderedCached = isComic
              ? await renderComicPageToCanvas(page.pageIndex + 1)
              : await renderPdfPageToCanvas(page.pageIndex + 1);
            if (isCancelled() || !renderedCached) return { cancelled: true };
          }
          script = persistentHit;
          if (!script.is_dialogue_page || script.lines.length === 0) {
            const entry = {
              pageIndex: page.pageIndex,
              url: page.url,
              status: "empty",
              script,
              imageBlobUrl: null,
              audioBlobUrl: null,
              voiceKey: ""
            };
            setCacheEntry(page.url, entry);
            return { ok: true, entry };
          }
          setCacheEntry(page.url, {
            pageIndex: page.pageIndex,
            url: page.url,
            status: state.ttsModel === BROWSER_TTS_MODEL ? "browser_ready" : "script_only",
            script,
            imageBlobUrl: null,
            audioBlobUrl: null,
            voiceKey: state.ttsModel === BROWSER_TTS_MODEL ? BROWSER_TTS_MODEL : ""
          });
        } else {
          // Local PDF text check runs only for PDF mode; CBZ/CBR go straight to 3-page Vision batch.
          let local = { isScanned: true, lines: [] };
          if (!isComic) {
            onStatus(`Reading PDF p.${page.pageIndex + 1} locally…`);
            if (isPrefetch) {
              const pfPage = await pdfDoc.getPage(page.pageIndex + 1);
              if (isCancelled()) return { cancelled: true };
              const pfVp = pfPage.getViewport({ scale: 1 });
              local = await extractPdfLinesLocally(pfPage, pfVp);
            } else {
              const rendered =
                state.renderedPdfPageNum === page.pageIndex + 1
                  ? { pdfPage: await pdfDoc.getPage(page.pageIndex + 1), viewport: null }
                  : await renderPdfPageToCanvas(page.pageIndex + 1);
              if (isCancelled() || !rendered) return { cancelled: true };
              const vp = rendered.viewport || (() => {
                const baseVp = rendered.pdfPage.getViewport({ scale: 1 });
                const targetW = Math.min(1280, Math.max(820, window.innerWidth * 0.9));
                const scale = Math.min(2.2, targetW / Math.max(1, baseVp.width));
                return rendered.pdfPage.getViewport({ scale });
              })();
              local = await extractPdfLinesLocally(rendered.pdfPage, vp);
            }
            if (isCancelled()) return { cancelled: true };
          }

          if (!local.isScanned && local.lines.length > 0) {
            script = {
              is_dialogue_page: true,
              reading_order: "ltr",
              scriptSource: "pdf-local",
              lines: local.lines
            };
            setCacheEntry(page.url, {
              pageIndex: page.pageIndex,
              url: page.url,
              status: state.ttsModel === BROWSER_TTS_MODEL ? "browser_ready" : "script_only",
              script,
              imageBlobUrl: null,
              audioBlobUrl: null,
              voiceKey: state.ttsModel === BROWSER_TTS_MODEL ? BROWSER_TTS_MODEL : ""
            });
          } else {
            // Scanned PDF / CBZ / CBR: batch up to PDF_VISION_BATCH_SIZE (3) pages in ONE Vision call.
            const maxBatch = LIMITS.PDF_VISION_BATCH_SIZE || 3;
            let firstBase64 = "";
            if (isComic) {
              if (!isPrefetch && state.renderedPdfPageNum === page.pageIndex + 1) {
                firstBase64 = canvasToJpegBase64(els.pdfCanvas, 896, 0.72);
              } else {
                const blob = await comicArchive.getPageBlob(page.pageIndex);
                if (isCancelled()) return { cancelled: true };
                firstBase64 = await comicBlobToJpegBase64(blob, 896, 0.72);
              }
            } else {
              firstBase64 = isPrefetch
                ? await renderPdfPageToJpegBase64(page.pageIndex + 1, 896, 0.72)
                : canvasToJpegBase64(els.pdfCanvas, 896, 0.72);
            }
            if (isCancelled() || !firstBase64) return { cancelled: true };

            const batchPages = [
              {
                pageIndex: page.pageIndex,
                imageBase64: firstBase64,
                mimeType: "image/jpeg"
              }
            ];

            for (let offset = 1; offset < maxBatch; offset += 1) {
              const nextIdx = page.pageIndex + offset;
              if (nextIdx >= state.pages.length) break;
              if (getCachedPdfScript(nextIdx)) continue;
              if (!isComic) {
                const scanned = await isPdfPageScanned(nextIdx + 1);
                if (isCancelled()) return { cancelled: true };
                if (!scanned) break;
              }
              const b64 = isComic
                ? await comicBlobToJpegBase64(await comicArchive.getPageBlob(nextIdx), 896, 0.72)
                : await renderPdfPageToJpegBase64(nextIdx + 1, 896, 0.72);
              if (isCancelled()) return { cancelled: true };
              if (b64) {
                batchPages.push({
                  pageIndex: nextIdx,
                  imageBase64: b64,
                  mimeType: "image/jpeg"
                });
              }
            }

            const pageNumsLabel = batchPages.map((bp) => bp.pageIndex + 1).join(", ");
            const docLabel = isComic ? (comicArchive?.format || "COMIC").toUpperCase() : "PDF";
            onStatus(
              batchPages.length > 1
                ? `Reading ${docLabel} pages ${pageNumsLabel} in 1 Vision call (${state.readingOrder.toUpperCase()})…`
                : `Reading ${docLabel} p.${page.pageIndex + 1} with Vision (${state.readingOrder.toUpperCase()})…`
            );

            const visionReqId = `${prefix}-pdfbatch-p${page.pageIndex}-${Date.now()}`;
            onRequestId(visionReqId);
            const visRes = await chrome.runtime.sendMessage({
              type: MSG.EXTRACT_DIALOGUE_SCRIPTS_BATCH,
              requestId: visionReqId,
              payload: {
                pages: batchPages,
                readingOrder: state.readingOrder,
                chapterHint: state.pdfName,
                isPrefetch
              }
            });
            if (isCancelled()) return { cancelled: true };
            onRequestId(null);
            if (!visRes || !visRes.ok) {
              return {
                ok: false,
                error: visRes?.error || { code: "ERROR", message: "Batch Vision extraction failed." }
              };
            }

            const scriptsByPageIndex = visRes.data?.scriptsByPageIndex || {};
            await savePdfScriptsBatch(scriptsByPageIndex);

            for (const [idxStr, pgScript] of Object.entries(scriptsByPageIndex)) {
              const idx = Number(idxStr);
              const pgObj = state.pages[idx];
              if (!pgObj || !pgScript) continue;
              if (!pgScript.is_dialogue_page || pgScript.lines.length === 0) {
                setCacheEntry(pgObj.url, {
                  pageIndex: idx,
                  url: pgObj.url,
                  status: "empty",
                  script: pgScript,
                  imageBlobUrl: null,
                  audioBlobUrl: null,
                  voiceKey: ""
                });
              } else {
                setCacheEntry(pgObj.url, {
                  pageIndex: idx,
                  url: pgObj.url,
                  status: state.ttsModel === BROWSER_TTS_MODEL ? "browser_ready" : "script_only",
                  script: pgScript,
                  imageBlobUrl: null,
                  audioBlobUrl: null,
                  voiceKey: state.ttsModel === BROWSER_TTS_MODEL ? BROWSER_TTS_MODEL : ""
                });
              }
            }

            script = scriptsByPageIndex[page.pageIndex] || {
              is_dialogue_page: false,
              reading_order: state.readingOrder,
              lines: []
            };
            if (!script.is_dialogue_page || script.lines.length === 0) {
              const entry = {
                pageIndex: page.pageIndex,
                url: page.url,
                status: "empty",
                script,
                imageBlobUrl: null,
                audioBlobUrl: null,
                voiceKey: ""
              };
              setCacheEntry(page.url, entry);
              return { ok: true, entry };
            }
          }
        }
      } else {
        onStatus(`Fetching p.${page.pageIndex + 1}…`);
        const imgReqId = `${prefix}-img-p${page.pageIndex}-${Date.now()}`;
        onRequestId(imgReqId);
        const imgRes = await chrome.runtime.sendMessage({
          type: MSG.FETCH_IMAGE_BASE64,
          requestId: imgReqId,
          payload: { imageUrl: page.url, referer: state.chapterUrl || undefined }
        });

        if (isCancelled()) return { cancelled: true };
        if (!imgRes || !imgRes.ok) {
          return {
            ok: false,
            error: imgRes?.error || { code: "IMAGE_FETCH_FAILED", message: "Image fetch failed." }
          };
        }

        imageBlobUrl = base64ToBlobUrl(imgRes.data.base64, imgRes.data.mimeType);
        onStatus(`Reading bubbles p.${page.pageIndex + 1} (${state.readingOrder.toUpperCase()})…`);

        const visionReqId = `${prefix}-vision-p${page.pageIndex}-${Date.now()}`;
        onRequestId(visionReqId);
        const visRes = await chrome.runtime.sendMessage({
          type: MSG.EXTRACT_DIALOGUE_SCRIPT,
          requestId: visionReqId,
          payload: {
            imageBase64: imgRes.data.base64,
            mimeType: imgRes.data.mimeType,
            pageIndex: page.pageIndex,
            readingOrder: state.readingOrder,
            chapterHint: state.chapterTitle,
            isPrefetch
          }
        });

        if (isCancelled()) return { cancelled: true };
        onRequestId(null);

        if (!visRes || !visRes.ok) {
          return {
            ok: false,
            error: visRes?.error || { code: "ERROR", message: "Vision extraction failed." }
          };
        }

        script = visRes.data.script;
        if (!script.is_dialogue_page || script.lines.length === 0) {
          const entry = {
            pageIndex: page.pageIndex,
            url: page.url,
            status: "empty",
            script,
            imageBlobUrl,
            audioBlobUrl: null,
            voiceKey: ""
          };
          setCacheEntry(page.url, entry);
          return { ok: true, entry };
        }
      }
    }

    // Browser / Edge TTS mode: zero Gemini TTS API calls.
    if (state.ttsModel === BROWSER_TTS_MODEL) {
      const entry = {
        pageIndex: page.pageIndex,
        url: page.url,
        status: "browser_ready",
        script,
        imageBlobUrl: imageBlobUrl || sessionCache.get(page.url)?.imageBlobUrl || null,
        audioBlobUrl: null,
        voiceKey: BROWSER_TTS_MODEL,
        fallbackNote: ""
      };
      setCacheEntry(page.url, entry);
      return { ok: true, entry };
    }

    const lineCount = script.lines.length;
    onStatus(`Generating audio… (${lineCount} ${lineCount === 1 ? "line" : "lines"})`);
    const ttsReqId = `${prefix}-tts-p${page.pageIndex}-${Date.now()}`;
    onRequestId(ttsReqId);
    const ttsRes = await chrome.runtime.sendMessage({
      type: MSG.SYNTHESIZE_PAGE_TTS,
      requestId: ttsReqId,
      payload: {
        script,
        pageIndex: page.pageIndex,
        isPrefetch
      }
    });

    if (isCancelled()) return { cancelled: true };
    onRequestId(null);

    if (!ttsRes || !ttsRes.ok) {
      setCacheEntry(page.url, {
        pageIndex: page.pageIndex,
        url: page.url,
        status: "script_only",
        script,
        imageBlobUrl,
        audioBlobUrl: null,
        voiceKey: ""
      });
      return {
        ok: false,
        error: ttsRes?.error || { code: "ERROR", message: "TTS synthesis failed." }
      };
    }

    // Automatic quota fallback: Gemini TTS chain exhausted -> Edge TTS (speechSynthesis).
    if (ttsRes.data.fallbackToBrowserTts) {
      const entry = {
        pageIndex: page.pageIndex,
        url: page.url,
        status: "browser_ready",
        script,
        imageBlobUrl: imageBlobUrl || sessionCache.get(page.url)?.imageBlobUrl || null,
        audioBlobUrl: null,
        voiceKey: BROWSER_TTS_MODEL,
        fallbackNote: ttsRes.data.fallbackFrom && ttsRes.data.fallbackFrom !== BROWSER_TTS_MODEL
          ? "Edge TTS (quota fallback)"
          : "Edge TTS"
      };
      setCacheEntry(page.url, entry);
      return { ok: true, entry };
    }

    const audioBlobUrl = base64ToBlobUrl(ttsRes.data.base64, ttsRes.data.mimeType || "audio/wav");
    const entry = {
      pageIndex: page.pageIndex,
      url: page.url,
      status: "ready",
      script,
      imageBlobUrl: imageBlobUrl || sessionCache.get(page.url)?.imageBlobUrl || null,
      audioBlobUrl,
      voiceKey,
      usedModel: ttsRes.data.model || state.ttsModel,
      fallbackFrom: ttsRes.data.fallbackFrom || null
    };
    setCacheEntry(page.url, entry);
    return { ok: true, entry };
  }

  function maybePrefetchNext(currentIdx) {
    // Strictly enforce MAX_PREFETCH_PAGES = 1: only look ahead to currentIdx + 1.
    // In PDF mode, prefetch runs fully offscreen (never touches els.pdfCanvas) so the next
    // Vision batch warms up quietly while the current page plays.
    if (!state.autoPrefetch || !state.isPlaying || LIMITS.MAX_PREFETCH_PAGES < 1) return;
    const nextIdx = currentIdx + 1;
    if (nextIdx >= state.pages.length) return;

    const nextPage = state.pages[nextIdx];
    const cached = sessionCache.get(nextPage.url);
    const persistentPdfHit = isLocalDocMode() ? getCachedPdfScript(nextIdx) : null;
    if (isLocalDocMode() && state.ttsModel === BROWSER_TTS_MODEL && persistentPdfHit) {
      renderControls();
      return;
    }
    if (
      cached &&
      (cached.status === "empty" ||
        (cached.status === "ready" && cached.voiceKey === currentVoiceKey()) ||
        (cached.status === "browser_ready" && state.ttsModel === BROWSER_TTS_MODEL))
    ) {
      renderControls();
      return;
    }

    if (activePrefetch && !activePrefetch.cancelled) {
      if (activePrefetch.url === nextPage.url) return;
      cancelActivePrefetch();
    }

    const pf = {
      pageIndex: nextIdx,
      url: nextPage.url,
      requestId: null,
      cancelled: false,
      promise: null
    };
    activePrefetch = pf;
    renderControls();

    pf.promise = fetchScriptAndAudio(nextPage, {
      isPrefetch: true,
      prefix: `rd-pf-${Date.now()}`,
      existingScript: cached && cached.script ? cached.script : null,
      onRequestId: (reqId) => {
        if (!pf.cancelled) pf.requestId = reqId;
      },
      isCancelled: () => pf.cancelled
    })
      .then((res) => {
        if (activePrefetch === pf) activePrefetch = null;
        renderControls();
        return res;
      })
      .catch(() => {
        if (activePrefetch === pf) activePrefetch = null;
        renderControls();
        return { ok: false, error: { code: "ERROR", message: "Prefetch failed." } };
      });
  }

  async function loadNextChapterInReader() {
    if (!state.nextChapterUrl) return;
    await loadChapterUrl(state.nextChapterUrl, true);
  }

  function handleEndOfChapter(runId) {
    state.endOfChapter = true;
    state.isLoading = false;
    setStatus("End of Chapter");
    renderControls();
    if (state.autoNextChapter && state.nextChapterUrl) {
      setStatus("End of Chapter · loading next…", "loading");
      autoNextChapterTimer = window.setTimeout(() => {
        if (runId !== state.activeRunId) return;
        loadNextChapterInReader();
      }, 1200);
    }
  }

  function handleEmptyPage(page, runId) {
    state.consecutiveEmptySkips += 1;
    if (page.pageIndex + 1 >= state.pages.length) {
      handleEndOfChapter(runId);
      return;
    }
    if (state.consecutiveEmptySkips >= LIMITS.MAX_CONSECUTIVE_EMPTY_SKIPS) {
      state.isLoading = false;
      setStatus(`No dialogue · stopped after ${state.consecutiveEmptySkips} skips`);
      renderControls();
      return;
    }
    setStatus(`No dialogue · skipping p.${page.pageIndex + 1}`, "loading");
    clearEmptySkipTimer();
    emptySkipTimer = window.setTimeout(() => {
      emptySkipTimer = null;
      if (runId !== state.activeRunId) return;
      playPage(page.pageIndex + 1, { isAutoSkip: true });
    }, LIMITS.EMPTY_SKIP_FLASH_MS);
  }

  function startBrowserSpeechPlayback(entry, page, runId) {
    if (!window.speechSynthesis) {
      state.isLoading = false;
      setStatus("Browser speechSynthesis is unavailable in this browser.", "error");
      renderControls();
      return;
    }

    stopBrowserSpeech();
    state.activeAudioUrlKey = entry.url;
    state.activeSchedule = buildLineSchedule(entry.script);
    state.lastLineIdx = -1;
    state.endOfChapter = false;
    state.usingBrowserSpeech = true;

    if (entry.imageBlobUrl && state.pages[state.currentPageIndex]?.url === page.url) {
      els.pageImg.src = entry.imageBlobUrl;
    }

    const voiceMap = pickBrowserVoices();
    const lines = state.activeSchedule;
    let lineIdx = 0;
    let chunkIdx = 0;
    let currentChunks = [];
    const INTER_BUBBLE_PAUSE_MS = 140;
    const INTER_CHUNK_PAUSE_MS = 40;

    state.isLoading = false;
    state.isPlaying = true;
    state.isPaused = false;
    const modeLabel = entry.fallbackNote || "Edge TTS";
    setStatus(
      `Playing p.${page.pageIndex + 1}/${state.pages.length} (${entry.script.reading_order.toUpperCase()}) · ${modeLabel}`,
      "playing"
    );
    renderControls();
    maybePrefetchNext(page.pageIndex);

    const scheduleNext = (delayMs) => {
      clearBrowserTurnTimer();
      pendingBrowserNext = speakNext;
      browserTurnTimer = window.setTimeout(() => {
        browserTurnTimer = null;
        if (!state.isPlaying || state.isPaused) return;
        pendingBrowserNext = null;
        speakNext();
      }, delayMs);
    };

    const speakNext = () => {
      if (runId !== state.activeRunId || !state.usingBrowserSpeech) return;
      if (lineIdx >= lines.length) {
        detachAudio();
        if (state.autoAdvance) {
          if (page.pageIndex + 1 < state.pages.length) {
            playPage(page.pageIndex + 1, { isAutoAdvance: true });
            return;
          }
          handleEndOfChapter(runId);
          return;
        }
        setStatus(`Finished p.${page.pageIndex + 1}`);
        renderControls();
        return;
      }

      const currentLineIdx = lineIdx;
      const item = lines[currentLineIdx];
      if (chunkIdx === 0) {
        currentChunks = splitSpeechChunks(item.text, 150);
        if (currentChunks.length === 0) {
          lineIdx += 1;
          speakNext();
          return;
        }
        // Show highlight & subtitle immediately when entering this bubble.
        renderScheduleItem(item, currentLineIdx);
      }

      const chunkText = currentChunks[chunkIdx];
      const isLastChunk = chunkIdx >= currentChunks.length - 1;
      chunkIdx += 1;

      const utter = new SpeechSynthesisUtterance(cleanTextForBrowserSpeech(chunkText));
      const { voice: chosenVoice, pitch, rateMult } = resolveBrowserVoiceConfig(item.speaker, voiceMap);
      utter.rate = Math.max(0.5, Math.min(2.0, state.playbackRate * rateMult));
      utter.pitch = pitch;
      if (chosenVoice) {
        utter.voice = chosenVoice;
        utter.lang = chosenVoice.lang || "en-US";
      } else {
        utter.lang = "en-US";
      }

      const advanceAfterUtterance = () => {
        if (runId !== state.activeRunId || !state.usingBrowserSpeech) return;
        if (isLastChunk) {
          lineIdx += 1;
          chunkIdx = 0;
          currentChunks = [];
          scheduleNext(INTER_BUBBLE_PAUSE_MS);
        } else {
          scheduleNext(INTER_CHUNK_PAUSE_MS);
        }
      };

      utter.onstart = () => {
        if (runId !== state.activeRunId) return;
        renderScheduleItem(item, currentLineIdx);
      };
      utter.onend = advanceAfterUtterance;
      utter.onerror = (evt) => {
        if (runId !== state.activeRunId) return;
        if (evt.error === "canceled" || evt.error === "interrupted") return;
        console.warn("[MVE:READER] speechSynthesis error:", evt.error);
        advanceAfterUtterance();
      };

      window.speechSynthesis.speak(utter);
    };

    speakNext();
  }

  async function startEntryPlayback(entry, page, runId, fromCache) {
    if (entry.status === "browser_ready") {
      startBrowserSpeechPlayback(entry, page, runId);
      return;
    }

    state.activeAudioBlobUrl = entry.audioBlobUrl;
    state.activeAudioUrlKey = entry.url;
    state.activeSchedule = buildLineSchedule(entry.script);
    state.lastLineIdx = -1;
    state.endOfChapter = false;

    // Align Gemini TTS line boundaries to real silent pauses inside the WAV (0 API calls, ~5-15ms).
    const aligned = await alignScheduleWithWavSilence(state.activeSchedule, entry.audioBlobUrl, entry);
    if (runId !== state.activeRunId) return;
    if (aligned) {
      console.info(`[MVE:READER] WAV silence-gap alignment applied for p.${page.pageIndex + 1} (${state.activeSchedule.length} lines).`);
    }

    if (entry.imageBlobUrl && state.pages[state.currentPageIndex]?.url === page.url) {
      els.pageImg.src = entry.imageBlobUrl;
    }

    audioEl.src = entry.audioBlobUrl;
    audioEl.playbackRate = state.playbackRate;

    audioEl.ontimeupdate = () => {
      if (runId !== state.activeRunId) return;
      updateHighlightAndSubtitle();
    };

    audioEl.onended = () => {
      if (runId !== state.activeRunId) return;
      detachAudio();
      if (state.autoAdvance) {
        if (page.pageIndex + 1 < state.pages.length) {
          playPage(page.pageIndex + 1, { isAutoAdvance: true });
          return;
        }
        handleEndOfChapter(runId);
        return;
      }
      setStatus(`Finished p.${page.pageIndex + 1}`);
      renderControls();
    };

    audioEl.onerror = () => {
      if (runId !== state.activeRunId) return;
      detachAudio();
      setStatus("Audio playback failed.", "error");
      renderControls();
    };

    try {
      await audioEl.play();
    } catch (err) {
      if (runId !== state.activeRunId) return;
      state.isPlaying = false;
      state.isPaused = true;
      state.isLoading = false;
      setStatus(`Playback blocked (${err?.message || "autoplay"}). Click Resume.`, "error");
      renderControls();
      return;
    }

    if (runId !== state.activeRunId) {
      detachAudio();
      return;
    }

    state.isLoading = false;
    state.isPlaying = true;
    state.isPaused = false;
    const fallbackTag = entry.fallbackFrom && entry.usedModel
      ? ` · ${entry.usedModel.replace(/-preview$/, "").replace(/^gemini-/, "")}`
      : "";
    setStatus(
      `Playing p.${page.pageIndex + 1}/${state.pages.length} (${entry.script.reading_order.toUpperCase()})${fallbackTag}${fromCache ? " · cached" : ""}`,
      "playing"
    );
    updateHighlightAndSubtitle();
    renderControls();
    maybePrefetchNext(page.pageIndex);
  }

  async function playPage(index, opts = {}) {
    const page = state.pages[index];
    if (!page) return;

    if (!opts.isAutoSkip) {
      state.consecutiveEmptySkips = 0;
    }

    clearEmptySkipTimer();
    clearAutoNextChapterTimer();
    cancelActiveRequest();
    detachAudio();

    let attachedPrefetch = null;
    if (activePrefetch && !activePrefetch.cancelled && activePrefetch.url === page.url) {
      attachedPrefetch = activePrefetch;
    } else {
      cancelActivePrefetch();
    }

    state.currentPageIndex = index;
    state.endOfChapter = false;
    const runId = ++state.activeRunId;

    // Always synchronize the visible page immediately (fixes stale previous PDF/comic page showing).
    if (isLocalDocMode()) {
      renderControls();
      if (state.renderedPdfPageNum !== index + 1) {
        if (state.mode === "comic") {
          await renderComicPageToCanvas(index + 1);
        } else {
          await renderPdfPageToCanvas(index + 1);
        }
        if (runId !== state.activeRunId) return;
      }
    } else {
      displayPageImage(index);
    }

    const cached = sessionCache.get(page.url);
    if (cached && cached.script && state.ttsModel === BROWSER_TTS_MODEL && cached.status !== "empty") {
      cached.lastUsedAt = Date.now();
      startBrowserSpeechPlayback(cached, page, runId);
      return;
    }
    if (cached && cached.status === "ready" && cached.audioBlobUrl && cached.voiceKey === currentVoiceKey()) {
      cached.lastUsedAt = Date.now();
      await startEntryPlayback(cached, page, runId, true);
      return;
    }
    if (cached && cached.status === "empty") {
      state.isLoading = true;
      handleEmptyPage(page, runId);
      return;
    }

    state.isLoading = true;
    setStatus(attachedPrefetch ? `Finishing prefetch p.${index + 1}…` : `Fetching p.${index + 1}…`, "loading");
    renderControls();

    let result;
    try {
      if (attachedPrefetch) {
        result = await attachedPrefetch.promise;
      } else {
        result = await fetchScriptAndAudio(page, {
          isPrefetch: false,
          prefix: `rd-r${runId}`,
          existingScript: cached && cached.script ? cached.script : null,
          onStatus: (text) => {
            if (runId !== state.activeRunId) return;
            setStatus(text, "loading");
          },
          onRequestId: (reqId) => {
            if (runId !== state.activeRunId) return;
            clearRetryCountdown();
            state.activeRequestId = reqId;
          },
          isCancelled: () => runId !== state.activeRunId
        });
      }
    } catch (err) {
      if (runId !== state.activeRunId) return;
      result = { ok: false, error: { code: "ERROR", message: err?.message || String(err) } };
    }

    if (runId !== state.activeRunId || !result || result.cancelled) return;
    clearRetryCountdown();
    state.activeRequestId = null;

    if (!result.ok) {
      state.isLoading = false;
      const errCode = result.error?.code || "ERROR";
      if (errCode === "CANCELLED") {
        setStatus(`Cancelled · p.${index + 1}`);
      } else {
        setStatus(`${errCode}: ${result.error?.message || "Unknown error."}`, "error");
      }
      renderControls();
      return;
    }

    if (result.entry.status === "empty") {
      handleEmptyPage(page, runId);
      return;
    }

    state.consecutiveEmptySkips = 0;
    await startEntryPlayback(result.entry, page, runId, false);
  }

  async function handlePlayPause() {
    if (state.isLoading) return;
    if (state.usingBrowserSpeech && window.speechSynthesis) {
      if (state.isPlaying && !window.speechSynthesis.paused) {
        if (browserTurnTimer !== null) {
          window.clearTimeout(browserTurnTimer);
          browserTurnTimer = null;
        }
        window.speechSynthesis.pause();
        state.isPlaying = false;
        state.isPaused = true;
        setStatus(`Paused · p.${state.currentPageIndex + 1}/${state.pages.length} · Browser`);
        renderControls();
        return;
      }
      if (state.isPaused) {
        state.isPlaying = true;
        state.isPaused = false;
        setStatus(`Playing p.${state.currentPageIndex + 1}/${state.pages.length} · Browser`, "playing");
        renderControls();
        if (pendingBrowserNext && !window.speechSynthesis.speaking) {
          const fn = pendingBrowserNext;
          pendingBrowserNext = null;
          fn();
        } else if (window.speechSynthesis.paused) {
          window.speechSynthesis.resume();
        }
        return;
      }
    }
    if (state.isPlaying && !audioEl.paused) {
      audioEl.pause();
      state.isPlaying = false;
      state.isPaused = true;
      setStatus(`Paused · p.${state.currentPageIndex + 1}/${state.pages.length}`);
      updateHighlightAndSubtitle();
      renderControls();
      return;
    }
    if (state.isPaused && state.activeAudioBlobUrl) {
      try {
        await audioEl.play();
        state.isPlaying = true;
        state.isPaused = false;
        setStatus(`Playing p.${state.currentPageIndex + 1}/${state.pages.length}`, "playing");
        updateHighlightAndSubtitle();
        renderControls();
        maybePrefetchNext(state.currentPageIndex);
      } catch (err) {
        setStatus(`Resume failed: ${err?.message || String(err)}`, "error");
      }
      return;
    }
    if (state.pages.length === 0) return;
    await playPage(state.currentPageIndex);
  }

  function handleStop() {
    state.activeRunId += 1;
    state.isLoading = false;
    clearEmptySkipTimer();
    clearAutoNextChapterTimer();
    cancelActiveRequest();
    cancelActivePrefetch();
    detachAudio();
    setStatus(`Stopped · p.${state.currentPageIndex + 1}/${state.pages.length}`);
    renderControls();
  }

  function jumpToPage(nextIdx) {
    if (state.pages.length === 0) return;
    const clamped = Math.min(state.pages.length - 1, Math.max(0, nextIdx));
    const wasActive = state.isPlaying || state.isLoading;
    state.activeRunId += 1;
    state.isLoading = false;
    clearEmptySkipTimer();
    clearAutoNextChapterTimer();
    cancelActiveRequest();
    detachAudio();
    state.currentPageIndex = clamped;
    state.endOfChapter = false;
    displayPageImage(clamped);
    if (wasActive) {
      playPage(clamped);
    } else {
      setStatus(`Page ${clamped + 1}/${state.pages.length} · click Play`);
      renderControls();
    }
  }

  function saveSetting(patch) {
    chrome.runtime.sendMessage({ type: MSG.SAVE_SETTINGS, payload: patch }).catch(() => {});
  }

  function applyPublicSettings(next) {
    if (!next || typeof next !== "object") return;
    const prevVoiceKey = currentVoiceKey();

    if (typeof next.maleVoiceName === "string" && next.maleVoiceName.trim()) {
      state.maleVoiceName = next.maleVoiceName.trim();
    }
    if (typeof next.femaleVoiceName === "string" && next.femaleVoiceName.trim()) {
      state.femaleVoiceName = next.femaleVoiceName.trim();
    }
    if (typeof next.ttsModel === "string" && next.ttsModel.trim()) {
      state.ttsModel = next.ttsModel.trim();
    }
    if (typeof next.playbackRate === "number") {
      state.playbackRate = Math.min(2.0, Math.max(0.5, Math.round(next.playbackRate * 100) / 100));
      audioEl.playbackRate = state.playbackRate;
    }
    if (next.readingOrder === "rtl" || next.readingOrder === "ltr") {
      state.readingOrder = next.readingOrder;
    }
    if (typeof next.autoAdvance === "boolean") state.autoAdvance = next.autoAdvance;
    if (typeof next.autoPrefetch === "boolean") {
      state.autoPrefetch = next.autoPrefetch;
      if (!state.autoPrefetch) cancelActivePrefetch();
    }
    if (typeof next.showSubtitles === "boolean") state.showSubtitles = next.showSubtitles;
    if (typeof next.autoNextChapter === "boolean") state.autoNextChapter = next.autoNextChapter;
    if (typeof next.zoomToBubble === "boolean") state.zoomToBubble = next.zoomToBubble;

    if (currentVoiceKey() !== prevVoiceKey) {
      cancelActivePrefetch();
      invalidateCachedAudioKeepScripts();
    }

    updateHighlightAndSubtitle();
    renderControls();
  }

  async function loadChapterUrl(rawUrl, autoPlay = false) {
    const trimmed = rawUrl.trim();
    if (!trimmed) return;
    els.loadBtn.disabled = true;
    setStatus("Loading chapter pages…", "loading");
    try {
      const res = await chrome.runtime.sendMessage({
        type: MSG.LOAD_CHAPTER_FROM_URL,
        payload: { chapterUrl: trimmed }
      });
      if (!res || !res.ok) {
        setStatus(res?.error?.message || "Failed loading chapter URL.", "error");
        return;
      }
      applySession(res.data);
      if (autoPlay && state.pages.length > 0) {
        playPage(0);
      }
    } catch (err) {
      setStatus(err?.message || "Failed loading chapter URL.", "error");
    } finally {
      els.loadBtn.disabled = false;
    }
  }

  function stepSpeed(delta) {
    const idx = PLAYBACK_RATES.indexOf(state.playbackRate);
    const cur = idx >= 0 ? idx : 0;
    const nextRate = PLAYBACK_RATES[Math.min(PLAYBACK_RATES.length - 1, Math.max(0, cur + delta))];
    state.playbackRate = nextRate;
    audioEl.playbackRate = nextRate;
    saveSetting({ playbackRate: nextRate });
    renderControls();
  }

  function bindEvents() {
    els.urlForm.addEventListener("submit", (e) => {
      e.preventDefault();
      loadChapterUrl(els.urlInput.value, false);
    });

    els.openPdfBtn.addEventListener("click", () => {
      els.pdfInput.value = "";
      els.pdfInput.click();
    });

    els.pdfInput.addEventListener("change", () => {
      const file = els.pdfInput.files && els.pdfInput.files[0];
      if (file) openLocalFile(file);
    });

    els.prevBtn.addEventListener("click", () => jumpToPage(state.currentPageIndex - 1));
    els.nextBtn.addEventListener("click", () => jumpToPage(state.currentPageIndex + 1));
    els.pageSelect.addEventListener("change", () => jumpToPage(Number(els.pageSelect.value)));
    els.playBtn.addEventListener("click", handlePlayPause);
    els.stopBtn.addEventListener("click", handleStop);
    els.nextChapterBtn.addEventListener("click", loadNextChapterInReader);

    els.dirBtn.addEventListener("click", () => {
      state.readingOrder =
        state.readingOrder === READING_ORDERS.RTL ? READING_ORDERS.LTR : READING_ORDERS.RTL;
      saveSetting({ readingOrder: state.readingOrder });
      renderControls();
    });

    els.speedSelect.addEventListener("change", () => {
      const nextRate = Number(els.speedSelect.value);
      state.playbackRate = nextRate;
      audioEl.playbackRate = nextRate;
      saveSetting({ playbackRate: nextRate });
      renderControls();
    });

    els.zoomBtn.addEventListener("click", () => {
      state.zoomToBubble = !state.zoomToBubble;
      saveSetting({ zoomToBubble: state.zoomToBubble });
      updateHighlightAndSubtitle();
      renderControls();
    });

    // In PDF mode, avoid overwriting saved manga subtitle preference.
    els.subBtn.addEventListener("click", () => {
      state.showSubtitles = !state.showSubtitles;
      if (state.mode !== "pdf") {
        saveSetting({ showSubtitles: state.showSubtitles });
      }
      updateHighlightAndSubtitle();
      renderControls();
    });

    els.subSpeaker.addEventListener("click", (event) => {
      event.stopPropagation();
      cycleActiveLineSpeaker();
    });

    document.addEventListener("keydown", (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const t = event.target;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) {
        return;
      }
      if (event.code === "Space") {
        if (state.pages.length === 0) return;
        event.preventDefault();
        handlePlayPause();
      } else if (event.key === "ArrowLeft" || event.key === "j" || event.key === "J") {
        if (state.pages.length === 0) return;
        event.preventDefault();
        jumpToPage(state.currentPageIndex - 1);
      } else if (event.key === "ArrowRight" || event.key === "k" || event.key === "K") {
        if (state.pages.length === 0) return;
        event.preventDefault();
        jumpToPage(state.currentPageIndex + 1);
      } else if (event.key === "[") {
        event.preventDefault();
        stepSpeed(-1);
      } else if (event.key === "]") {
        event.preventDefault();
        stepSpeed(1);
      } else if (event.key === "z" || event.key === "Z") {
        event.preventDefault();
        els.zoomBtn.click();
      } else if (event.key === "s" || event.key === "S") {
        event.preventDefault();
        els.subBtn.click();
      }
    });

    chrome.runtime.onMessage.addListener((message) => {
      if (!message || typeof message.type !== "string") return;
      if (message.type === MSG.SETTINGS_CHANGED) {
        applyPublicSettings(message.payload);
      } else if (message.type === MSG.RATE_LIMIT_STATUS) {
        const p = message.payload;
        if (!p || p.isPrefetch || p.requestId !== state.activeRequestId) return;
        clearRetryCountdown();
        const label = p.stage === "tts" ? "TTS" : "Vision";
        const update = () => {
          const remainSec = Math.max(0, Math.ceil((p.retryAtMs - Date.now()) / 1000));
          setStatus(
            remainSec > 0
              ? `Rate limited (${label}) — retrying in ${remainSec}s (${p.attempt}/${p.maxRetries})`
              : `Retrying ${label} (${p.attempt}/${p.maxRetries})…`,
            "loading"
          );
        };
        update();
        retryCountdownTimer = window.setInterval(() => {
          if (state.activeRequestId !== p.requestId) {
            clearRetryCountdown();
            return;
          }
          if (Date.now() >= p.retryAtMs) {
            clearRetryCountdown();
            setStatus(`Retrying ${label} (${p.attempt}/${p.maxRetries})…`, "loading");
            return;
          }
          update();
        }, 500);
      }
    });
  }

  async function init() {
    bindEvents();
    try {
      const settingsRes = await chrome.runtime.sendMessage({ type: MSG.GET_PUBLIC_SETTINGS });
      if (settingsRes && settingsRes.ok) {
        applyPublicSettings(settingsRes.data);
      }
    } catch {}

    const params = new URLSearchParams(location.search);
    const sessionId = params.get("session");
    if (sessionId) {
      setStatus("Loading chapter handoff…", "loading");
      const res = await chrome.runtime.sendMessage({
        type: MSG.GET_READER_SESSION,
        payload: { sessionId }
      }).catch(() => null);
      if (res && res.ok && res.data) {
        applySession(res.data);
      } else {
        setStatus(res?.error?.message || "Reader session expired. Open from popup again.", "error");
      }
    }
    renderControls();
  }

  init();
})();
