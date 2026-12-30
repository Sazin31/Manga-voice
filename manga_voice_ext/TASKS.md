# TASKS.md — 4-Phase Implementation & Verification Plan

Work strictly one phase at a time. After completing a phase, stop and run its **Manual Verification Steps** in **Microsoft Edge** or **Vivaldi** before starting the next phase.

No extension code is written until the planning documents (`GEMINI.md`, `SPEC.md`, `TASKS.md`) are approved.

---

## Phase 1: Floating Bubble & Image Grabber on `comix.li`

**Goal:** Loadable MV3 extension shell on Edge/Vivaldi with a floating bubble UI on `comix.li`, DOM manga-page discovery, and CORS-safe image fetching via `background.js`. **No Gemini API calls yet.**

### Deliverables
- `manifest.json` (MV3, permissions, host permissions, classic scripts, icons)
- `icons/` (`icon16.png`, `icon48.png`, `icon128.png`)
- `constants.js` (message types, limits, default settings)
- `background.js` (`PING_BACKGROUND`, `FETCH_IMAGE_BASE64`, `GET_PUBLIC_SETTINGS` stubs; CORS-safe image fetch with MIME check and `12 MB` cap)
- `content.js` & `content.css` (draggable floating bubble, expanded controls skeleton, page-image scanner using fallback selectors + `IntersectionObserver`, `MutationObserver` for lazy loads, active-page index tracker)

### Out of Scope for Phase 1
- Gemini Vision API calls, JSON schema parsing, TTS audio, prefetch queue, settings popup UI.

### Manual Verification Steps (Phase 1)
1. Open `edge://extensions` (or `vivaldi://extensions`), enable **Developer mode**, click **Load unpacked**, and select `e:\manga_voice_ext`. Confirm zero manifest errors and zero service worker console errors.
2. Navigate to any English manga chapter on `comix.li`. Confirm the `.mve-*` floating bubble appears cleanly in the bottom-right corner without breaking site layout or scrollbars.
3. Click to expand/collapse the bubble and drag it to a new corner. Confirm it stays inside viewport bounds.
4. Open DevTools Console on the `comix.li` tab and inspect the detected page list (from Phase 1 debug log / helper output). Confirm:
   - Total detected pages matches the chapter's actual manga pages (no avatars, ads, icons, or SVG placeholders).
   - Scrolling down updates the detected `currentPageIndex` accurately.
   - Lazy-loaded pages appear after scrolling down.
5. Trigger the Phase 1 grab/test action on the current page (and one image hosted on an external CDN if applicable). Inspect the service worker console and confirm `FETCH_IMAGE_BASE64` returns `{ ok: true, data: { mimeType: "image/...", base64: "...", byteLength > 0 } }` with **no CORS errors**.
6. Navigate to a non-`comix.li` site and confirm the floating bubble does **not** inject.

---

## Phase 2: Vision JSON Extraction

**Goal:** Send the CORS-safe page image from Phase 1 to `gemini-3.8-flash-lite` via `background.js`, receive and strictly validate `DialogueScript` JSON, and wire HTTP 429 retry/backoff handling. **No TTS audio yet.**

### Deliverables
- `background.js`:
  - `fetchGeminiWithRetry()` with `Retry-After` parsing, exponential backoff + full jitter, shared `rateLimitUntilMs` gate, `REQUEST_TIMEOUT_MS`, `CANCEL_REQUEST`, and `RATE_LIMIT_STATUS` broadcasts.
  - `EXTRACT_DIALOGUE_SCRIPT` handler calling `gemini-3.8-flash-lite` with `responseMimeType: "application/json"` and `responseSchema` matching `SPEC.md` Section 4.
  - Strict post-validation enforcing `speaker` ∈ `{"Male", "Female"}`, sequential `order`, trimmed English `text`, normalized `emotion`, and `is_dialogue_page` rules.
  - Temporary key-loading path from `chrome.storage.local` (can be seeded via service worker DevTools console until Phase 4 popup is built).
- `content.js`:
  - Clicking Play in Phase 2 runs `FETCH_IMAGE_BASE64` → `EXTRACT_DIALOGUE_SCRIPT`, shows live status (`Fetching image…`, `Reading bubbles…`, `Rate limited — retrying…`), handles `SKIPPED_EMPTY`, and logs the validated JSON script to console + compact bubble preview/count.

### Out of Scope for Phase 2
- `gemini-3.8-flash-lite-tts` calls, `HTMLAudioElement` playback, look-ahead prefetching, full settings popup UI.

