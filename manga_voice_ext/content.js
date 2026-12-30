/* Manga Voice Extension — Content Script (Phase 4: Prefetch Queue, Hands-Free UX, Subtitles & Shortcuts). */
(function initMveContent() {
  "use strict";

  if (window.__MVE_INITIALIZED__) {
    return;
  }
  window.__MVE_INITIALIZED__ = true;

  const {
    BROWSER_TTS_MODEL,
    LIMITS,
    PLAYBACK_RATES,
    STORAGE_KEYS,
    DEFAULT_SETTINGS,
    READING_ORDERS,
    BUBBLE_STATUS,
    MSG
  } = globalThis.MVE_CONSTANTS;

  const EXCLUDED_TAG_ANCESTOR_SELECTOR = ".mve-root, header, footer, nav, aside";

  // Match whole class/id tokens only so substrings like "read-", "load-", "spread-", "head-"
  // do NOT falsely trigger the "ad-" exclusion filter on manga reader containers.
  const EXCLUDED_TOKEN_PATTERN = /(?:^|[\s_\-/])(ad|ads|advert|advertisement|adsense|adslot|adbox|banner|avatar|profile|logo|icon|emoji|badge|sponsor|sponsored|promo|sidebar|comment|comments|recommend|recommended|related|popup|modal)(?:$|[\s_\-/])/i;

  const EXCLUDED_URL_PATTERN = /(?:favicon|avatar|profile|emoji|logo|sprite|spinner|loader|loading|placeholder|blank|spacer|pixel|1x1|doubleclick|googlesyndication|adservice|banner|icon|\.svg(?:$|\?)|\.ico(?:$|\?))/i;

  const DATA_SRC_ATTRS = [
    "data-original",
    "data-full-src",
    "data-hi-res-src",
    "data-lazy-src",
    "data-src",
    "data-url"
  ];

  const state = {
    expanded: true,
    forceExpandedWhilePlaying: false,
    status: BUBBLE_STATUS.IDLE,
    isPlaying: false,
    isPaused: false,
    readingOrder: DEFAULT_SETTINGS.readingOrder,
    playbackRate: DEFAULT_SETTINGS.playbackRate,
    maleVoiceName: DEFAULT_SETTINGS.maleVoiceName,
    femaleVoiceName: DEFAULT_SETTINGS.femaleVoiceName,
    ttsModel: DEFAULT_SETTINGS.ttsModel,
    autoAdvance: DEFAULT_SETTINGS.autoAdvance,
    autoPrefetch: DEFAULT_SETTINGS.autoPrefetch,
    followScroll: DEFAULT_SETTINGS.followScroll,
    showSubtitles: DEFAULT_SETTINGS.showSubtitles,
    minimalBubbleMode: DEFAULT_SETTINGS.minimalBubbleMode,
    autoNextChapter: DEFAULT_SETTINGS.autoNextChapter,
    pages: [],
    currentPageIndex: 0,
    activePlaybackPageIndex: null,
    activeAudioUrlKey: null,
    activeScript: null,
    activeSubtitleSchedule: [],
    lastSubtitleIndex: -1,
    usingBrowserSpeech: false,
    lastMetaText: "Ready — click Play to listen",
    lastError: null,
    lastScript: null,
    lastUrl: location.href,
    endOfChapter: false,
    activeRunId: 0,
    activeRequestId: null,
    currentAudioBlobUrl: null,
    revokedObjectUrls: 0,
    consecutiveEmptySkips: 0
  };

  // Bounded session cache keyed by image URL (cleared on chapter URL change or LRU eviction).
  const sessionCache = new Map();

  // Strictly at most 1 look-ahead prefetch in flight at any moment (MAX_PREFETCH_PAGES = 1).
  let activePrefetch = null;

  let retryCountdownTimer = null;
  let followScrollTimer = null;
  let emptySkipTimer = null;
  let autoNextChapterTimer = null;
  let suppressFollowScrollUntilMs = 0;
  let isCollectingManifest = false;

  const audioEl = new Audio();
  audioEl.preload = "auto";

  let ui = null;
  let intersectionObserver = null;
  let mutationObserver = null;
  let rescanTimer = null;
  let scrollRafId = null;
  let urlPollTimer = null;
  let dragState = null;

  function formatBytes(byteLength) {
    if (!Number.isFinite(byteLength) || byteLength < 0) return "? B";
    if (byteLength < 1024) return `${byteLength} B`;
    if (byteLength < 1024 * 1024) return `${(byteLength / 1024).toFixed(1)} KB`;
    return `${(byteLength / (1024 * 1024)).toFixed(2)} MB`;
  }

  function toAbsoluteHttpUrl(raw) {
    if (!raw || typeof raw !== "string") return "";
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("data:") || trimmed.startsWith("blob:") || trimmed.startsWith("javascript:")) {
      return "";
    }
    try {
      const parsed = new URL(trimmed, location.href);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return "";
      }
      return parsed.href;
    } catch {
      return "";
    }
  }

  function pickHighestResFromSrcset(srcset) {
    if (!srcset || typeof srcset !== "string") return "";
    let bestUrl = "";
    let bestScore = -1;

    const candidates = srcset.split(",");
    for (const part of candidates) {
      const tokens = part.trim().split(/\s+/);
      if (!tokens[0]) continue;
      const candidateUrl = toAbsoluteHttpUrl(tokens[0]);
      if (!candidateUrl) continue;

      let score = 1;
      const descriptor = tokens[1] || "";
      const widthMatch = descriptor.match(/^(\d+)w$/i);
      const densityMatch = descriptor.match(/^([\d.]+)x$/i);
      if (widthMatch) {
        score = Number(widthMatch[1]);
      } else if (densityMatch) {
        score = Number(densityMatch[1]) * 1000;
      }

      if (score > bestScore) {
        bestScore = score;
        bestUrl = candidateUrl;
      }
    }

    return bestUrl;
  }

  function extractCandidateImageUrl(img) {
    // 1. If the image is already decoded at manga-page resolution, prefer the exact
    //    painted URL (currentSrc / src) unless srcset clearly provides a higher-res version.
    const isLoadedHiRes = img.complete && img.naturalWidth >= LIMITS.MIN_PAGE_IMAGE_WIDTH;
    const srcset = img.getAttribute("data-srcset") || img.getAttribute("srcset");
    const bestSrcsetUrl = pickHighestResFromSrcset(srcset);
    if (bestSrcsetUrl && !EXCLUDED_URL_PATTERN.test(bestSrcsetUrl)) {
      return { url: bestSrcsetUrl, hasLazyAttr: Boolean(img.getAttribute("data-srcset")) };
    }

    if (isLoadedHiRes) {
      const paintedUrl = toAbsoluteHttpUrl(img.currentSrc) || toAbsoluteHttpUrl(img.getAttribute("src"));
      if (paintedUrl) {
        return { url: paintedUrl, hasLazyAttr: false };
      }
    }

    // 2. Check explicit high-res / lazy attributes for unloaded images.
    for (const attr of DATA_SRC_ATTRS) {
      const attrVal = img.getAttribute(attr);
      const absUrl = toAbsoluteHttpUrl(attrVal);
      if (absUrl && !EXCLUDED_URL_PATTERN.test(absUrl)) {
        return { url: absUrl, hasLazyAttr: true };
      }
    }

    // 3. Fallback to currentSrc or src.
    const currentSrc = toAbsoluteHttpUrl(img.currentSrc);
    if (currentSrc && !EXCLUDED_URL_PATTERN.test(currentSrc)) {
      return { url: currentSrc, hasLazyAttr: false };
    }

    const src = toAbsoluteHttpUrl(img.getAttribute("src"));
    if (src && !EXCLUDED_URL_PATTERN.test(src)) {
      return { url: src, hasLazyAttr: false };
    }

    return { url: "", hasLazyAttr: false };
  }

  function diagnoseImageRejection(img, inPeerGroup, hasLazyAttr, url) {
    if (!img || !img.isConnected) return "disconnected";
    if (img.closest(".mve-root")) return "mve-ui";

    const style = window.getComputedStyle(img);
    if (style.display === "none") return "display:none";
    if (style.visibility === "hidden") return "visibility:hidden";

    const rect = img.getBoundingClientRect();
    const natW = img.naturalWidth || 0;
    const natH = img.naturalHeight || 0;
    const isLargePortraitOrPage =
      (natW >= 500 && natH >= 500) || (rect.width >= 500 && rect.height >= 500);

    // Only skip chrome/token matches when the image is NOT clearly a large manga page.
    if (!isLargePortraitOrPage) {
      if (img.closest(EXCLUDED_TAG_ANCESTOR_SELECTOR)) return "excluded-tag-ancestor";
      const alt = (img.getAttribute("alt") || "").toLowerCase();
      if (/\b(avatar|icon|logo|emoji|badge|advert|banner)\b/.test(alt)) {
        return "excluded-alt-token";
      }
      let cur = img;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        if (hasExcludedToken(cur)) {
          return `excluded-token:${cur.tagName.toLowerCase()}.${typeof cur.className === "string" ? cur.className : ""}`;
        }
        cur = cur.parentElement;
      }
    }

    if (!url) {
      const rawSrc = img.currentSrc || img.getAttribute("src") || "";
      if (rawSrc.startsWith("blob:")) return "blob-url";
      if (rawSrc.startsWith("data:")) return "data-url";
      if (EXCLUDED_URL_PATTERN.test(rawSrc)) return `excluded-url:${rawSrc.slice(0, 80)}`;
      return "no-http-url";
    }

    if (!isValidMangaPageImage(img, inPeerGroup, hasLazyAttr)) {
      return `size-or-aspect(nat=${natW}x${natH},ren=${Math.round(rect.width)}x${Math.round(rect.height)})`;
    }
    return null;
  }

  function logViewportProbe(label) {
    const cx = Math.round(window.innerWidth / 2);
    const cy = Math.round(window.innerHeight / 2);
    const samplePoints = [
      [cx, cy],
      [Math.round(window.innerWidth * 0.35), cy],
      [Math.round(window.innerWidth * 0.45), cy]
    ];

    const hits = [];
    const seen = new Set();
    for (const [x, y] of samplePoints) {
      const stack = typeof document.elementsFromPoint === "function"
        ? document.elementsFromPoint(x, y)
        : [];
      for (const el of stack) {
        if (seen.has(el) || el.closest?.(".mve-root")) continue;
        const tag = el.tagName ? el.tagName.toLowerCase() : "";
        const bg = window.getComputedStyle(el).backgroundImage;
        const hasBgImg = bg && bg !== "none" && bg.includes("url(");
        if (tag === "img" || tag === "canvas" || tag === "iframe" || hasBgImg) {
          seen.add(el);
          const rect = el.getBoundingClientRect();
          const info = {
            tag,
            rect: `${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}x${Math.round(rect.height)}`,
            className: (typeof el.className === "string" ? el.className : "").slice(0, 80)
          };
          if (tag === "img") {
            const { url, hasLazyAttr } = extractCandidateImageUrl(el);
            info.natural = `${el.naturalWidth}x${el.naturalHeight}`;
            info.currentSrc = (el.currentSrc || "").slice(0, 120);
            info.srcAttr = (el.getAttribute("src") || "").slice(0, 120);
            info.extractedUrl = url.slice(0, 120);
            info.rejection = diagnoseImageRejection(el, true, hasLazyAttr, url);
            info.inPagesIndex = state.pages.findIndex((p) => p.img === el);
          } else if (hasBgImg) {
            info.bgImage = bg.slice(0, 140);
          }
          hits.push(info);
        }
      }
    }

    const totalImgs = document.querySelectorAll("img").length;
    console.info(`[MVE:PROBE] ${label}`, {
      totalDocumentImgs: totalImgs,
      detectedPages: state.pages.length,
      currentPageNumber: state.pages.length ? state.currentPageIndex + 1 : 0,
      viewportCenterHits: hits.slice(0, 10)
    });
  }

  function hasExcludedToken(el) {
    if (!el || el.nodeType !== 1) return false;
    const id = typeof el.id === "string" ? el.id : "";
    const cls = typeof el.className === "string" ? el.className : "";
    if (!id && !cls) return false;
    return EXCLUDED_TOKEN_PATTERN.test(id) || EXCLUDED_TOKEN_PATTERN.test(cls);
  }

  function isExcludedElement(img) {
    if (!img || !img.isConnected) return true;
    if (img.closest(".mve-root")) return true;

    const style = window.getComputedStyle(img);
    if (style.display === "none" || style.visibility === "hidden") {
      return true;
    }

    // Real manga pages are large (e.g. >= 500x500); never drop them due to noisy
    // wrapper class/id tokens (banner, header, modal, etc.).
    const rect = img.getBoundingClientRect();
    const natW = img.naturalWidth || 0;
    const natH = img.naturalHeight || 0;
    const isLargePage = (natW >= 500 && natH >= 500) || (rect.width >= 500 && rect.height >= 500);
    if (isLargePage) {
      return false;
    }

    if (img.closest(EXCLUDED_TAG_ANCESTOR_SELECTOR)) return true;

    const alt = (img.getAttribute("alt") || "").toLowerCase();
    if (/\b(avatar|icon|logo|emoji|badge|advert|banner)\b/.test(alt)) {
      return true;
    }

    let cur = img;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      if (hasExcludedToken(cur)) return true;
      cur = cur.parentElement;
    }

    return false;
  }

  function isValidMangaPageImage(img, inPeerGroup, hasLazyAttr) {
    const rect = img.getBoundingClientRect();
    const naturalWidth = img.naturalWidth || 0;
    const naturalHeight = img.naturalHeight || 0;
    const attrWidth = Number(img.getAttribute("width")) || 0;
    const renderedWidth = Math.round(rect.width);
    const renderedHeight = Math.round(rect.height);

    const minWidth = LIMITS.MIN_PAGE_IMAGE_WIDTH; // 400px

    if (img.complete && naturalWidth > 0) {
      if (naturalWidth < minWidth) return false;
      if (naturalHeight > 0 && naturalWidth / naturalHeight > LIMITS.MAX_BANNER_ASPECT_RATIO) {
        return false;
      }
      if (renderedWidth > 0 && renderedWidth < 120) {
        return false;
      }
      return true;
    }

    // Image not decoded yet (lazy-loaded / still fetching).
    const hintedWidth = Math.max(renderedWidth, attrWidth);
    if (hintedWidth >= minWidth) {
      if (renderedHeight > 0 && renderedWidth / renderedHeight > LIMITS.MAX_BANNER_ASPECT_RATIO) {
        return false;
      }
      return true;
    }

    if (inPeerGroup && (hasLazyAttr || img.loading === "lazy") && (renderedWidth === 0 || renderedWidth >= minWidth)) {
      return true;
    }

    return false;
  }

  function scanMangaPages() {
    const allImgs = Array.from(document.querySelectorAll("img"));
    const verifiedParents = new Set();

    // First pass: find definitely valid page images (>= 400px wide) to identify reader peer groups.
    const passOneCandidates = [];
    for (const img of allImgs) {
      if (isExcludedElement(img)) continue;
      const { url, hasLazyAttr } = extractCandidateImageUrl(img);
      if (!url) continue;
      const validNow = isValidMangaPageImage(img, false, hasLazyAttr);
      if (validNow && img.parentElement) {
        verifiedParents.add(img.parentElement);
        if (img.parentElement.parentElement) {
          verifiedParents.add(img.parentElement.parentElement);
        }
      }
      passOneCandidates.push({ img, url, hasLazyAttr, validNow });
    }

    // Second pass: preserve DOM order, deduplicate URLs, and include unloaded lazy siblings
    // sharing a container with verified manga pages.
    const discovered = [];
    const seenUrls = new Set();
    for (const item of passOneCandidates) {
      if (seenUrls.has(item.url)) continue;
      const parent = item.img.parentElement;
      const inPeerGroup = Boolean(
        parent && (verifiedParents.has(parent) || (parent.parentElement && verifiedParents.has(parent.parentElement)))
      );
      if (!item.validNow && !isValidMangaPageImage(item.img, inPeerGroup, item.hasLazyAttr)) {
        continue;
      }

      seenUrls.add(item.url);
      const rect = item.img.getBoundingClientRect();
      discovered.push({
        pageIndex: discovered.length,
        url: item.url,
        img: item.img,
        naturalWidth: item.img.naturalWidth || null,
        naturalHeight: item.img.naturalHeight || null,
        renderedWidth: Math.round(rect.width) || null,
        renderedHeight: Math.round(rect.height) || null
      });
    }

    // Sort discovered pages by actual document Y position (handles CSS flex/grid ordering).
    discovered.sort((a, b) => {
      const topA = a.img.getBoundingClientRect().top + window.scrollY;
      const topB = b.img.getBoundingClientRect().top + window.scrollY;
      if (Math.abs(topA - topB) > 20) return topA - topB;
      return a.pageIndex - b.pageIndex;
    });
    discovered.forEach((p, idx) => {
      p.pageIndex = idx;
    });

    const previousKey = state.pages.map((p) => p.url).join("|");
    const nextKey = discovered.map((p) => p.url).join("|");
    const listChanged = previousKey !== nextKey;

    state.pages = discovered;
    if (state.pages.length === 0) {
      state.currentPageIndex = 0;
    } else if (state.currentPageIndex >= state.pages.length) {
      state.currentPageIndex = state.pages.length - 1;
    }

    if (listChanged) {
      observePageImages();
      console.info(
        `[MVE] Detected ${state.pages.length} manga page image(s) (min width ${LIMITS.MIN_PAGE_IMAGE_WIDTH}px).`,
        state.pages.map((p) => ({
          page: p.pageIndex + 1,
          natural: p.naturalWidth ? `${p.naturalWidth}x${p.naturalHeight}` : "lazy/pending",
          rendered: p.renderedWidth ? `${p.renderedWidth}x${p.renderedHeight}` : "pending",
          url: p.url
        }))
      );
    }

    // Always re-evaluate which page is actually visible in the viewport.
    updateCurrentPageFromViewport();
    renderUi();
  }

  function observePageImages() {
    if (intersectionObserver) {
      intersectionObserver.disconnect();
    }
    if (typeof IntersectionObserver !== "function" || state.pages.length === 0) {
      return;
    }

    intersectionObserver = new IntersectionObserver(
      () => {
        scheduleViewportIndexUpdate();
      },
      {
        root: null,
        rootMargin: "-15% 0px -15% 0px",
        threshold: [0, 0.25, 0.5, 0.75, 1]
      }
    );

    for (const page of state.pages) {
      if (page.img && page.img.isConnected) {
        intersectionObserver.observe(page.img);
      }
    }
  }

  function updateCurrentPageFromViewport() {
    if (state.pages.length === 0) return;

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const centerX = vw / 2;
    const centerY = vh / 2;
    let bestIndex = state.currentPageIndex;
    let bestScore = -Infinity;

    for (let i = 0; i < state.pages.length; i += 1) {
      const img = state.pages[i].img;
      if (!img || !img.isConnected) continue;

      const rect = img.getBoundingClientRect();
      if (rect.height <= 0 || rect.width <= 0) continue;

      const visibleLeft = Math.max(0, rect.left);
      const visibleRight = Math.min(vw, rect.right);
      const visibleTop = Math.max(0, rect.top);
      const visibleBottom = Math.min(vh, rect.bottom);
      const visibleWidth = Math.max(0, visibleRight - visibleLeft);
      const visibleHeight = Math.max(0, visibleBottom - visibleTop);
      const visibleArea = visibleWidth * visibleHeight;

      if (visibleArea <= 0) continue;

      const crossesCenterY = rect.top <= centerY && rect.bottom >= centerY;
      const containsCenter =
        crossesCenterY && rect.left <= centerX && rect.right >= centerX;
      const dist = Math.hypot((rect.left + rect.right) / 2 - centerX, (rect.top + rect.bottom) / 2 - centerY);

      // Prefer the page spanning the viewport's vertical center (even on left-shifted/DevTools layouts),
      // breaking ties by exact center containment and largest visible area.
      const score =
        (crossesCenterY ? 1e9 : 0) +
        (containsCenter ? 5e8 : 0) +
        visibleArea -
        dist * 10;

      if (score > bestScore) {
        bestScore = score;
        bestIndex = i;
      }
    }

    if (bestIndex !== state.currentPageIndex) {
      state.currentPageIndex = bestIndex;
      renderUi();

      // Follow-Scroll Mode: when manually scrolling to a new page while playing,
      // wait 600ms before cancelling old audio and reading the landed page.
      if (
        state.isPlaying &&
        state.followScroll &&
        bestIndex !== state.activePlaybackPageIndex &&
        Date.now() > suppressFollowScrollUntilMs
      ) {
        scheduleFollowScroll(bestIndex);
      }
    }
  }

  function flashTargetHighlight(img) {
    if (!img || !img.isConnected) return;
    img.classList.add("mve-target-highlight");
    window.setTimeout(() => {
      img.classList.remove("mve-target-highlight");
    }, 900);
  }

  function scheduleViewportIndexUpdate() {
    if (scrollRafId !== null) return;
    scrollRafId = window.requestAnimationFrame(() => {
      scrollRafId = null;
      updateCurrentPageFromViewport();
    });
  }

  function scheduleRescan(delayMs = 300) {
    if (rescanTimer !== null) {
      window.clearTimeout(rescanTimer);
    }
    rescanTimer = window.setTimeout(() => {
      rescanTimer = null;
      scanMangaPages();
    }, delayMs);
  }

  function findVerticalScrollContainer(el) {
    let cur = el ? el.parentElement : null;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const style = window.getComputedStyle(cur);
      const overflowY = style.overflowY;
      if ((overflowY === "auto" || overflowY === "scroll") && cur.scrollHeight > cur.clientHeight + 4) {
        return cur;
      }
      cur = cur.parentElement;
    }
    return null;
  }

  function scrollToPage(index) {
    const page = state.pages[index];
    if (!page || !page.img || !page.img.isConnected) return;
    // Suppress Follow-Scroll briefly while our own smooth scroll animates.
    suppressFollowScrollUntilMs = Date.now() + 950;
    // Scroll vertically ONLY so wide double-page spreads never shift horizontally.
    const container = findVerticalScrollContainer(page.img);
    if (container) {
      const cRect = container.getBoundingClientRect();
      const iRect = page.img.getBoundingClientRect();
      const targetTop = Math.max(0, container.scrollTop + (iRect.top - cRect.top));
      container.scrollTo({ top: targetTop, left: container.scrollLeft, behavior: "smooth" });
    } else {
      const iRect = page.img.getBoundingClientRect();
      const targetTop = Math.max(0, window.scrollY + iRect.top);
      window.scrollTo({ top: targetTop, left: window.scrollX, behavior: "smooth" });
    }
  }

  function clearRetryCountdown() {
    if (retryCountdownTimer !== null) {
      window.clearInterval(retryCountdownTimer);
      retryCountdownTimer = null;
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
    }).catch(() => {
      // Ignore if service worker is asleep.
    });
  }

  function currentVoiceKey() {
    return `${state.maleVoiceName}:${state.femaleVoiceName}`;
  }

  function clearFollowScrollTimer() {
    if (followScrollTimer !== null) {
      window.clearTimeout(followScrollTimer);
      followScrollTimer = null;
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

  function scheduleFollowScroll(targetIndex) {
    clearFollowScrollTimer();
    followScrollTimer = window.setTimeout(() => {
      followScrollTimer = null;
      if (!state.isPlaying || !state.followScroll) return;
      if (Date.now() <= suppressFollowScrollUntilMs) return;
      if (targetIndex === state.activePlaybackPageIndex) return;
      if (targetIndex < 0 || targetIndex >= state.pages.length) return;
      console.info(`[MVE] Follow-Scroll landed on p.${targetIndex + 1}; switching playback.`);
      extractAndPlayPage(targetIndex, { isFollowScroll: true });
    }, LIMITS.FOLLOW_SCROLL_DEBOUNCE_MS);
  }

  function revokeBlobUrl(url) {
    if (!url) return;
    try {
      URL.revokeObjectURL(url);
      state.revokedObjectUrls += 1;
    } catch {
      // Ignore invalid/already-revoked URL.
    }
  }

  function touchCacheEntry(url) {
    const entry = sessionCache.get(url);
    if (!entry) return null;
    entry.lastUsedAt = Date.now();
    return entry;
  }

  function setCacheEntry(url, entry) {
    const existing = sessionCache.get(url);
    if (existing && existing.audioBlobUrl && existing.audioBlobUrl !== entry.audioBlobUrl) {
      if (existing.audioBlobUrl !== state.currentAudioBlobUrl) {
        revokeBlobUrl(existing.audioBlobUrl);
      }
    }
    sessionCache.set(url, { ...entry, url, lastUsedAt: Date.now() });
    enforceCacheCap();
  }

  function enforceCacheCap() {
    const cap = LIMITS.MAX_SESSION_CACHE_ENTRIES;
    while (sessionCache.size > cap) {
      let oldestKey = null;
      let oldestTime = Infinity;
      for (const [key, entry] of sessionCache.entries()) {
        if (key === state.activeAudioUrlKey) continue;
        if (entry.lastUsedAt < oldestTime) {
          oldestTime = entry.lastUsedAt;
          oldestKey = key;
        }
      }
      if (!oldestKey) break;
      const evicted = sessionCache.get(oldestKey);
      sessionCache.delete(oldestKey);
      if (evicted && evicted.audioBlobUrl && evicted.audioBlobUrl !== state.currentAudioBlobUrl) {
        revokeBlobUrl(evicted.audioBlobUrl);
      }
    }
  }

  function clearSessionCache() {
    for (const entry of sessionCache.values()) {
      if (entry.audioBlobUrl && entry.audioBlobUrl !== state.currentAudioBlobUrl) {
        revokeBlobUrl(entry.audioBlobUrl);
      }
    }
    sessionCache.clear();
  }

  function invalidateCachedAudioKeepScripts() {
    for (const entry of sessionCache.values()) {
      if (entry.audioBlobUrl && entry.audioBlobUrl !== state.currentAudioBlobUrl) {
        revokeBlobUrl(entry.audioBlobUrl);
      }
      entry.audioBlobUrl = null;
      entry.audioMimeType = null;
      entry.audioBytes = 0;
      entry.voiceKey = "";
      if (entry.status === "ready") {
        entry.status = "script_only";
      }
    }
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

  function getPrefetchedPageIndex() {
    if (activePrefetch && !activePrefetch.cancelled) {
      return activePrefetch.pageIndex;
    }
    const nextIdx = (state.activePlaybackPageIndex ?? state.currentPageIndex) + 1;
    const nextPage = state.pages[nextIdx];
    if (!nextPage) return null;
    const cached = sessionCache.get(nextPage.url);
    if (cached && cached.status === "ready" && cached.voiceKey === currentVoiceKey()) {
      return nextIdx;
    }
    return null;
  }

  function stopBrowserSpeech() {
    if (window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch {}
    }
    state.usingBrowserSpeech = false;
  }

  function pickBrowserVoices() {
    const voices = (window.speechSynthesis && window.speechSynthesis.getVoices()) || [];
    const enVoices = voices.filter((v) => /^en\b/i.test(v.lang));
    const pool = enVoices.length > 0 ? enVoices : voices;
    if (pool.length === 0) return { male: null, female: null };

    const scoreVoice = (v, hints) => {
      const n = v.name.toLowerCase();
      let score = 0;
      if (/natural|neural|online/i.test(n)) score += 20;
      if (/en-us/i.test(v.lang)) score += 5;
      if (hints.some((h) => n.includes(h))) score += 50;
      return score;
    };

    const maleHints = ["andrew", "brian", "guy", "davis", "eric", "steffan", "christopher", "roger", "ryan", "mark", "david", "daniel", "george", "male"];
    const femaleHints = ["aria", "ava", "jenny", "emma", "michelle", "ana", "sonia", "libby", "zira", "samantha", "karen", "female"];

    const sortedMale = [...pool].sort((a, b) => scoreVoice(b, maleHints) - scoreVoice(a, maleHints));
    const sortedFemale = [...pool].sort((a, b) => scoreVoice(b, femaleHints) - scoreVoice(a, femaleHints));

    const male = sortedMale[0] || null;
    let female = sortedFemale[0] || null;
    if (female && male && female.name === male.name && pool.length > 1) {
      female = sortedFemale.find((v) => v.name !== male.name) || pool.find((v) => v.name !== male.name) || female;
    }
    return { male, female };
  }

  function renderSubtitleItem(item, idx) {
    if (!ui || !ui.subtitlePill) return;
    if (!state.showSubtitles || !item) {
      hideSubtitlePill();
      return;
    }
    state.lastSubtitleIndex = idx;
    const isFemale = item.speaker === "Female";
    ui.subtitleSpeaker.textContent = item.speaker;
    ui.subtitleSpeaker.className = `mve-sub-speaker ${isFemale ? "mve-sub-female" : "mve-sub-male"}`;
    ui.subtitleText.textContent = item.text;
    ui.subtitlePill.classList.remove("mve-hidden");
  }

  function detachAudioElement() {
    stopBrowserSpeech();
    audioEl.onended = null;
    audioEl.onerror = null;
    audioEl.ontimeupdate = null;
    try {
      audioEl.pause();
      audioEl.currentTime = 0;
    } catch {
      // Ignore if media element was not initialized.
    }
    // Only revoke if this blob URL is NOT retained inside sessionCache.
    if (state.currentAudioBlobUrl) {
      let retained = false;
      for (const entry of sessionCache.values()) {
        if (entry.audioBlobUrl === state.currentAudioBlobUrl) {
          retained = true;
          break;
        }
      }
      if (!retained) {
        revokeBlobUrl(state.currentAudioBlobUrl);
      }
      state.currentAudioBlobUrl = null;
    }
    audioEl.removeAttribute("src");
    state.activeAudioUrlKey = null;
    state.isPlaying = false;
    state.isPaused = false;
    state.activePlaybackPageIndex = null;
    state.activeScript = null;
    state.activeSubtitleSchedule = [];
    state.lastSubtitleIndex = -1;
    hideSubtitlePill();
  }

  function buildSubtitleSchedule(script) {
    const lines = Array.isArray(script?.lines) ? script.lines : [];
    if (lines.length === 0) return [];
    const weights = lines.map((line) => {
      const len = typeof line.text === "string" ? line.text.trim().length : 0;
      return Math.max(8, len) + 10; // Small speaker-switch breathing weight.
    });
    const totalWeight = weights.reduce((sum, w) => sum + w, 0) || 1;
    let cursor = 0;
    return lines.map((line, idx) => {
      const startRatio = cursor / totalWeight;
      cursor += weights[idx];
      const endRatio = cursor / totalWeight;
      return {
        speaker: line.speaker === "Female" ? "Female" : "Male",
        text: line.text,
        startRatio,
        endRatio
      };
    });
  }

  function updateSubtitleForTime() {
    if (!ui || !ui.subtitlePill) return;
    if (!state.showSubtitles || state.activeSubtitleSchedule.length === 0 || (!state.isPlaying && !state.isPaused)) {
      hideSubtitlePill();
      return;
    }

    const duration = audioEl.duration;
    let idx = 0;
    if (Number.isFinite(duration) && duration > 0) {
      const ratio = Math.min(0.9999, Math.max(0, audioEl.currentTime / duration));
      for (let i = 0; i < state.activeSubtitleSchedule.length; i += 1) {
        if (ratio >= state.activeSubtitleSchedule[i].startRatio && ratio <= state.activeSubtitleSchedule[i].endRatio) {
          idx = i;
          break;
        }
      }
    }

    if (idx === state.lastSubtitleIndex && !ui.subtitlePill.classList.contains("mve-hidden")) {
      return;
    }
    state.lastSubtitleIndex = idx;
    const item = state.activeSubtitleSchedule[idx];
    if (!item) {
      hideSubtitlePill();
      return;
    }

    const isFemale = item.speaker === "Female";
    ui.subtitleSpeaker.textContent = item.speaker;
    ui.subtitleSpeaker.className = `mve-sub-speaker ${isFemale ? "mve-sub-female" : "mve-sub-male"}`;
    ui.subtitleText.textContent = item.text;
    ui.subtitlePill.classList.remove("mve-hidden");
  }

  function hideSubtitlePill() {
    if (!ui || !ui.subtitlePill) return;
    ui.subtitlePill.classList.add("mve-hidden");
  }

  function base64ToAudioBlobUrl(base64, mimeType = "audio/wav") {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) {
      bytes[i] = binary.charCodeAt(i);
    }
    const blob = new Blob([bytes], { type: mimeType });
    return URL.createObjectURL(blob);
  }

  async function fetchScriptAndAudioForPage(page, options = {}) {
    const {
      isPrefetch = false,
      requestIdPrefix = "p4",
      existingScript = null,
      onStatus = () => {},
      onRequestId = () => {},
      isCancelled = () => false
    } = options;

    const readingOrder = state.readingOrder;
    const orderLabel = readingOrder.toUpperCase();
    const voiceKey = currentVoiceKey();
    let script = existingScript;

    if (!script) {
      onStatus(`Fetching p.${page.pageIndex + 1}…`);
      const imgReqId = `${requestIdPrefix}-img-p${page.pageIndex}-${Date.now()}`;
      onRequestId(imgReqId);
      const imgResponse = await chrome.runtime.sendMessage({
        type: MSG.FETCH_IMAGE_BASE64,
        requestId: imgReqId,
        payload: {
          imageUrl: page.url,
          referer: location.href
        }
      });

      if (isCancelled()) return { cancelled: true };
      if (!imgResponse || !imgResponse.ok) {
        return {
          ok: false,
          error: imgResponse?.error || { code: "IMAGE_FETCH_FAILED", message: "Unknown image fetch failure." }
        };
      }

      const { mimeType, base64, byteLength, finalUrl, width, height } = imgResponse.data;
      if (!isPrefetch) {
        console.info("[MVE] Image fetched for Vision:", {
          pageNumber: page.pageIndex + 1,
          totalPages: state.pages.length,
          readingOrder,
          dimensions: width && height ? `${width}×${height}` : "unknown dims",
          mimeType,
          formattedSize: formatBytes(byteLength),
          finalUrl
        });
      }

      onStatus(`Reading bubbles p.${page.pageIndex + 1} (${orderLabel})…`);
      const visionReqId = `${requestIdPrefix}-vision-p${page.pageIndex}-${Date.now()}`;
      onRequestId(visionReqId);
      const visionResponse = await chrome.runtime.sendMessage({
        type: MSG.EXTRACT_DIALOGUE_SCRIPT,
        requestId: visionReqId,
        payload: {
          imageBase64: base64,
          mimeType,
          pageIndex: page.pageIndex,
          readingOrder,
          chapterHint: document.title || "",
          isPrefetch
        }
      });

      if (isCancelled()) return { cancelled: true };
      onRequestId(null);

      if (!visionResponse || !visionResponse.ok) {
        return {
          ok: false,
          error: visionResponse?.error || { code: "ERROR", message: "Unknown Vision extraction failure." }
        };
      }

      script = visionResponse.data.script;
      if (!isPrefetch) {
        const lineCount = script.lines.length;
        console.info(
          `[MVE] DialogueScript (${visionResponse.data.model}, p.${page.pageIndex + 1}/${state.pages.length}, ${script.reading_order.toUpperCase()}, ${lineCount} line(s)):\n` +
          JSON.stringify(script, null, 2)
        );
      }

      if (!script.is_dialogue_page || script.lines.length === 0) {
        const entry = {
          pageIndex: page.pageIndex,
          url: page.url,
          status: "empty",
          script,
          audioBlobUrl: null,
          audioMimeType: null,
          audioBytes: 0,
          voiceKey: ""
        };
        setCacheEntry(page.url, entry);
        return { ok: true, entry };
      }
    }

    if (state.ttsModel === BROWSER_TTS_MODEL) {
      const entry = {
        pageIndex: page.pageIndex,
        url: page.url,
        status: "browser_ready",
        script,
        audioBlobUrl: null,
        audioMimeType: null,
        audioBytes: 0,
        voiceKey: BROWSER_TTS_MODEL,
        fallbackNote: ""
      };
      setCacheEntry(page.url, entry);
      return { ok: true, entry };
    }

    const lineCount = script.lines.length;
    onStatus(`Generating audio… (${lineCount} ${lineCount === 1 ? "line" : "lines"})`);
    const ttsReqId = `${requestIdPrefix}-tts-p${page.pageIndex}-${Date.now()}`;
    onRequestId(ttsReqId);
    const ttsResponse = await chrome.runtime.sendMessage({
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

    if (!ttsResponse || !ttsResponse.ok) {
      // Save the extracted script so a retry / voice change doesn't re-pay Vision!
      setCacheEntry(page.url, {
        pageIndex: page.pageIndex,
        url: page.url,
        status: "script_only",
        script,
        audioBlobUrl: null,
        audioMimeType: null,
        audioBytes: 0,
        voiceKey: ""
      });
      return {
        ok: false,
        error: ttsResponse?.error || { code: "ERROR", message: "Unknown TTS synthesis failure." }
      };
    }

    if (ttsResponse.data.fallbackToBrowserTts) {
      const entry = {
        pageIndex: page.pageIndex,
        url: page.url,
        status: "browser_ready",
        script,
        audioBlobUrl: null,
        audioMimeType: null,
        audioBytes: 0,
        voiceKey: BROWSER_TTS_MODEL,
        fallbackNote: ttsResponse.data.fallbackFrom && ttsResponse.data.fallbackFrom !== BROWSER_TTS_MODEL
          ? "Edge TTS (quota fallback)"
          : "Edge TTS"
      };
      setCacheEntry(page.url, entry);
      return { ok: true, entry };
    }

    const { mimeType: audioMime, base64: audioBase64, byteLength: audioBytes } = ttsResponse.data;
    const blobUrl = base64ToAudioBlobUrl(audioBase64, audioMime || "audio/wav");

    const entry = {
      pageIndex: page.pageIndex,
      url: page.url,
      status: "ready",
      script,
      audioBlobUrl: blobUrl,
      audioMimeType: audioMime || "audio/wav",
      audioBytes: audioBytes || 0,
      voiceKey,
      usedModel: ttsResponse.data.model || state.ttsModel,
      fallbackFrom: ttsResponse.data.fallbackFrom || null
    };
    setCacheEntry(page.url, entry);
    return { ok: true, entry };
  }

  function maybePrefetchNextPage(currentPageIndex) {
    // Strictly enforce MAX_PREFETCH_PAGES = 1: only look ahead to currentPageIndex + 1.
    if (!state.autoPrefetch || !state.isPlaying) return;
    if (LIMITS.MAX_PREFETCH_PAGES < 1) return;

    const nextIdx = currentPageIndex + 1;
    if (nextIdx >= state.pages.length) return;

    const nextPage = state.pages[nextIdx];
    const cached = sessionCache.get(nextPage.url);
    if (cached && (cached.status === "empty" || (cached.status === "ready" && cached.voiceKey === currentVoiceKey()))) {
      renderUi();
      return;
    }

    if (activePrefetch && !activePrefetch.cancelled) {
      if (activePrefetch.url === nextPage.url) {
        return; // Already prefetching this exact N + 1 page.
      }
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

    console.info(`[MVE:PF] Prefetching next page p.${nextIdx + 1}/${state.pages.length} (cap=1).`);
    renderUi();

    pf.promise = fetchScriptAndAudioForPage(nextPage, {
      isPrefetch: true,
      requestIdPrefix: `pf-${Date.now()}`,
      existingScript: cached && cached.script ? cached.script : null,
      onRequestId: (reqId) => {
        if (!pf.cancelled) pf.requestId = reqId;
      },
      isCancelled: () => pf.cancelled
    })
      .then((result) => {
        if (activePrefetch === pf) activePrefetch = null;
        if (pf.cancelled) return { cancelled: true };
        if (result.ok) {
          console.info(
            `[MVE:PF] Prefetch ready for p.${nextIdx + 1} (${result.entry.status}).`
          );
          // Do NOT chain-prefetch N + 2 even if N + 1 is empty (strict MAX_PREFETCH_PAGES = 1).
        } else {
          console.warn(
            `[MVE:PF] Prefetch failed for p.${nextIdx + 1} (non-fatal):`,
            result.error
          );
        }
        renderUi();
        return result;
      })
      .catch((err) => {
        if (activePrefetch === pf) activePrefetch = null;
        if (!pf.cancelled) {
          console.warn(`[MVE:PF] Prefetch error for p.${nextIdx + 1}:`, err?.message || err);
        }
        renderUi();
        return { ok: false, error: { code: "ERROR", message: err?.message || String(err) } };
      });
  }

  function findNextChapterElement() {
    const candidates = Array.from(document.querySelectorAll("a[href], button"))
      .filter((el) => {
        if (el.closest(".mve-root")) return false;
        if (el.disabled || el.getAttribute("aria-disabled") === "true") return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });

    let match = candidates.find((el) => el.getAttribute("rel") === "next");
    if (!match) {
      match = candidates.find((el) => /next\s*chapter/i.test(el.getAttribute("aria-label") || ""));
    }
    if (!match) {
      match = candidates.find((el) =>
        /^(next|next\s*chapter|ch\.?\s*next)\b/i.test((el.textContent || "").trim())
      );
    }

    if (!match) {
      const curMatch = location.href.match(/chapter-(\d+)/i);
      const curNum = curMatch ? Number(curMatch[1]) : null;
      if (curNum !== null) {
        match = candidates.find((el) => {
          const href = el.getAttribute("href") || "";
          const m = href.match(/chapter-(\d+)/i);
          return m && Number(m[1]) === curNum + 1;
        });
      }
    }

    return match || null;
  }

  function tryClickNextChapterLink() {
    const match = findNextChapterElement();
    if (match) {
      console.info("[MVE] Auto-Next Chapter clicking:", match.getAttribute("href") || match.textContent?.trim());
      match.click();
      return true;
    }

    console.info("[MVE] End of Chapter — no next-chapter link found.");
    state.lastMetaText = "End of Chapter (no next link)";
    renderUi();
    return false;
  }

  function handleEmptyPage(page, runId) {
    state.consecutiveEmptySkips += 1;
    const isLastPage = page.pageIndex + 1 >= state.pages.length;

    if (isLastPage) {
      state.endOfChapter = true;
      state.status = BUBBLE_STATUS.IDLE;
      state.lastMetaText = "End of Chapter";
      renderUi();
      if (state.autoNextChapter) {
        state.lastMetaText = "End of Chapter · opening next…";
        renderUi();
        autoNextChapterTimer = window.setTimeout(() => {
          if (runId !== state.activeRunId) return;
          tryClickNextChapterLink();
        }, 1200);
      }
      return;
    }

    if (state.consecutiveEmptySkips >= LIMITS.MAX_CONSECUTIVE_EMPTY_SKIPS) {
      state.status = BUBBLE_STATUS.IDLE;
      state.lastMetaText = `No dialogue · stopped after ${state.consecutiveEmptySkips} skips`;
      renderUi();
      return;
    }

    const nextIdx = page.pageIndex + 1;
    state.status = BUBBLE_STATUS.LOADING;
    state.lastMetaText = "No dialogue · skipping";
    renderUi();

    clearEmptySkipTimer();
    emptySkipTimer = window.setTimeout(() => {
      emptySkipTimer = null;
      if (runId !== state.activeRunId) return;
      state.currentPageIndex = nextIdx;
      scrollToPage(nextIdx);
      extractAndPlayPage(nextIdx, { isAutoSkip: true });
    }, LIMITS.EMPTY_SKIP_FLASH_MS);
  }

  function startBrowserSpeechEntry(entry, page, runId) {
    if (!window.speechSynthesis) {
      state.status = BUBBLE_STATUS.ERROR;
      state.lastError = "Browser speechSynthesis is unavailable in this browser.";
      state.lastMetaText = state.lastError;
      renderUi();
      return;
    }

    stopBrowserSpeech();
    state.lastScript = entry.script;
    state.activeScript = entry.script;
    state.activeSubtitleSchedule = buildSubtitleSchedule(entry.script);
    state.lastSubtitleIndex = -1;
    state.activeAudioUrlKey = entry.url;
    state.activePlaybackPageIndex = page.pageIndex;
    state.endOfChapter = false;
    state.usingBrowserSpeech = true;

    const { male, female } = pickBrowserVoices();
    const lines = state.activeSubtitleSchedule;
    let lineIdx = 0;

    state.isPlaying = true;
    state.isPaused = false;
    state.status = BUBBLE_STATUS.PLAYING;
    state.lastError = null;
    state.lastMetaText = `Playing p.${page.pageIndex + 1} (${entry.script.reading_order.toUpperCase()}) · ${entry.fallbackNote || "Edge TTS"}`;
    renderUi();
    maybePrefetchNextPage(page.pageIndex);

    const speakNext = () => {
      if (runId !== state.activeRunId || !state.usingBrowserSpeech) return;
      if (lineIdx >= lines.length) {
        const finishedIdx = page.pageIndex;
        const finishedOrder = entry.script.reading_order.toUpperCase();
        detachAudioElement();
        if (state.autoAdvance) {
          if (finishedIdx + 1 < state.pages.length) {
            const nextIdx = finishedIdx + 1;
            state.currentPageIndex = nextIdx;
            scrollToPage(nextIdx);
            extractAndPlayPage(nextIdx, { isAutoAdvance: true });
            return;
          }
          state.endOfChapter = true;
          state.status = BUBBLE_STATUS.IDLE;
          state.lastMetaText = "End of Chapter";
          renderUi();
          if (state.autoNextChapter) {
            state.lastMetaText = "End of Chapter · opening next…";
            renderUi();
            autoNextChapterTimer = window.setTimeout(() => {
              if (runId !== state.activeRunId) return;
              tryClickNextChapterLink();
            }, 1200);
          }
          return;
        }
        state.status = BUBBLE_STATUS.IDLE;
        state.lastMetaText = `Finished p.${finishedIdx + 1} (${finishedOrder})`;
        renderUi();
        return;
      }

      const currentIdx = lineIdx;
      const item = lines[currentIdx];
      lineIdx += 1;

      const utter = new SpeechSynthesisUtterance(item.text);
      utter.rate = state.playbackRate;
      const chosenVoice = item.speaker === "Female" ? female : male;
      if (chosenVoice) {
        utter.voice = chosenVoice;
        utter.lang = chosenVoice.lang || "en-US";
      } else {
        utter.lang = "en-US";
      }

      utter.onstart = () => {
        if (runId !== state.activeRunId) return;
        renderSubtitleItem(item, currentIdx);
      };
      utter.onend = () => {
        if (runId !== state.activeRunId) return;
        speakNext();
      };
      utter.onerror = (evt) => {
        if (runId !== state.activeRunId) return;
        if (evt.error === "canceled" || evt.error === "interrupted") return;
        speakNext();
      };

      renderSubtitleItem(item, currentIdx);
      window.speechSynthesis.speak(utter);
    };

    speakNext();
  }

  async function startAudioEntry(entry, page, runId, fromCacheLabel) {
    if (entry.status === "browser_ready") {
      startBrowserSpeechEntry(entry, page, runId);
      return;
    }
    state.lastScript = entry.script;
    state.activeScript = entry.script;
    state.activeSubtitleSchedule = buildSubtitleSchedule(entry.script);
    state.lastSubtitleIndex = -1;
    state.currentAudioBlobUrl = entry.audioBlobUrl;
    state.activeAudioUrlKey = entry.url;
    state.activePlaybackPageIndex = page.pageIndex;
    state.endOfChapter = false;

    audioEl.src = entry.audioBlobUrl;
    audioEl.playbackRate = state.playbackRate;

    audioEl.ontimeupdate = () => {
      if (runId !== state.activeRunId) return;
      updateSubtitleForTime();
    };

    audioEl.onended = () => {
      if (runId !== state.activeRunId) return;
      const finishedIdx = page.pageIndex;
      const finishedOrder = entry.script.reading_order.toUpperCase();
      detachAudioElement();

      if (state.autoAdvance) {
        if (finishedIdx + 1 < state.pages.length) {
          const nextIdx = finishedIdx + 1;
          state.currentPageIndex = nextIdx;
          scrollToPage(nextIdx);
          extractAndPlayPage(nextIdx, { isAutoAdvance: true });
          return;
        }
        state.endOfChapter = true;
        state.status = BUBBLE_STATUS.IDLE;
        state.lastMetaText = "End of Chapter";
        renderUi();
        if (state.autoNextChapter) {
          state.lastMetaText = "End of Chapter · opening next…";
          renderUi();
          autoNextChapterTimer = window.setTimeout(() => {
            if (runId !== state.activeRunId) return;
            tryClickNextChapterLink();
          }, 1200);
        }
        return;
      }

      state.status = BUBBLE_STATUS.IDLE;
      state.lastMetaText = `Finished p.${finishedIdx + 1} (${finishedOrder})`;
      renderUi();
    };

    audioEl.onerror = () => {
      if (runId !== state.activeRunId) return;
      const mediaErr = audioEl.error?.message || `MediaError code ${audioEl.error?.code ?? "unknown"}`;
      detachAudioElement();
      state.status = BUBBLE_STATUS.ERROR;
      state.lastError = `Audio playback failed: ${mediaErr}`;
      state.lastMetaText = state.lastError;
      console.error("[MVE] HTMLAudioElement error:", audioEl.error);
      renderUi();
    };

    try {
      await audioEl.play();
    } catch (err) {
      if (runId !== state.activeRunId) return;
      state.isPlaying = false;
      state.isPaused = true;
      state.status = BUBBLE_STATUS.ERROR;
      state.lastError = `Playback blocked by browser (${err?.message || "autoplay"}). Click Resume.`;
      state.lastMetaText = state.lastError;
      renderUi();
      return;
    }

    if (runId !== state.activeRunId) {
      detachAudioElement();
      return;
    }

    state.isPlaying = true;
    state.isPaused = false;
    state.status = BUBBLE_STATUS.PLAYING;
    state.lastError = null;
    const fallbackTag = entry.fallbackFrom && entry.usedModel
      ? ` · ${entry.usedModel.replace(/-preview$/, "").replace(/^gemini-/, "")}`
      : "";
    state.lastMetaText = `Playing p.${page.pageIndex + 1} (${entry.script.reading_order.toUpperCase()})${fallbackTag}${fromCacheLabel ? " · cached" : ""}`;
    updateSubtitleForTime();
    renderUi();

    // Immediately kick off strictly 1-page look-ahead prefetch while N plays.
    maybePrefetchNextPage(page.pageIndex);
  }

  async function extractAndPlayPage(pageIndex, opts = {}) {
    const isAutoSkip = Boolean(opts.isAutoSkip);
    const page = state.pages[pageIndex];
    if (!page) {
      detachAudioElement();
      state.status = BUBBLE_STATUS.ERROR;
      state.lastError = "No manga page images (>= 400px wide) found on this page.";
      state.lastMetaText = state.lastError;
      renderUi();
      return null;
    }

    if (!isAutoSkip) {
      state.consecutiveEmptySkips = 0;
    }

    clearFollowScrollTimer();
    clearEmptySkipTimer();
    clearAutoNextChapterTimer();
    cancelActiveRequest();
    detachAudioElement();

    // Keep activePrefetch ONLY if it is already loading THIS target page (attach instead of duplicating!).
    let attachedPrefetch = null;
    if (activePrefetch && !activePrefetch.cancelled && activePrefetch.url === page.url) {
      attachedPrefetch = activePrefetch;
      console.info(`[MVE:PF] Attaching to in-flight prefetch for p.${page.pageIndex + 1}.`);
    } else {
      cancelActivePrefetch();
    }

    state.currentPageIndex = pageIndex;
    state.endOfChapter = false;
    flashTargetHighlight(page.img);

    const runId = ++state.activeRunId;
    const cached = touchCacheEntry(page.url);

    // Cache HIT (Browser / Edge TTS with extracted script): instant 0-API-call playback!
    if (cached && cached.script && state.ttsModel === BROWSER_TTS_MODEL && cached.status !== "empty") {
      startBrowserSpeechEntry(cached, page, runId);
      return cached.script;
    }

    // Cache HIT (full audio ready with matching voices): instant 0-API-call playback!
    if (cached && cached.status === "ready" && cached.audioBlobUrl && cached.voiceKey === currentVoiceKey()) {
      console.info(`[MVE:CACHE] Instant hit for p.${page.pageIndex + 1} (0 API calls).`);
      await startAudioEntry(cached, page, runId, true);
      return cached.script;
    }

    // Cache HIT (known empty page): skip cleanly with 0 API calls!
    if (cached && cached.status === "empty") {
      console.info(`[MVE:CACHE] Known empty p.${page.pageIndex + 1}; skipping.`);
      state.lastScript = cached.script;
      handleEmptyPage(page, runId);
      return cached.script;
    }

    state.status = BUBBLE_STATUS.LOADING;
    state.lastError = null;
    state.lastMetaText = attachedPrefetch
      ? `Finishing prefetch p.${page.pageIndex + 1}…`
      : `Fetching p.${page.pageIndex + 1}…`;
    renderUi();

    let result;
    try {
      if (attachedPrefetch) {
        result = await attachedPrefetch.promise;
      } else {
        result = await fetchScriptAndAudioForPage(page, {
          isPrefetch: false,
          requestIdPrefix: `p4-r${runId}`,
          existingScript: cached && cached.script ? cached.script : null,
          onStatus: (text) => {
            if (runId !== state.activeRunId) return;
            state.lastMetaText = text;
            renderUi();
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
      if (runId !== state.activeRunId) return null;
      result = { ok: false, error: { code: "ERROR", message: err?.message || String(err) } };
    }

    if (runId !== state.activeRunId || !result || result.cancelled) {
      return null;
    }
    clearRetryCountdown();
    state.activeRequestId = null;

    if (!result.ok) {
      const errCode = result.error?.code || "ERROR";
      const errMsg = result.error?.message || "Unknown failure.";
      if (errCode === "CANCELLED") {
        state.status = BUBBLE_STATUS.IDLE;
        state.lastMetaText = `Cancelled · p.${page.pageIndex + 1}`;
        renderUi();
        return null;
      }
      state.status = BUBBLE_STATUS.ERROR;
      state.lastError = `${errCode}: ${errMsg}`;
      state.lastMetaText = `${errCode}: ${errMsg}`;
      console.error("[MVE] Playback pipeline error:", result.error);
      renderUi();
      return null;
    }

    const entry = result.entry;
    if (entry.status === "empty") {
      state.lastScript = entry.script;
      handleEmptyPage(page, runId);
      return entry.script;
    }

    state.consecutiveEmptySkips = 0;
    await startAudioEntry(entry, page, runId, false);
    return entry.script;
  }

  async function handlePlayPauseClick() {
    if (state.status === BUBBLE_STATUS.LOADING) {
      handleStopClick();
      return;
    }

    if (state.usingBrowserSpeech && window.speechSynthesis) {
      if (state.isPlaying && !window.speechSynthesis.paused) {
        window.speechSynthesis.pause();
        state.isPlaying = false;
        state.isPaused = true;
        state.status = BUBBLE_STATUS.IDLE;
        state.lastMetaText = `Paused · p.${state.currentPageIndex + 1} (${state.readingOrder.toUpperCase()}) · Edge TTS`;
        renderUi();
        return;
      }
      if (state.isPaused && window.speechSynthesis.paused) {
        window.speechSynthesis.resume();
        state.isPlaying = true;
        state.isPaused = false;
        state.status = BUBBLE_STATUS.PLAYING;
        state.lastMetaText = `Playing p.${state.currentPageIndex + 1} (${state.readingOrder.toUpperCase()}) · Edge TTS`;
        renderUi();
        return;
      }
    }

    if (state.isPlaying && !audioEl.paused) {
      audioEl.pause();
      state.isPlaying = false;
      state.isPaused = true;
      state.status = BUBBLE_STATUS.IDLE;
      state.lastMetaText = `Paused · p.${state.currentPageIndex + 1} (${state.readingOrder.toUpperCase()})`;
      updateSubtitleForTime();
      renderUi();
      return;
    }

    if (state.isPaused && state.currentAudioBlobUrl) {
      try {
        await audioEl.play();
        state.isPlaying = true;
        state.isPaused = false;
        state.status = BUBBLE_STATUS.PLAYING;
        state.lastError = null;
        state.lastMetaText = `Playing p.${state.currentPageIndex + 1} (${state.readingOrder.toUpperCase()})`;
        updateSubtitleForTime();
        renderUi();
        maybePrefetchNextPage(state.activePlaybackPageIndex ?? state.currentPageIndex);
      } catch (err) {
        state.status = BUBBLE_STATUS.ERROR;
        state.lastError = `Resume failed: ${err?.message || String(err)}`;
        state.lastMetaText = state.lastError;
        renderUi();
      }
      return;
    }

    scanMangaPages();
    logViewportProbe("onPlayClick");
    if (state.pages.length === 0) {
      state.status = BUBBLE_STATUS.ERROR;
      state.lastError = `No images >= ${LIMITS.MIN_PAGE_IMAGE_WIDTH}px wide found.`;
      state.lastMetaText = state.lastError;
      renderUi();
      return;
    }

    state.forceExpandedWhilePlaying = false;
    extractAndPlayPage(state.currentPageIndex);
  }

  function handleStopClick() {
    state.activeRunId += 1;
    state.forceExpandedWhilePlaying = false;
    clearFollowScrollTimer();
    clearEmptySkipTimer();
    clearAutoNextChapterTimer();
    cancelActiveRequest();
    cancelActivePrefetch();
    detachAudioElement();
    state.status = BUBBLE_STATUS.IDLE;
    state.lastError = null;
    state.lastMetaText = `Stopped · p.${state.currentPageIndex + 1} (${state.readingOrder.toUpperCase()})`;
    renderUi();
  }

  function handleJumpRelative(delta) {
    if (state.pages.length === 0) {
      scanMangaPages();
      if (state.pages.length === 0) return;
    }
    const baseIdx = state.activePlaybackPageIndex ?? state.currentPageIndex;
    const nextIdx = Math.min(state.pages.length - 1, Math.max(0, baseIdx + delta));
    const wasActive = state.isPlaying || state.status === BUBBLE_STATUS.LOADING;

    state.activeRunId += 1;
    clearFollowScrollTimer();
    clearEmptySkipTimer();
    clearAutoNextChapterTimer();
    cancelActiveRequest();
    detachAudioElement();

    state.currentPageIndex = nextIdx;
    state.endOfChapter = false;
    state.lastError = null;
    scrollToPage(nextIdx);

    if (wasActive) {
      extractAndPlayPage(nextIdx);
    } else {
      state.status = BUBBLE_STATUS.IDLE;
      state.lastMetaText = `Selected p.${nextIdx + 1}/${state.pages.length} · click Play`;
      renderUi();
    }
  }

  function handlePrevPageClick() {
    handleJumpRelative(-1);
  }

  function handleNextPageClick() {
    handleJumpRelative(1);
  }

  function setPlaybackRate(nextRate, persist = true) {
    const num = Number(nextRate);
    if (!Number.isFinite(num)) return;
    const clamped = Math.min(2.0, Math.max(0.5, Math.round(num * 100) / 100));
    state.playbackRate = clamped;
    audioEl.playbackRate = clamped;
    if (ui && ui.speedSelect) {
      ui.speedSelect.value = String(clamped);
    }
    if (persist) {
      chrome.runtime.sendMessage({
        type: MSG.SAVE_SETTINGS,
        payload: { playbackRate: clamped }
      }).catch(() => {});
    }
    renderUi();
  }

  function stepPlaybackRate(delta) {
    const idx = PLAYBACK_RATES.indexOf(state.playbackRate);
    const cur = idx >= 0 ? idx : 0;
    const nextIdx = Math.min(PLAYBACK_RATES.length - 1, Math.max(0, cur + delta));
    setPlaybackRate(PLAYBACK_RATES[nextIdx], true);
  }

  function handleDirectionToggle() {
    state.readingOrder =
      state.readingOrder === READING_ORDERS.RTL ? READING_ORDERS.LTR : READING_ORDERS.RTL;
    const label = state.readingOrder === READING_ORDERS.RTL ? "RTL Manga" : "LTR Comic";
    state.lastMetaText = `Direction set to ${label}`;
    console.info("[MVE] Reading direction toggled:", state.readingOrder);
    chrome.runtime.sendMessage({
      type: MSG.SAVE_SETTINGS,
      payload: { readingOrder: state.readingOrder }
    }).catch(() => {});
    renderUi();
  }

  function clampBubbleToViewport() {
    if (!ui || !ui.root) return;
    const rect = ui.root.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return;

    const margin = 8;
    const maxLeft = Math.max(margin, window.innerWidth - rect.width - margin);
    const maxTop = Math.max(margin, window.innerHeight - rect.height - margin);

    const hasInlinePos = ui.root.style.left !== "" && ui.root.style.top !== "";
    if (!hasInlinePos) return;

    const clampedLeft = Math.min(Math.max(margin, rect.left), maxLeft);
    const clampedTop = Math.min(Math.max(margin, rect.top), maxTop);

    ui.root.style.left = `${clampedLeft}px`;
    ui.root.style.top = `${clampedTop}px`;
    ui.root.style.right = "auto";
    ui.root.style.bottom = "auto";
  }

  function bindDrag(handleEl, rootEl, onClickWithoutDrag) {
    handleEl.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      if (event.target.closest("button") && event.target.closest("button") !== handleEl) {
        return;
      }
      const rect = rootEl.getBoundingClientRect();
      dragState = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originLeft: rect.left,
        originTop: rect.top,
        moved: false
      };
      handleEl.setPointerCapture(event.pointerId);
    });

    handleEl.addEventListener("pointermove", (event) => {
      if (!dragState || event.pointerId !== dragState.pointerId) return;
      const dx = event.clientX - dragState.startX;
      const dy = event.clientY - dragState.startY;
      if (!dragState.moved && Math.hypot(dx, dy) < 5) return;

      dragState.moved = true;
      rootEl.classList.add("mve-dragging");

      const rect = rootEl.getBoundingClientRect();
      const margin = 8;
      const maxLeft = Math.max(margin, window.innerWidth - rect.width - margin);
      const maxTop = Math.max(margin, window.innerHeight - rect.height - margin);

      const nextLeft = Math.min(Math.max(margin, dragState.originLeft + dx), maxLeft);
      const nextTop = Math.min(Math.max(margin, dragState.originTop + dy), maxTop);

      rootEl.style.left = `${nextLeft}px`;
      rootEl.style.top = `${nextTop}px`;
      rootEl.style.right = "auto";
      rootEl.style.bottom = "auto";
    });

    const endDrag = (event) => {
      if (!dragState || event.pointerId !== dragState.pointerId) return;
      const wasDrag = dragState.moved;
      dragState = null;
      rootEl.classList.remove("mve-dragging");
      if (handleEl.hasPointerCapture(event.pointerId)) {
        handleEl.releasePointerCapture(event.pointerId);
      }
      if (!wasDrag && typeof onClickWithoutDrag === "function") {
        onClickWithoutDrag();
      }
    };

    handleEl.addEventListener("pointerup", endDrag);
    handleEl.addEventListener("pointercancel", endDrag);
  }

  function createBubbleUi() {
    const root = document.createElement("div");
    root.className = "mve-root";
    root.setAttribute("role", "region");
    root.setAttribute("aria-label", "Manga Voice Reader");

    // Collapsed / Minimal Playing Pill.
    const pillWrap = document.createElement("div");
    pillWrap.className = "mve-pill-wrap";

    const collapsedBtn = document.createElement("button");
    collapsedBtn.type = "button";
    collapsedBtn.className = "mve-pill-btn";
    collapsedBtn.title = "Expand Manga Voice controls (drag to move)";

    const collapsedDot = document.createElement("span");
    collapsedDot.className = "mve-status-dot";
    const collapsedLabel = document.createElement("span");
    collapsedLabel.className = "mve-pill-label";
    collapsedLabel.textContent = "MVE";
    collapsedBtn.append(collapsedDot, collapsedLabel);

    const pillPauseBtn = document.createElement("button");
    pillPauseBtn.type = "button";
    pillPauseBtn.className = "mve-pill-pause-btn mve-hidden";
    pillPauseBtn.title = "Pause playback";
    pillPauseBtn.setAttribute("aria-label", "Pause playback");
    pillPauseBtn.textContent = "⏸";

    pillWrap.append(collapsedBtn, pillPauseBtn);

    // Expanded panel.
    const panel = document.createElement("div");
    panel.className = "mve-panel";

    const header = document.createElement("div");
    header.className = "mve-header";
    header.title = "Drag to reposition";

    const headerTitleGroup = document.createElement("div");
    headerTitleGroup.className = "mve-title-group";
    const statusDot = document.createElement("span");
    statusDot.className = "mve-status-dot";
    const title = document.createElement("span");
    title.className = "mve-title";
    title.textContent = "Manga Voice";
    const pageBadge = document.createElement("span");
    pageBadge.className = "mve-page-badge";
    pageBadge.textContent = "0/0";
    const chapterBadge = document.createElement("span");
    chapterBadge.className = "mve-chapter-badge mve-hidden";
    chapterBadge.textContent = "End of Chapter";
    headerTitleGroup.append(statusDot, title, pageBadge, chapterBadge);

    const collapseBtn = document.createElement("button");
    collapseBtn.type = "button";
    collapseBtn.className = "mve-icon-btn mve-collapse-btn";
    collapseBtn.title = "Collapse bubble";
    collapseBtn.setAttribute("aria-label", "Collapse bubble");
    collapseBtn.textContent = "–";

    header.append(headerTitleGroup, collapseBtn);

    const controlsRow = document.createElement("div");
    controlsRow.className = "mve-controls";

    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.className = "mve-btn mve-nav-btn";
    prevBtn.title = "Previous page (ArrowLeft / J)";
    prevBtn.setAttribute("aria-label", "Previous page");
    prevBtn.textContent = "‹";

    const playBtn = document.createElement("button");
    playBtn.type = "button";
    playBtn.className = "mve-btn mve-play-btn";
    playBtn.title = "Play / Pause (Space)";
    playBtn.setAttribute("aria-label", "Play");
    playBtn.textContent = "▶ Play";

    const stopBtn = document.createElement("button");
    stopBtn.type = "button";
    stopBtn.className = "mve-btn mve-stop-btn";
    stopBtn.title = "Stop & cancel";
    stopBtn.setAttribute("aria-label", "Stop");
    stopBtn.textContent = "■";

    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.className = "mve-btn mve-nav-btn";
    nextBtn.title = "Next page (ArrowRight / K)";
    nextBtn.setAttribute("aria-label", "Next page");
    nextBtn.textContent = "›";

    controlsRow.append(prevBtn, playBtn, stopBtn, nextBtn);

    const secondaryRow = document.createElement("div");
    secondaryRow.className = "mve-secondary-row";

    const directionBtn = document.createElement("button");
    directionBtn.type = "button";
    directionBtn.className = "mve-btn mve-dir-btn";
    directionBtn.title = "Toggle reading direction";
    directionBtn.textContent = "RTL Manga";

    const speedSelect = document.createElement("select");
    speedSelect.className = "mve-speed-select";
    speedSelect.title = "Playback speed ([ / ])";
    speedSelect.setAttribute("aria-label", "Playback speed");
    for (const rate of PLAYBACK_RATES) {
      const opt = document.createElement("option");
      opt.value = String(rate);
      opt.textContent = `${Number.isInteger(rate * 10) ? rate.toFixed(1) : rate.toFixed(2)}x`;
      speedSelect.appendChild(opt);
    }
    speedSelect.value = String(state.playbackRate);

    const prefetchTag = document.createElement("span");
    prefetchTag.className = "mve-prefetch-tag";
    prefetchTag.textContent = "";

    secondaryRow.append(directionBtn, speedSelect, prefetchTag);

    const metaLine = document.createElement("div");
    metaLine.className = "mve-meta";
    metaLine.textContent = state.lastMetaText;

    panel.append(header, controlsRow, secondaryRow, metaLine);
    root.append(pillWrap, panel);
    document.body.appendChild(root);

    // Compact Live Subtitle Pill (bottom-center).
    const subtitlePill = document.createElement("div");
    subtitlePill.className = "mve-subtitle-pill mve-hidden";
    subtitlePill.setAttribute("aria-live", "polite");
    const subtitleSpeaker = document.createElement("span");
    subtitleSpeaker.className = "mve-sub-speaker";
    const subtitleText = document.createElement("span");
    subtitleText.className = "mve-sub-text";
    subtitlePill.append(subtitleSpeaker, subtitleText);
    document.body.appendChild(subtitlePill);

    // Events.
    collapseBtn.addEventListener("click", () => {
      state.expanded = false;
      state.forceExpandedWhilePlaying = false;
      renderUi();
    });
    prevBtn.addEventListener("click", handlePrevPageClick);
    playBtn.addEventListener("click", handlePlayPauseClick);
    pillPauseBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      handlePlayPauseClick();
    });
    stopBtn.addEventListener("click", handleStopClick);
    nextBtn.addEventListener("click", handleNextPageClick);
    directionBtn.addEventListener("click", handleDirectionToggle);
    speedSelect.addEventListener("change", () => {
      setPlaybackRate(Number(speedSelect.value), true);
    });

    bindDrag(header, root);
    bindDrag(collapsedBtn, root, () => {
      state.expanded = true;
      if (state.isPlaying) {
        state.forceExpandedWhilePlaying = true;
      }
      renderUi();
      clampBubbleToViewport();
    });

    ui = {
      root,
      pillWrap,
      collapsedBtn,
      collapsedDot,
      collapsedLabel,
      pillPauseBtn,
      panel,
      statusDot,
      pageBadge,
      chapterBadge,
      prevBtn,
      playBtn,
      stopBtn,
      nextBtn,
      directionBtn,
      speedSelect,
      prefetchTag,
      metaLine,
      subtitlePill,
      subtitleSpeaker,
      subtitleText
    };

    renderUi();
  }

  function renderUi() {
    if (!ui) return;

    const total = state.pages.length;
    const currentNum = total > 0 ? state.currentPageIndex + 1 : 0;
    const pageText = `${currentNum}/${total}`;
    const statusClass = `mve-status-${state.status}`;

    const autoMinimal =
      state.isPlaying && state.minimalBubbleMode && !state.forceExpandedWhilePlaying;
    const showExpanded = state.expanded && !autoMinimal;

    ui.root.classList.toggle("mve-expanded", showExpanded);
    ui.root.classList.toggle("mve-collapsed", !showExpanded);

    ui.statusDot.className = `mve-status-dot ${statusClass}`;
    ui.collapsedDot.className = `mve-status-dot ${statusClass}`;
    ui.statusDot.title = `Status: ${state.status}`;
    ui.collapsedDot.title = `Status: ${state.status}`;

    ui.pageBadge.textContent = pageText;
    ui.collapsedLabel.textContent = total > 0 ? pageText : "MVE";
    ui.pillPauseBtn.classList.toggle("mve-hidden", !state.isPlaying);
    ui.chapterBadge.classList.toggle("mve-hidden", !state.endOfChapter);

    const isLoading = state.status === BUBBLE_STATUS.LOADING;
    // Phase 4 cleanup: keep only ONE cancel/stop control (the ■ Stop button) while loading.
    ui.playBtn.disabled = isLoading;
    if (isLoading) {
      ui.playBtn.textContent = "Loading…";
      ui.playBtn.setAttribute("aria-label", "Loading");
    } else if (state.isPlaying) {
      ui.playBtn.textContent = "⏸ Pause";
      ui.playBtn.setAttribute("aria-label", "Pause");
    } else if (state.isPaused && (state.currentAudioBlobUrl || state.usingBrowserSpeech)) {
      ui.playBtn.textContent = "▶ Resume";
      ui.playBtn.setAttribute("aria-label", "Resume");
    } else {
      ui.playBtn.textContent = "▶ Play";
      ui.playBtn.setAttribute("aria-label", "Play");
    }
    ui.playBtn.classList.toggle("mve-is-active", state.isPlaying);
    ui.stopBtn.disabled = !isLoading && !state.isPlaying && !state.isPaused && !state.currentAudioBlobUrl && !state.usingBrowserSpeech;

    ui.prevBtn.disabled = total === 0 || state.currentPageIndex <= 0;
    ui.nextBtn.disabled = total === 0 || state.currentPageIndex >= total - 1;

    const isRtl = state.readingOrder === READING_ORDERS.RTL;
    ui.directionBtn.textContent = isRtl ? "RTL Manga" : "LTR Comic";
    ui.directionBtn.setAttribute("aria-pressed", isRtl ? "true" : "false");
    ui.directionBtn.classList.toggle("mve-dir-ltr", !isRtl);

    if (String(ui.speedSelect.value) !== String(state.playbackRate)) {
      ui.speedSelect.value = String(state.playbackRate);
    }

    const pfIdx = getPrefetchedPageIndex();
    if (activePrefetch && !activePrefetch.cancelled) {
      ui.prefetchTag.textContent = `PF p.${activePrefetch.pageIndex + 1}…`;
    } else if (pfIdx !== null) {
      ui.prefetchTag.textContent = `PF p.${pfIdx + 1} ✓`;
    } else {
      ui.prefetchTag.textContent = "";
    }

    ui.metaLine.textContent = state.lastMetaText;
    const isError = state.status === BUBBLE_STATUS.ERROR;
    ui.metaLine.classList.toggle("mve-meta-error", isError);
    const currentPage = state.pages[state.currentPageIndex];
    ui.metaLine.title = isError
      ? (state.lastError || state.lastMetaText)
      : (currentPage ? `${state.lastMetaText}\n${currentPage.url}` : state.lastMetaText);
  }

  function startObservers() {
    mutationObserver = new MutationObserver(() => {
      scheduleRescan(350);
    });
    mutationObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src", "srcset", "data-src", "data-original", "data-lazy-src"]
    });

    // Capture scroll events from BOTH window and nested overflow-y reader containers.
    document.addEventListener("scroll", scheduleViewportIndexUpdate, { capture: true, passive: true });
    window.addEventListener("resize", () => {
      clampBubbleToViewport();
      scheduleViewportIndexUpdate();
    }, { passive: true });

    window.addEventListener("load", () => {
      scheduleRescan(150);
    });

    // Image load events do not bubble; capture phase re-validates lazy pages once decoded.
    document.addEventListener(
      "load",
      (event) => {
        if (event.target && event.target.tagName === "IMG") {
          scheduleRescan(250);
        }
      },
      true
    );

    // Catch SPA chapter navigation changes on comix.li.
    urlPollTimer = window.setInterval(() => {
      if (location.href !== state.lastUrl) {
        state.lastUrl = location.href;
        state.activeRunId += 1;
        state.forceExpandedWhilePlaying = false;
        clearFollowScrollTimer();
        clearEmptySkipTimer();
        clearAutoNextChapterTimer();
        cancelActiveRequest();
        cancelActivePrefetch();
        detachAudioElement();
        clearSessionCache();
        state.status = BUBBLE_STATUS.IDLE;
        state.currentPageIndex = 0;
        state.pages = [];
        state.endOfChapter = false;
        state.lastScript = null;
        state.lastMetaText = "Page changed — rescanning…";
        renderUi();
        scheduleRescan(300);
      }
    }, 800);

    // Keyboard shortcuts (ignored while typing inside inputs/textareas/selects/contentEditable
    // or while collectFullChapterManifest is dispatching synthetic navigation keys).
    document.addEventListener("keydown", (event) => {
      if (isCollectingManifest) return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }

      if (event.code === "Space") {
        if (state.pages.length === 0) return;
        event.preventDefault();
        handlePlayPauseClick();
      } else if (event.key === "ArrowLeft" || event.key === "j" || event.key === "J") {
        if (state.pages.length === 0) return;
        event.preventDefault();
        handlePrevPageClick();
      } else if (event.key === "ArrowRight" || event.key === "k" || event.key === "K") {
        if (state.pages.length === 0) return;
        event.preventDefault();
        handleNextPageClick();
      } else if (event.key === "[") {
        event.preventDefault();
        stepPlaybackRate(-1);
      } else if (event.key === "]") {
        event.preventDefault();
        stepPlaybackRate(1);
      }
    });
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
      setPlaybackRate(next.playbackRate, false);
    }
    if (next.readingOrder === "ltr" || next.readingOrder === "rtl") {
      state.readingOrder = next.readingOrder;
    }
    if (typeof next.autoAdvance === "boolean") {
      state.autoAdvance = next.autoAdvance;
    }
    if (typeof next.autoPrefetch === "boolean") {
      state.autoPrefetch = next.autoPrefetch;
      if (!state.autoPrefetch) cancelActivePrefetch();
    }
    if (typeof next.followScroll === "boolean") {
      state.followScroll = next.followScroll;
      if (!state.followScroll) clearFollowScrollTimer();
    }
    if (typeof next.showSubtitles === "boolean") {
      state.showSubtitles = next.showSubtitles;
      updateSubtitleForTime();
    }
    if (typeof next.minimalBubbleMode === "boolean") {
      state.minimalBubbleMode = next.minimalBubbleMode;
    }
    if (typeof next.autoNextChapter === "boolean") {
      state.autoNextChapter = next.autoNextChapter;
    }

    if (currentVoiceKey() !== prevVoiceKey) {
      console.info("[MVE] Voice pair changed — invalidating cached audio (keeping scripts).");
      cancelActivePrefetch();
      invalidateCachedAudioKeepScripts();
    }

    renderUi();
  }

  function sleepMs(ms) {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  function extractNextChapterUrlFromDom() {
    const nextEl = findNextChapterElement();
    if (nextEl && nextEl.tagName === "A") {
      const href = nextEl.getAttribute("href");
      if (href) {
        try {
          return new URL(href, location.href).href;
        } catch {}
      }
    }
    return "";
  }

  async function waitForVisibleImagesToDecode(timeoutMs = 1100) {
    const start = Date.now();
    const vh = window.innerHeight;
    while (Date.now() - start < timeoutMs) {
      const pending = Array.from(document.querySelectorAll("img")).some((img) => {
        if (img.closest(".mve-root")) return false;
        const rect = img.getBoundingClientRect();
        const nearViewport = rect.bottom > -vh && rect.top < vh * 2;
        if (!nearViewport) return false;
        const hasUrl = Boolean(img.currentSrc || img.getAttribute("src") || img.getAttribute("data-src"));
        return hasUrl && !img.complete;
      });
      if (!pending) return;
      await sleepMs(160);
    }
  }

  async function collectFullChapterManifest() {
    if (isCollectingManifest) return null;
    isCollectingManifest = true;

    const prevStatus = state.status;
    const prevMeta = state.lastMetaText;
    const startPageUrl = state.pages[state.currentPageIndex]?.url || "";
    const firstImg = state.pages[0]?.img || document.querySelector("img");
    const container = firstImg ? findVerticalScrollContainer(firstImg) : null;

    const getScrollTop = () => (container ? container.scrollTop : window.scrollY);
    const getScrollHeight = () =>
      container ? container.scrollHeight : (document.scrollingElement || document.documentElement).scrollHeight;
    const getViewportHeight = () => (container ? container.clientHeight : window.innerHeight);
    const setScrollTop = (y) => {
      try {
        if (container) {
          container.scrollTo({ top: y, left: container.scrollLeft, behavior: "instant" });
        } else {
          window.scrollTo({ top: y, left: window.scrollX, behavior: "instant" });
        }
      } catch {
        // Fallback for older browsers without behavior: "instant".
        if (container) container.scrollTop = y;
        else window.scrollTo(window.scrollX, y);
      }
    };

    const startScrollTop = getScrollTop();
    const collected = new Map();
    let seenCounter = 0;
    let nextChapterUrl = "";

    const recordVisiblePages = () => {
      scanMangaPages();
      let added = 0;
      const baseScroll = getScrollTop();
      const containerTop = container ? container.getBoundingClientRect().top : 0;

      for (const p of state.pages) {
        if (!p.url) continue;
        const imgTop = p.img.getBoundingClientRect().top - containerTop + baseScroll;
        if (!collected.has(p.url)) {
          collected.set(p.url, { url: p.url, docTop: imgTop, seenOrder: seenCounter++ });
          added += 1;
        }
      }
      if (!nextChapterUrl) {
        nextChapterUrl = extractNextChapterUrlFromDom();
      }
      return added;
    };

    try {
      suppressFollowScrollUntilMs = Date.now() + 90000;
      state.status = BUBBLE_STATUS.LOADING;
      state.lastMetaText = "Collecting all pages…";
      renderUi();

      console.info("[MVE:COLLECT] Starting full chapter sweep:", {
        container: container ? `${container.tagName}.${container.className || ""}` : "window",
        initialScrollTop: startScrollTop,
        initialScrollHeight: getScrollHeight(),
        initialViewportHeight: getViewportHeight(),
        initialDocImgs: document.querySelectorAll("img").length
      });

      recordVisiblePages();
      setScrollTop(0);
      await sleepMs(350);
      await waitForVisibleImagesToDecode(900);
      recordVisiblePages();

      // Guard: if the site is in non-scrolling Paged mode (scrollHeight === viewportHeight),
      // step forward with keyboard navigation (ArrowRight / ArrowLeft) to harvest every page
      // from the sliding DOM window without needing manual scrolling.
      const isScrollable = getScrollHeight() > getViewportHeight() + 30;
      if (!isScrollable) {
        console.info("[MVE:COLLECT] Non-scrolling paged reader detected — trying key-step sweep.");
        const dispatchNavKey = (key) => {
          const evt = new KeyboardEvent("keydown", {
            key,
            code: key,
            bubbles: true,
            cancelable: true
          });
          document.dispatchEvent(evt);
          window.dispatchEvent(evt);
        };

        // Pick whichever arrow key advances forward in this reader mode.
        const initialSize = collected.size;
        let forwardKey = state.readingOrder === READING_ORDERS.RTL ? "ArrowLeft" : "ArrowRight";
        dispatchNavKey(forwardKey);
        await sleepMs(380);
        await waitForVisibleImagesToDecode(800);
        let probeAdded = recordVisiblePages();

        if (probeAdded === 0 && collected.size === initialSize) {
          forwardKey = forwardKey === "ArrowLeft" ? "ArrowRight" : "ArrowLeft";
          dispatchNavKey(forwardKey);
          await sleepMs(380);
          await waitForVisibleImagesToDecode(800);
          probeAdded = recordVisiblePages();
        }

        state.lastMetaText = `Collecting all pages… (${collected.size} found)`;
        renderUi();

        let idleSteps = 0;
        const maxPagedSteps = 220;
        for (let step = 0; step < maxPagedSteps; step += 1) {
          dispatchNavKey(forwardKey);
          await sleepMs(320);
          await waitForVisibleImagesToDecode(700);
          const added = recordVisiblePages();
          state.lastMetaText = `Collecting all pages… (${collected.size} found)`;
          renderUi();

          if (added > 0) {
            idleSteps = 0;
          } else {
            idleSteps += 1;
            // Sliding windows (e.g. 6 preloaded images) may need a few steps before a new URL loads.
            if (idleSteps >= 6) break;
          }
        }
      } else {
        let stableBottomChecks = 0;
        let prevHeight = getScrollHeight();
        const maxSteps = 90;

        for (let step = 0; step < maxSteps; step += 1) {
          const viewH = Math.max(300, getViewportHeight());
          const stepSize = Math.round(viewH * 0.78);
          const curTop = getScrollTop();
          const curHeight = getScrollHeight();
          const maxTop = Math.max(0, curHeight - viewH);
          const targetTop = Math.min(maxTop, curTop + stepSize);

          setScrollTop(targetTop);
          await sleepMs(420);
          await waitForVisibleImagesToDecode(900);

          const added = recordVisiblePages();
          const afterHeight = getScrollHeight();
          state.lastMetaText = `Collecting all pages… (${collected.size} found)`;
          renderUi();

          const heightGrew = afterHeight > curHeight + 30 || afterHeight > prevHeight + 30;
          prevHeight = afterHeight;

          console.info("[MVE:COLLECT] step", {
            step,
            scrollTop: Math.round(getScrollTop()),
            scrollHeight: afterHeight,
            docImgs: document.querySelectorAll("img").length,
            collected: collected.size,
            added,
            heightGrew
          });

          if (heightGrew || added > 0) {
            if (heightGrew) {
              await sleepMs(500);
              await waitForVisibleImagesToDecode(1000);
              recordVisiblePages();
            }
            stableBottomChecks = 0;
            continue;
          }

          const atBottom = getScrollTop() + viewH >= afterHeight - 30;
          if (atBottom) {
            stableBottomChecks += 1;
            if (stableBottomChecks >= 3) break;
            await sleepMs(650);
          } else {
            stableBottomChecks = 0;
          }
        }
      }

      if (!nextChapterUrl) {
        nextChapterUrl = extractNextChapterUrlFromDom();
      }

      const sorted = Array.from(collected.values()).sort((a, b) => {
        if (Math.abs(a.docTop - b.docTop) > 25) return a.docTop - b.docTop;
        return a.seenOrder - b.seenOrder;
      });

      const pages = sorted.map((item, idx) => ({ pageIndex: idx, url: item.url }));
      const startPageIndex = startPageUrl
        ? Math.max(0, pages.findIndex((p) => p.url === startPageUrl))
        : 0;

      console.info(`[MVE:COLLECT] Finished: ${pages.length} unique page(s).`);

      return {
        chapterUrl: location.href,
        chapterTitle: document.title || "",
        readingOrder: state.readingOrder,
        startPageIndex,
        pages,
        nextChapterUrl
      };
    } finally {
      setScrollTop(startScrollTop);
      suppressFollowScrollUntilMs = Date.now() + 800;
      state.status = prevStatus === BUBBLE_STATUS.LOADING ? BUBBLE_STATUS.IDLE : prevStatus;
      state.lastMetaText = prevMeta;
      isCollectingManifest = false;
      renderUi();
    }
  }

  function bindRuntimeListeners() {
    chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (!message || typeof message.type !== "string") return false;

      if (message.type === MSG.RATE_LIMIT_STATUS) {
        const p = message.payload;
        if (!p || p.isPrefetch || p.requestId !== state.activeRequestId) return false;

        clearRetryCountdown();
        const stageLabel = p.stage === "tts" ? "TTS" : "Vision";
        const updateText = () => {
          const remainSec = Math.max(0, Math.ceil((p.retryAtMs - Date.now()) / 1000));
          state.lastMetaText =
            remainSec > 0
              ? `Rate limited (${stageLabel}) — retrying in ${remainSec}s (${p.attempt}/${p.maxRetries})`
              : `Retrying ${stageLabel} (${p.attempt}/${p.maxRetries})…`;
          renderUi();
        };
        updateText();
        retryCountdownTimer = window.setInterval(() => {
          if (state.activeRequestId !== p.requestId) {
            clearRetryCountdown();
            return;
          }
          if (Date.now() >= p.retryAtMs) {
            clearRetryCountdown();
            state.lastMetaText = `Retrying ${stageLabel} (${p.attempt}/${p.maxRetries})…`;
            renderUi();
            return;
          }
          updateText();
        }, 500);
        return false;
      }

      if (message.type === MSG.SETTINGS_CHANGED) {
        applyPublicSettings(message.payload);
        return false;
      }

      if (message.type === MSG.GET_TAB_STATE) {
        sendResponse({
          ok: true,
          data: {
            isReaderPage: state.pages.length > 0,
            state: state.status,
            isPlaying: state.isPlaying,
            isPaused: state.isPaused,
            currentPageIndex: state.currentPageIndex,
            totalPages: state.pages.length,
            prefetchedPageIndex: getPrefetchedPageIndex(),
            cacheSize: sessionCache.size,
            endOfChapter: state.endOfChapter,
            lastError: state.lastError
          }
        });
        return false;
      }

      if (message.type === MSG.GET_CHAPTER_MANIFEST) {
        if (message.payload && message.payload.openReader) {
          // Acknowledge immediately so the popup can close cleanly while collection finishes.
          sendResponse({ ok: true, data: { started: true } });
          (async () => {
            const manifest = message.payload.collectAll
              ? await collectFullChapterManifest()
              : null;
            if (manifest && manifest.pages.length > 0) {
              await chrome.runtime.sendMessage({
                type: MSG.OPEN_READER_SESSION,
                payload: manifest
              });
            } else if (!manifest) {
              scanMangaPages();
              await chrome.runtime.sendMessage({
                type: MSG.OPEN_READER_SESSION,
                payload: {
                  chapterUrl: location.href,
                  chapterTitle: document.title || "",
                  readingOrder: state.readingOrder,
                  startPageIndex: state.currentPageIndex,
                  pages: state.pages.map((p) => ({ pageIndex: p.pageIndex, url: p.url })),
                  nextChapterUrl: extractNextChapterUrlFromDom()
                }
              });
            }
          })().catch((err) => {
            console.error("[MVE] Failed opening full chapter in reader:", err);
          });
          return false;
        }

        scanMangaPages();
        sendResponse({
          ok: true,
          data: {
            chapterUrl: location.href,
            chapterTitle: document.title || "",
            readingOrder: state.readingOrder,
            startPageIndex: state.currentPageIndex,
            pages: state.pages.map((p) => ({ pageIndex: p.pageIndex, url: p.url })),
            nextChapterUrl: extractNextChapterUrlFromDom()
          }
        });
        return false;
      }

      if (message.type === MSG.CONTROL_ACTION) {
        const action = message.payload?.action;
        if (action === "toggle" || action === "play" || action === "pause" || action === "resume") {
          handlePlayPauseClick();
        } else if (action === "stop") {
          handleStopClick();
        } else if (action === "prev") {
          handlePrevPageClick();
        } else if (action === "next") {
          handleNextPageClick();
        }
        sendResponse({ ok: true, data: { state: state.status } });
        return false;
      }

      return false;
    });

    // Backup sync for non-secret settings changed directly in chrome.storage.local (never reads API key).
    if (chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, areaName) => {
        if (areaName !== "local") return;
        const patch = {};
        if (changes[STORAGE_KEYS.MALE_VOICE]) patch.maleVoiceName = changes[STORAGE_KEYS.MALE_VOICE].newValue;
        if (changes[STORAGE_KEYS.FEMALE_VOICE]) patch.femaleVoiceName = changes[STORAGE_KEYS.FEMALE_VOICE].newValue;
        if (changes[STORAGE_KEYS.TTS_MODEL]) patch.ttsModel = changes[STORAGE_KEYS.TTS_MODEL].newValue;
        if (changes[STORAGE_KEYS.PLAYBACK_RATE]) patch.playbackRate = changes[STORAGE_KEYS.PLAYBACK_RATE].newValue;
        if (changes[STORAGE_KEYS.READING_ORDER]) patch.readingOrder = changes[STORAGE_KEYS.READING_ORDER].newValue;
        if (changes[STORAGE_KEYS.AUTO_ADVANCE]) patch.autoAdvance = changes[STORAGE_KEYS.AUTO_ADVANCE].newValue;
        if (changes[STORAGE_KEYS.AUTO_PREFETCH]) patch.autoPrefetch = changes[STORAGE_KEYS.AUTO_PREFETCH].newValue;
        if (changes[STORAGE_KEYS.FOLLOW_SCROLL]) patch.followScroll = changes[STORAGE_KEYS.FOLLOW_SCROLL].newValue;
        if (changes[STORAGE_KEYS.SHOW_SUBTITLES]) patch.showSubtitles = changes[STORAGE_KEYS.SHOW_SUBTITLES].newValue;
        if (changes[STORAGE_KEYS.MINIMAL_BUBBLE_MODE]) patch.minimalBubbleMode = changes[STORAGE_KEYS.MINIMAL_BUBBLE_MODE].newValue;
        if (changes[STORAGE_KEYS.AUTO_NEXT_CHAPTER]) patch.autoNextChapter = changes[STORAGE_KEYS.AUTO_NEXT_CHAPTER].newValue;
        if (Object.keys(patch).length > 0) {
          applyPublicSettings(patch);
        }
      });
    }
  }

  async function hydrateInitialDefaults() {
    try {
      const response = await chrome.runtime.sendMessage({
        type: MSG.GET_PUBLIC_SETTINGS
      });
      if (response && response.ok && response.data) {
        applyPublicSettings(response.data);
      }
    } catch (err) {
      console.warn("[MVE] Could not load initial public settings:", err?.message || err);
    }
  }

  // Read-only debug helper for Phase 4 manual console verification (no secrets).
  window.__MVE_DEBUG__ = {
    getState: () => ({
      status: state.status,
      isPlaying: state.isPlaying,
      isPaused: state.isPaused,
      hasAudio: Boolean(state.currentAudioBlobUrl),
      revokedObjectUrls: state.revokedObjectUrls,
      cacheSize: sessionCache.size,
      prefetchedPageIndex: getPrefetchedPageIndex(),
      endOfChapter: state.endOfChapter,
      readingOrder: state.readingOrder,
      playbackRate: state.playbackRate,
      autoAdvance: state.autoAdvance,
      autoPrefetch: state.autoPrefetch,
      followScroll: state.followScroll,
      showSubtitles: state.showSubtitles,
      minimalBubbleMode: state.minimalBubbleMode,
      autoNextChapter: state.autoNextChapter,
      currentPageIndex: state.currentPageIndex,
      totalPages: state.pages.length,
      lastMetaText: state.lastMetaText,
      lastError: state.lastError,
      lastScriptLineCount: state.lastScript ? state.lastScript.lines.length : null
    }),
    getPages: () =>
      state.pages.map((p) => ({
        pageIndex: p.pageIndex,
        pageNumber: p.pageIndex + 1,
        naturalWidth: p.img.naturalWidth || null,
        naturalHeight: p.img.naturalHeight || null,
        renderedWidth: Math.round(p.img.getBoundingClientRect().width) || null,
        renderedHeight: Math.round(p.img.getBoundingClientRect().height) || null,
        url: p.url
      })),
    getCacheKeys: () => Array.from(sessionCache.keys()),
    getLastScript: () => state.lastScript,
    rescan: () => {
      scanMangaPages();
      return state.pages.length;
    },
    playCurrentPage: () => extractAndPlayPage(state.currentPageIndex)
  };

  createBubbleUi();
  bindRuntimeListeners();
  hydrateInitialDefaults();
  startObservers();
  scanMangaPages();

  console.info("[MVE] Content script initialized (Phase 4: v1.0.0).", {
    url: location.href,
    minWidth: LIMITS.MIN_PAGE_IMAGE_WIDTH,
    readingOrder: state.readingOrder
  });
})();
