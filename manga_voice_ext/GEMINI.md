# GEMINI.md — Project Invariants & Engineering Guardrails

This file locks the non-negotiable architectural invariants for the **Manga Voice Extension**. Any proposed change that violates an invariant below requires explicit user approval before implementation.

## 1. Locked Invariants

| Area | Locked Decision |
| --- | --- |
| **Extension Platform** | **Manifest V3** targeting **Microsoft Edge** and **Vivaldi** (Chromium-based). Zero-build vanilla HTML/CSS/JavaScript so the extension loads directly via **Load unpacked**. |
| **Language Scope** | **English manga & English PDF books.** No translation pipeline, no multi-language detection UI, no CJK OCR fallback. Non-dialogue/SFX-only manga pages return an empty script and are skipped cleanly. Text PDFs are extracted locally via bundled `pdf.js` (`0` Gemini API calls); scanned/image-only PDF pages fall back to Gemini Vision. |
| **Speakers** | **5 Tail-First Vision speaker roles: `male`, `female`, `boy`, `girl`, `narrator`** (each bubble identifies `tail_points_to` and `is_narration` before choosing `speaker`; clickable badge override cycles roles locally with 0 API calls). Gemini TTS `multiSpeakerVoiceConfig` remains mapped onto **2 voice slots (`Male` / `Female`)** with role-aware style hints (`young boy`, `young girl`, `deep calm narrator`) to stay at 1 TTS call per page; `browser-tts` differentiates all 5 roles via distinct pitch/rate profiles. |
| **Image Fetching** | **Background service worker (`background.js`) exclusively** performs CORS-safe fetching of manga page images (converting fetched bytes to base64 with verified MIME type). `content.js` only discovers candidate image URLs/metadata from the DOM and never assumes canvas readback or cross-origin `fetch()` will succeed. |
| **Vision Model** | **`gemini-3.5-flash-lite`** via the Gemini REST API (`generateContent`), taking the page image (`inline_data`) and returning **strict structured JSON** conforming to the dialogue script schema in `SPEC.md`. *(Updated from `gemini-3.8-flash-lite` [TTS-only as `-tts`] and `gemini-2.5-flash` [retired/no longer available on endpoint].)* |
| **TTS Model** | **Default `gemini-3.8-flash-lite-tts`** (selectable in popup among `gemini-3.8-flash-lite-tts`, `gemini-3.1-flash-tts-preview`, `gemini-3.8-flash-tts`, `gemini-2.5-flash-preview-tts`, and `browser-tts` [Edge TTS / built-in `speechSynthesis`, free & unlimited]). On HTTP `429` quota exhaustion on the same API key, automatically falls back through `gemini-3.8-flash-lite-tts` → `gemini-3.1-flash-tts-preview` → `browser-tts` (Edge TTS). Gemini requests use **`multiSpeakerVoiceConfig`** mapped strictly to `Male` and `Female`, producing playable **`audio/wav`** output. |
| **Prefetch Cap** | **Maximum 1-page look-ahead prefetch (`MAX_PREFETCH_PAGES = 1`).** While page `N` is ready or playing, the extension may prefetch at most page `N + 1`. Never prefetch `N + 2` or bulk-process entire chapters. |
| **Secret Storage** | **`chrome.storage.local` exclusively** for Gemini API keys (primary `geminiApiKey`, optional separate `visionApiKey` and `ttsApiKey` that fall back to `geminiApiKey`) and user preferences (selected Male/Female voices, playback speed, `zoomToBubble`, etc.). Never hardcode keys, never write keys to `chrome.storage.sync`, `localStorage`, URLs, logs, or page DOM, and never expose keys to `content.js` or `reader.js`. |

## 2. Security & Runtime Boundaries

- **API Key Isolation**: Only `background.js` reads API keys (`visionApiKey` / `ttsApiKey` / fallback `geminiApiKey`) to call `https://generativelanguage.googleapis.com/*`. `popup.js` writes/clears them for settings management (masked password inputs showing only saved presence + length). Neither `content.js` nor `reader.js` ever touches any API key.
- **No Unsolicited Calls**: No Gemini API call runs automatically on page load. Extraction and TTS only start after an explicit user action (clicking Play on the floating bubble / popup).
- **Host Scope**: Content script injection is scoped to `comix.li` (`*://*.comix.li/*`). Background `fetch()` host permissions cover `comix.li`, manga image CDNs as needed for CORS-safe fetching, and `https://generativelanguage.googleapis.com/*`.
- **Clean Cancellation**: Switching pages, changing chapters, or pressing Stop must invalidate stale async work via a monotonic `runId` / abort guard so old responses never overwrite or play over the current page.
- **No External Build / Runtime Dependencies**: Do not introduce npm packages, bundlers, TypeScript compilation, remote CDNs, or third-party analytics unless explicitly approved. *(Approved exceptions: locally bundled Mozilla `pdf.js` classic build in `lib/pdf.min.js` + `lib/pdf.worker.min.js` for offline local PDF reading, and locally bundled `node-unrar-js` ESM/WASM in `lib/unrar/` for offline local `.cbr` RAR archive reading inside `reader.html`.)*

## 3. Workflow Contract

- **Spec-Driven Execution**: Follow `SPEC.md` and `TASKS.md` strictly. Do not implement a later phase until the current phase passes its manual verification steps and receives user sign-off.
- **No Silent Drift**: If `comix.li` DOM structure, Gemini REST payload fields, or audio container headers differ in practice from `SPEC.md`, document the finding and update `SPEC.md` before patching around it.
- **Minimal Surface Area**: Every file and helper must trace directly to a requirement in `SPEC.md`. Keep shared constants in `constants.js` loaded cleanly across contexts without duplication.

## 4. Reference Docs

- Detailed architecture, message contracts, JSON schema, playback queue, and retry/backoff rules: [`SPEC.md`](./SPEC.md)
- Sequential 4-phase build plan and manual verification checklists: [`TASKS.md`](./TASKS.md)