### Manual Verification Steps (Phase 2)
1. Reload the extension in Edge/Vivaldi and verify no service worker errors.
2. Seed `geminiApiKey` temporarily in the service worker DevTools console using `chrome.storage.local.set({ geminiApiKey: "<KEY>" })`. Confirm the key never appears in `content.js` logs or page DOM.
3. On a dialogue-heavy English manga page on `comix.li`, click Play on the bubble. Confirm:
   - Status updates cleanly through fetching → extracting → done.
   - Returned JSON passes schema validation: has `is_dialogue_page: true`, `reading_order: "rtl"`, and `lines[]` with sequential `order`, `speaker` strictly `"Male"` or `"Female"`, clean English `text`, and valid `emotion`.
   - Reading order matches manga panels (right-to-left, top-to-bottom).
4. Test on a cover, credits, or pure SFX/action page. Confirm `is_dialogue_page: false` and `lines: []`, with clean skip status.
5. Clear `geminiApiKey` temporarily and click Play. Confirm a clear `MISSING_API_KEY` message displays without crashing or hanging.
6. Confirm HTTP 429 retry logic (e.g., via service worker DevTools fetch mock/override or rapid test): `RATE_LIMIT_STATUS` updates the bubble countdown, honors `Retry-After`, respects the 3-retry cap, and aborts immediately when Stop is clicked.

---

## Phase 3: 2-Speaker TTS Playback

**Goal:** Convert validated `DialogueScript` JSON into natural 2-speaker `audio/wav` audio via `gemini-3.8-flash-lite-tts` (`multiSpeakerVoiceConfig`) and play it reliably inside `content.js`.

### Deliverables
- `background.js`:
  - `SYNTHESIZE_PAGE_TTS` handler building the `Male:` / `Female:` transcript from `DialogueScript.lines` and calling `gemini-3.8-flash-lite-tts` using `multiSpeakerVoiceConfig` with both speakers configured (`maleVoiceName`, `femaleVoiceName`).
  - RIFF/WAVE header verification & 44-byte WAV header wrapper fallback if raw PCM is returned, guaranteeing playable `audio/wav` bytes.
- `content.js`:
  - Base64 → `Blob({ type: "audio/wav" })` → `URL.createObjectURL()` playback through a single reusable `HTMLAudioElement`.
  - Working Play / Pause / Resume / Stop / Prev / Next controls, playback rate application, `runId` cancellation, and `URL.revokeObjectURL()` cleanup on Stop/eviction.
  - Sequential empty-page auto-skip capped by `MAX_CONSECUTIVE_EMPTY_SKIPS = 5`.

### Out of Scope for Phase 3
- 1-page look-ahead prefetching (Phase 4) and full settings popup UI (Phase 4).

### Manual Verification Steps (Phase 3)
1. Reload the extension with a valid `geminiApiKey` stored in `chrome.storage.local`.
2. Click Play on a page with **both** Male and Female dialogue. Confirm:
   - Distinct Male and Female voices speak the lines in correct reading order.
   - Speaker labels (`Male:`, `Female:`) and emotion hints (`(angry)`) are **not** read aloud.
   - Audio is valid `audio/wav` with no clicking, truncation, or CSP playback errors on `comix.li`.
3. Test on a single-speaker page (only Male or only Female). Confirm `multiSpeakerVoiceConfig` still succeeds cleanly with the right voice.
4. Exercise **Pause → Resume**, **Stop**, **Next**, and **Prev** mid-playback. Confirm audio stops immediately with no overlapping clips and no stale audio starting late after switching pages.
5. Verify in DevTools (or console counter) that clicking Next / Stop releases old object URLs cleanly.
6. Confirm a 429 or TTS error displays a recoverable error status in the bubble while controls remain responsive.

---

## Phase 4: Prefetch Queue, Settings Popup & Hands-Free UX (`v1.0.0` — Implemented)

**Goal:** Add the strictly capped 1-page look-ahead prefetch queue (`MAX_PREFETCH_PAGES = 1`), bounded in-memory session cache, hands-free playback UX (Auto-Advance, Follow-Scroll, Smart Empty Skip, Next-Chapter Handoff), playback speed & keyboard shortcuts, Live Subtitle Pill, Minimal Bubble Mode, and the full dark-themed settings popup backed by `chrome.storage.local`.

### Deliverables
- `manifest.json` (`1.0.0`, `action.default_popup: "popup.html"`)
- `constants.js` (Phase 4 storage keys, `PLAYBACK_RATES`, `PREBUILT_VOICES`, `FOLLOW_SCROLL_DEBOUNCE_MS`, `MAX_SESSION_CACHE_ENTRIES`)
- `content.js` & `content.css`:
  - Bounded session cache (`MAX_SESSION_CACHE_ENTRIES = 8`, LRU eviction with `URL.revokeObjectURL()`) cleared on chapter URL change; voice changes clear cached audio while keeping extracted `script` JSON.
  - Strict 1-page look-ahead prefetch (`MAX_PREFETCH_PAGES = 1`), never prefetching `N + 2` or chaining past empty pages; in-flight attachment when advancing to `N + 1`; non-disruptive error/429 handling during background prefetch.
  - Hands-free UX: Auto-Advance + smooth Auto-Scroll, Follow-Scroll Mode (`600ms` debounce), Smart Skip (`"No dialogue · skipping"` flash, capped at `5`), and **End of Chapter** badge + optional Auto-Next Chapter link clicker.
  - Real-time speed selector (`1.0x`–`2.0x`) and keyboard shortcuts (`Space`, `ArrowLeft`/`J`, `ArrowRight`/`K`, `[`/`]`).
  - Compact **Live Subtitle Pill** (`Male`/`Female` color tags) and **Minimal Bubble Mode** while playing.
  - Live `SETTINGS_CHANGED` + `chrome.storage.onChanged` (non-secret keys only) sync, plus `GET_TAB_STATE` / `CONTROL_ACTION` handlers for the popup.
- `popup.html`, `popup.js`, `popup.css`:
  - Password-masked Gemini API key input with `"Saved (length N)"` badge (never displays raw key), Save / Test Key / Clear.
  - Default reading order, Male & Female voice inputs (`Charon` / `Aoede` defaults + prebuilt `<datalist>`), playback speed select.
  - Live-synced toggles for Auto-Advance, 1-Page Prefetch, Follow-Scroll Mode, Live Subtitle Pill, Minimal Bubble Mode, Auto-Next Chapter.
  - Active `comix.li` tab readout and remote controls.
- `background.js`:
  - `SAVE_SETTINGS`, `GET_SETTINGS_FOR_POPUP` (presence + length only, no raw key), `CLEAR_API_KEY`, `TEST_API_KEY`, `SETTINGS_CHANGED` tab broadcast, and `isPrefetch` flag on `RATE_LIMIT_STATUS`.

### Manual Verification Steps (Phase 4)
1. Reload **Manga Voice** (`1.0.0`) in `edge://extensions` / `vivaldi://extensions` and hard-refresh the `comix.li` chapter tab.
2. Click the toolbar icon to open the dark-themed Settings Popup:
   - Confirm API key status shows **`Saved (length N)`** (never plain text).
   - Click **Test Key** and verify `Key valid (gemini-3.5-flash-lite)`.
   - Confirm `Charon` / `Aoede`, `RTL Manga`, `1.0x`, and default toggles appear cleanly.
3. Play a multi-page chapter on `comix.li`:
   - Confirm **Minimal Bubble Mode** shrinks the bubble while playing to dot + `p.N/T` + Pause button (clicking outside Pause expands it).
   - Confirm **Live Subtitle Pill** appears at bottom-center with colored `Male` / `Female` speaker tags and updates as audio progresses.
   - Watch the bubble tag (`PF p.N+1…` → `PF p.N+1 ✓`) and service worker console to confirm **only** page `N + 1` is prefetched — never `N + 2`.
4. Let page `N` finish playing: confirm smooth auto-scroll to `N + 1` and instant playback with 0 extra Vision/TTS wait (and `· cached` when jumping Prev/Next back to a cached page).
5. Test **Follow-Scroll Mode**: while playing, manually scroll 2 pages down and pause — confirm old audio cancels and the landed page starts after ~600 ms.
6. Test **Speed & Keyboard Shortcuts**: change speed via dropdown or `[` / `]` and confirm live `playbackRate` changes without regenerating audio. Test `Space` (Play/Pause), `ArrowLeft`/`J` (Prev), `ArrowRight`/`K` (Next). Confirm shortcuts are ignored when typing inside an input/textarea.
7. Test **Voice Change Cache Rule**: change Male or Female voice in the popup — confirm cached audio clears and re-synthesizes **without** re-running Vision extraction for the already-cached script.
8. Test **End of Chapter** on the final page (and optional **Auto-Next Chapter** toggle).
9. Test on both **Microsoft Edge** and **Vivaldi** for visual and runtime parity.

---

## Phase 5: Guided `reader.html` + Bubble Highlighting + Auto-Zoom (`v1.1.0`)

**Goal:** Dedicated full-page guided reader tab with glowing `box_2d` speech-bubble highlights, optional smooth Auto-Zoom (default `OFF`), optional separate Gemini Vision & TTS API keys in `chrome.storage.local`, strict `MAX_PREFETCH_PAGES = 1`, and Phase 4 bubble/spread cleanups.

### Deliverables
- `GEMINI.md` & `SPEC.md` updated for dual optional keys (`visionApiKey`, `ttsApiKey`, falling back to `geminiApiKey`), `box_2d` coordinates (`[ymin, xmin, ymax, xmax]` normalized `0–1000`), `zoomToBubble` (`false` default), and `reader.html` / `reader.js` / `reader.css`.
- `manifest.json` bumped to `1.1.0`.
- `constants.js`: `EXTENSION_PHASE: 5`, dual key storage keys, `ZOOM_TO_BUBBLE`, `MAX_ZOOM_SCALE: 2.0`, reader handoff & URL-loader message types.
- `background.js`:
  - `resolveApiKey("vision" | "tts")` reading `visionApiKey` / `ttsApiKey` with fallback to `geminiApiKey` (strictly isolated from `content.js` and `reader.js`).
  - `box_2d` schema field + prompt instruction + `[ymin, xmin, ymax, xmax]` clamping/validation.
  - Separate `TEST_API_KEY` target support (`"primary" | "vision" | "tts"`), `CLEAR_API_KEY` target support, and `OPEN_READER_SESSION` / `GET_READER_SESSION` / `LOAD_CHAPTER_FROM_URL` handlers.
- `content.js` & `content.css`:
  - Phase 4 cleanup: remove duplicate `■ Cancel` + `■` stop control while loading (Play shows `Loading…` disabled while single `■` Stop cancels).
  - Phase 4 cleanup: vertical-only `scrollToPage()` so wide double-page spreads never shift horizontally.
  - `GET_CHAPTER_MANIFEST` handler exposing discovered page URLs + title + current page index for **"Open in Reader"**.
- `popup.html`, `popup.css`, `popup.js`:
  - **"Open in Reader"** button (launches `reader.html` preloaded with the active `comix.li` chapter, or opens empty reader ready for pasting a URL).
  - Optional separate **Vision Key** & **TTS Key** masked inputs (with fallback to primary key), plus **Zoom to Active Bubble** toggle (default `OFF`).
- `reader.html`, `reader.css`, `reader.js`:
  - Clean distraction-free dark full-page reader stage (zero `comix.li` layout clipping).
  - Paste any `comix.li` chapter URL (or load seamlessly from active tab handoff).
  - Glowing color-coded `box_2d` rectangle overlay (`Male` cyan / `Female` pink) synced to proportional line timing (1 TTS call per page).
  - Toggleable smooth **Zoom to Active Bubble** (`transform: translate(...) scale(...)`, padded, capped at `2.0x`, default `OFF`).
  - Click Play once → hands-free page-by-page playback with strict `MAX_PREFETCH_PAGES = 1`, session cache, empty-page auto-skip, speed selector, keyboard shortcuts, and End of Chapter / optional next-chapter link.

### Manual Verification Steps (Phase 5)
1. Reload **Manga Voice (`1.1.0`)** in Edge/Vivaldi and hard-refresh your `comix.li` chapter tab.
2. Open the popup: confirm **Open in Reader**, optional **Vision Key** / **TTS Key** fields (masked, fallback status shown), and **Zoom to Active Bubble** toggle (OFF by default).
3. Verify Phase 4 cleanups on `comix.li`:
   - While loading, confirm there is only **one** cancel/stop control (`■`), not duplicate `■ Cancel` + `■`.
   - On a wide double-page spread, click **Next ›** / **‹ Prev** and confirm no unwanted horizontal scrolling.
4. Click **Open in Reader** from the popup on an open `comix.li` chapter:
   - Confirm `reader.html` opens in a new tab with all chapter pages rendered cleanly.
   - Click **▶ Play** once and verify:
     - Glowing `box_2d` highlight box moves over each spoken speech bubble (`Male` cyan / `Female` pink).
     - With **Zoom to Active Bubble** `OFF`, full page stays visible with moving highlight box.
     - Toggle **Zoom to Active Bubble** `ON` and verify smooth padded zoom/pan capped at `2.0x`.
     - Strict `MAX_PREFETCH_PAGES = 1`: service worker logs show only `N + 1` prefetched while `N` plays.
     - Empty/SFX pages auto-skip cleanly until End of Chapter.
5. Test optional separate keys: paste a Vision key or TTS key in popup, click **Test**, confirm it routes cleanly, and confirm clearing reverts to the primary key fallback.
6. Test pasting a `comix.li` chapter URL directly in `reader.html` (if server-rendered it loads immediately; if CSR-only it shows a clear hint to open the tab and click **Open in Reader**).

---

## Phase 6: Hybrid Local PDF Reader Mode (`v1.2.0`)

**Goal:** Add local PDF book reading inside `reader.html` using a locally bundled `pdf.js` (`lib/pdf.min.js` + `lib/pdf.worker.min.js`), rendering 1 page at a time so 300+ page books stay fast, using local text extraction (`0` Gemini calls) with automatic Vision fallback on scanned/image-only pages.

### Deliverables
- `lib/pdf.min.js` & `lib/pdf.worker.min.js` (Mozilla `pdfjs-dist@3.11.174` classic build, bundled locally — zero CDN).
- `manifest.json` bumped to `1.2.0`.
- `constants.js`: `EXTENSION_PHASE: 6`, `PDF_MAX_ZOOM_SCALE: 1.5`, `PDF_MIN_TEXT_CHARS: 20`.
- `background.js`: `mode: "pdf"` prompt support inside `EXTRACT_DIALOGUE_SCRIPT` for scanned PDF pages (reads top-to-bottom LTR paragraphs, skips page numbers/headers/footers/watermarks, returns `box_2d` coordinates).
- `reader.html`, `reader.css`, `reader.js`:
  - **`Open PDF`** file-picker button in the top bar (works fully offline for text PDFs).
  - Single-page `<canvas>` rendering (stays lightweight on 300+ page books).
  - Local `pdf.js` `getTextContent()` extraction grouping text into natural lines/paragraphs with exact normalized `box_2d` coordinates (`0–1000`), filtering page numbers, repeated headers/footers, and margin/watermark clutter.
  - Automatic fallback to Gemini Vision (`gemini-3.5-flash-lite`) when a PDF page has `< 20` characters of selectable text.
  - Warm **yellow marker highlight** over the active line/paragraph (`.is-pdf`), gentle auto-zoom capped at `1.5x`, and **bottom subtitle pill OFF by default** in PDF mode (toggleable with **`CC`** / **`S`**).
  - Full compatibility with **Browser Voices (`speechSynthesis`)** line-by-line (exact highlight sync on `onstart`), Gemini TTS models, Play/Pause/Resume/Stop, Speed (`0.5x`–`2.0x`), page jump, Auto-Advance, and keyboard shortcuts.

### Manual Verification Steps (Phase 6)
1. Reload **Manga Voice (`1.2.0`)** in `edge://extensions` / `vivaldi://extensions` and open `reader.html` (via toolbar popup → **Open in Reader ↗**).
2. Click **`Open PDF`** and pick a **normal text PDF book**:
   - Confirm page 1 renders crisply on `<canvas>` with total page count shown in the dropdown.
   - Confirm **`CC` (subtitle pill)** automatically switches **OFF** in PDF mode (still toggleable with **`S`** / **`CC`**).
   - Select **`Browser Voices (Free · Unlimited)`** in the popup and click **▶ Play**.
   - Verify:
     - **Zero Gemini API calls** appear in the service worker console (local extraction only).
     - Running headers, footers, and standalone page numbers are skipped cleanly.
     - A **warm yellow highlight** moves line-by-line over the exact text being spoken.
     - With **Zoom: ON**, gentle auto-zoom pans smoothly and caps comfortably at `1.5x`.
3. Test **Pause / Resume / Stop**, **Speed (`0.5x`–`2.0x`)**, **page dropdown jump**, and keyboard shortcuts (`Space`, `←/→`, `J/K`, `[`/`]`, `Z`, `S`).
4. Click **`Open PDF`** and test a **scanned / image-only PDF page**:
   - Confirm it automatically falls back to **`gemini-3.5-flash-lite`** (`[Vision]`), returns `box_2d` coordinates, skips page numbers/headers/footers, and highlights/reads the scanned text cleanly.
5. Verify existing **`comix.li` manga mode** still works identically (cyan/pink bubble glow, `2.0x` zoom cap, subtitles ON by default).
