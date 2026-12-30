# SPEC.md — Manga Voice Extension Technical Specification

This specification defines the exact architecture, file layout, message-passing contracts, Vision JSON schema, TTS playback queue, and HTTP 429 retry/backoff policy for the Manifest V3 **Manga Voice Extension** on **Edge** and **Vivaldi**.

Locked invariants live in [`GEMINI.md`](./GEMINI.md).

---

## 1. Folder & File Structure

Zero-build, classic-script Manifest V3 layout (loadable directly via `edge://extensions` / `vivaldi://extensions` → **Load unpacked**):

```text
manga_voice_ext/
├── GEMINI.md             # Locked invariants and guardrails
├── SPEC.md               # This specification
├── TASKS.md              # 4-phase implementation & verification plan
├── manifest.json         # MV3 manifest (permissions, host_permissions, scripts)
├── constants.js          # Shared enums, defaults, limits, and message type constants
├── background.js         # Service worker: CORS-safe image fetch, Gemini Vision + TTS, retry/backoff, storage access
├── content.js            # Injected on comix.li: floating bubble UI, page image grabber, audio player & prefetch queue
├── content.css           # Scoped styles for the floating bubble & mini-controls (prefixed .mve-*)
├── popup.html            # Extension toolbar popup (API key, voice pair, playback rate, status)
├── popup.js              # Popup logic bound to chrome.storage.local and active tab messaging
├── popup.css             # Popup styling
├── reader.html           # Guided full-page manga & local PDF reader tab (Phase 5 & 6)
├── reader.js             # Reader playback, box_2d highlight, auto-zoom, hybrid PDF extraction
├── reader.css            # Clean dark stage, manga glow & PDF yellow marker highlight
├── lib/
│   ├── pdf.min.js        # Bundled Mozilla pdf.js v3.11.174 (classic build, zero CDN)
│   └── pdf.worker.min.js # Bundled pdf.js web worker (runs offline in MV3)
└── icons/
    ├── icon16.png
    ├── icon48.png
    └── icon128.png
```

### Script Loading Strategy (No Bundler)
- **`background.js`**: Classic MV3 service worker (no `"type": "module"` needed) loading shared constants with `importScripts("constants.js")`.
- **`content.js`**: Listed in `manifest.json` under `content_scripts` with `"js": ["constants.js", "content.js"]` and `"css": ["content.css"]`, running at `"document_idle"` on `"matches": ["*://*.comix.li/*"]`.
- **`popup.html`**: Loads `<script src="constants.js"></script>` before `<script src="popup.js"></script>`.

### Manifest Permissions Summary
- `permissions`: `["storage", "activeTab"]`
- `host_permissions`:
  - `"*://*.comix.li/*"`
  - `"https://generativelanguage.googleapis.com/*"`
  - `"<all_urls>"` *(strictly for CORS-safe `fetch()` of off-origin manga image CDNs referenced by `comix.li`)*

---

## 2. Storage Schema (`chrome.storage.local`)

Only `chrome.storage.local` is used. Never use `chrome.storage.sync`.

```json
{
  "geminiApiKey": "",
  "visionApiKey": "",
  "ttsApiKey": "",
  "maleVoiceName": "Charon",
  "femaleVoiceName": "Aoede",
  "playbackRate": 1.0,
  "readingOrder": "rtl",
  "autoAdvance": true,
  "autoPrefetch": true,
  "followScroll": true,
  "showSubtitles": true,
  "minimalBubbleMode": true,
  "autoNextChapter": false,
  "zoomToBubble": false
}
```

| Key | Type | Default | Constraints |
| --- | --- | --- | --- |
| `geminiApiKey` | `string` | `""` | Primary fallback key; trimmed before save; never exposed to `content.js` / `reader.js` or shown raw |
| `visionApiKey` | `string` | `""` | Optional dedicated key for `gemini-3.5-flash-lite` (falls back to `geminiApiKey`) |
| `ttsApiKey` | `string` | `""` | Optional dedicated key for `gemini-3.8-flash-lite-tts` (falls back to `geminiApiKey`) |
| `maleVoiceName` | `string` | `"Charon"` | Prebuilt Gemini TTS voice name mapped to speaker `"Male"` |
| `femaleVoiceName` | `string` | `"Aoede"` | Prebuilt Gemini TTS voice name mapped to speaker `"Female"` |
| `playbackRate` | `number` | `1.0` | Clamped to `[0.5, 2.0]` (`0.5x`, `0.75x`, `0.9x`, `1.0x`, `1.25x`, `1.5x`, `1.75x`, `2.0x`) |
| `readingOrder` | `string` | `"rtl"` | `"rtl"` (RTL Manga) or `"ltr"` (LTR Comic); toggled from floating bubble / popup |
| `autoAdvance` | `boolean` | `true` | Automatically scroll & play next page when current finishes |
| `autoPrefetch` | `boolean` | `true` | Prefetch at most 1 look-ahead page (`N + 1`) while `N` plays |
| `followScroll` | `boolean` | `true` | Cancel current audio and read landed page after `600ms` scroll pause |
| `showSubtitles` | `boolean` | `true` | Show bottom-center Live Subtitle Pill with `Male` / `Female` tag |
| `minimalBubbleMode` | `boolean` | `true` | Auto-shrink floating bubble to dot + page + Pause pill while playing |
| `autoNextChapter` | `boolean` | `false` | Attempt to click the site's next-chapter link after final page ends |
| `zoomToBubble` | `boolean` | `false` | Smooth auto-zoom/pan to active speech bubble in `reader.html` (capped at `2.0x`) |

> **Voice Name Note:** `Charon` (Male) and `Aoede` (Female) are initial defaults in `constants.js`. Both are selectable/editable in `popup.html` if `gemini-3.8-flash-lite-tts` updates its available prebuilt voice catalog.

---

## 3. Message-Passing Contract

All runtime messages follow a single envelope:

**Request envelope:**
```json
{
  "type": "MESSAGE_TYPE",
  "requestId": "string (optional correlation id)",
  "payload": {}
}
```

**Response envelope (always returned asynchronously via `sendResponse` with `return true`):**
```json
{
  "ok": true,
  "data": {}
}
```
or on failure:
```json
{
  "ok": false,
  "error": {
    "code": "ERROR_CODE",
    "message": "Human-readable error description",
    "retryable": false,
    "status": 429,
    "retryAfterMs": 4000
  }
}
```

**Standard `error.code` values:**
- `MISSING_API_KEY` — No key saved in `chrome.storage.local`
- `INVALID_API_KEY` — HTTP `401` / `403` from Gemini API
- `RATE_LIMITED` — HTTP `429` persisted after max retries
- `UPSTREAM_ERROR` — HTTP `5xx` or malformed API response
- `IMAGE_FETCH_FAILED` — CORS/network/non-2xx/non-image failure when fetching manga page
- `IMAGE_TOO_LARGE` — Image exceeds safety cap (default `12 MB`)
- `SCHEMA_VALIDATION_FAILED` — Vision output failed JSON parse or schema validation
- `NO_AUDIO_DATA` — TTS response missing audio inline data
- `CANCELLED` — Request aborted via `CANCEL_REQUEST` or superseded
- `NO_ACTIVE_TAB` — Popup action sent when active tab is not on `comix.li`

### 3.1 `content.js` → `background.js` (`chrome.runtime.sendMessage`)

| Message `type` | `payload` | `data` (when `ok: true`) | Purpose |
| --- | --- | --- | --- |
| `FETCH_IMAGE_BASE64` | `{ imageUrl: string, referer?: string }` | `{ mimeType: string, base64: string, byteLength: number, finalUrl: string, width: number \| null, height: number \| null }` | CORS-safe fetch of a `comix.li` / CDN page image in the service worker, with best-effort decoded pixel dimensions. |
| `EXTRACT_DIALOGUE_SCRIPT` | `{ imageBase64: string, mimeType: string, pageIndex: number, readingOrder?: "rtl" \| "ltr", chapterHint?: string, mode?: "manga" \| "pdf" }` | `{ script: DialogueScript, model: "gemini-3.5-flash-lite" }` | Calls `gemini-3.5-flash-lite` (Vision → strict JSON + `box_2d`). `mode: "pdf"` uses a book-page prompt skipping page numbers, headers, footers, and watermarks. |
| `SYNTHESIZE_PAGE_TTS` | `{ script: DialogueScript, pageIndex: number }` | `{ mimeType: "audio/wav", base64: string, byteLength: number, model: "gemini-3.8-flash-lite-tts", speakerCount: 2 }` | Builds the 2-speaker transcript from `script`, calls `gemini-3.8-flash-lite-tts` with `multiSpeakerVoiceConfig`, guarantees valid `audio/wav` bytes (see Section 5.3). |
| `GET_PUBLIC_SETTINGS` | `{}` | `{ hasApiKey: boolean, maleVoiceName: string, femaleVoiceName: string, playbackRate: number, autoAdvance: boolean, autoPrefetch: boolean }` | Returns non-secret settings to `content.js` (never returns `geminiApiKey`). |
| `CANCEL_REQUEST` | `{ requestId: string }` | `{ cancelled: boolean }` | Aborts an in-flight fetch/retry timer matching `requestId`. |
| `PING_BACKGROUND` | `{}` | `{ ready: true, version: string }` | Health check / wakes service worker if idle. |

> **Combined Shortcut Policy:** Keep `FETCH_IMAGE_BASE64`, `EXTRACT_DIALOGUE_SCRIPT`, and `SYNTHESIZE_PAGE_TTS` as discrete messages so Phase 1, Phase 2, and Phase 3 can each be verified independently, and so `content.js` can surface exact step status (`Fetching image…`, `Reading bubbles…`, `Generating voices…`) on the floating bubble.

### 3.2 `background.js` → `content.js` (`chrome.tabs.sendMessage`)

| Message `type` | `payload` | Purpose |
| --- | --- | --- |
| `RATE_LIMIT_STATUS` | `{ requestId: string, attempt: number, maxRetries: number, delayMs: number, retryAtMs: number, stage: "vision" \| "tts" }` | Updates floating bubble status text during 429/5xx backoff countdown. |
| `SETTINGS_CHANGED` | `{ hasApiKey: boolean, maleVoiceName: string, femaleVoiceName: string, playbackRate: number, autoAdvance: boolean, autoPrefetch: boolean }` | Notifies `content.js` when popup updates settings (invalidates prefetched audio if voice pair changed). |

### 3.3 `popup.js` → `background.js` (`chrome.runtime.sendMessage`)

| Message `type` | `payload` | `data` (when `ok: true`) | Purpose |
| --- | --- | --- | --- |
| `SAVE_SETTINGS` | `{ geminiApiKey?: string, maleVoiceName?: string, femaleVoiceName?: string, playbackRate?: number, autoAdvance?: boolean, autoPrefetch?: boolean }` | `{ saved: true, settings: PublicSettings }` | Validates, persists to `chrome.storage.local`, and broadcasts `SETTINGS_CHANGED` to open `comix.li` tabs. |
| `GET_SETTINGS_FOR_POPUP` | `{}` | `{ hasApiKey: boolean, apiKeyLength: number, maleVoiceName: string, femaleVoiceName: string, playbackRate: number, readingOrder: string, autoAdvance: boolean, autoPrefetch: boolean, followScroll: boolean, showSubtitles: boolean, minimalBubbleMode: boolean, autoNextChapter: boolean }` | Hydrates popup form fields from `chrome.storage.local` without exposing the raw API key. |
| `CLEAR_API_KEY` | `{}` | `{ cleared: true }` | Removes `geminiApiKey` from `chrome.storage.local` and notifies tabs. |
| `TEST_API_KEY` | `{ apiKey?: string }` | `{ valid: true, model: "gemini-3.5-flash-lite" }` | Runs a lightweight `gemini-3.5-flash-lite` text check (or uses saved key if omitted) without needing a manga page. |

### 3.4 `popup.js` → `content.js` (`chrome.tabs.sendMessage`)

| Message `type` | `payload` | `data` (when `ok: true`) | Purpose |
| --- | --- | --- | --- |
| `GET_TAB_STATE` | `{}` | `{ isReaderPage: boolean, state: QueueState, currentPageIndex: number, totalPages: number, prefetchedPageIndex: number \| null, lastError: string \| null }` | Displays live playback & prefetch status inside the popup. |
| `CONTROL_ACTION` | `{ action: "play" \| "pause" \| "resume" \| "stop" \| "prev" \| "next" }` | `{ state: QueueState }` | Optional remote control mirrors for the floating bubble buttons. |

---

## 4. Vision Dialogue Script JSON Schema

**Model:** `gemini-3.5-flash-lite`  
**Endpoint:** `POST https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent`  
**Generation Config:** `responseMimeType: "application/json"`, `temperature: 0.1`, plus `responseSchema` enforcing the structure below.

### 4.1 JSON Schema (`DialogueScript`)

> **Phase 2 Alignment:** Each entry in `lines` uses `{ speaker, style, text }` (replacing the earlier `emotion` enum with a concise delivery `style` string for more expressive TTS guidance in Phase 3). The page-level envelope retains `is_dialogue_page` and `reading_order`, with `is_dialogue_page` **computed in `background.js` as `lines.length > 0`** (rather than generated first by the Vision model) so Flash-Lite models do not prematurely emit `false` on busy action/SFX pages. API authentication uses the `x-goog-api-key` HTTP header (never URL query parameters).

```json
{
  "type": "OBJECT",
  "required": ["is_dialogue_page", "reading_order", "lines"],
  "properties": {
    "is_dialogue_page": {
      "type": "BOOLEAN",
      "description": "True if the page contains readable spoken English dialogue, monologue, or narration boxes. False for covers, credits, blank pages, or pure SFX/action pages."
    },
    "reading_order": {
      "type": "STRING",
      "enum": ["rtl", "ltr"],
      "description": "Panel reading direction used for ordering lines: rtl (reverse-Z, right-to-left top-to-bottom) for manga, ltr (Z-order, left-to-right top-to-bottom) for comics."
    },
    "lines": {
      "type": "ARRAY",
      "description": "Ordered spoken lines on the page. Empty array when is_dialogue_page is false.",
      "items": {
        "type": "OBJECT",
        "required": ["speaker", "style", "text"],
        "properties": {
          "speaker": {
            "type": "STRING",
            "enum": ["Male", "Female"],
            "description": "Strictly one of two allowed speaker labels."
          },
          "style": {
            "type": "STRING",
            "description": "Concise vocal delivery style hint inferred from expression, bubble shape, and punctuation (e.g. neutral, angry, shouting, calm, whisper, excited, sad, shocked, sarcastic)."
          },
          "text": {
            "type": "STRING",
            "description": "Clean English spoken dialogue with line-break hyphenation merged. No speaker labels, panel numbers, or decorative symbols."
          },
          "box_2d": {
            "type": "ARRAY",
            "description": "Optional normalized [ymin, xmin, ymax, xmax] bounding box of the speech bubble on a 0-1000 scale.",
            "items": { "type": "INTEGER" }
          }
        }
      }
    }
  }
}
```

### 4.2 Example Output

```json
{
  "is_dialogue_page": true,
  "reading_order": "rtl",
  "lines": [
    {
      "speaker": "Female",
      "style": "angry",
      "text": "You're late again! Do you even care what time it is?",
      "box_2d": [110, 560, 275, 810]
    },
    {
      "speaker": "Male",
      "style": "calm",
      "text": "Relax, the train stopped halfway here.",
      "box_2d": [320, 140, 465, 390]
    }
  ]
}
```

### 4.3 Extraction Rules & Post-Validation (`background.js`)
1. **English only:** Ignore non-English watermarks, scanlator credits, URLs, page numbers, silent action panels, and floating visual SFX (e.g., *BAM*, *WHOOSH*, *KRZZT*) unless clearly spoken inside a speech bubble.
2. **Speaker consistency:** Always assign `"Male"` or `"Female"` based on visual cues (the character the bubble tail points to, prior bubbles in the panel, thought bubble context). Ambiguous off-panel narration defaults consistently to `"Male"`.
3. **Validation invariants enforced in `background.js`:**
   - Parse JSON cleanly (stripping any accidental markdown code fences); reject non-object payloads.
   - Confirm `typeof is_dialogue_page === "boolean"`.
   - Confirm `reading_order` is `"rtl"` or `"ltr"` (falling back to the requested order if missing).
   - Confirm `Array.isArray(lines)`.
   - Every item must have `speaker` strictly in `{"Male", "Female"}`, non-empty trimmed `text`, a trimmed `style` string (empty/missing `style` normalizes to `"neutral"`), and optional `box_2d` validated as `[ymin, xmin, ymax, xmax]` integers clamped to `[0, 1000]` with `ymax > ymin && xmax > xmin` (normalized to `null` if invalid/missing).
   - If `lines.length === 0`, force `is_dialogue_page = false`.

---

## 5. Multi-Speaker TTS Request & Audio Format

**Model:** `gemini-3.8-flash-lite-tts`  
**Endpoint:** `POST https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-lite-tts:generateContent`

### 5.1 Structured Multi-Speaker Parts (`speechMetadata`)
> **Phase 3 Finding (`gemini-3.8-flash-lite-tts`):** The endpoint requires `speech_metadata.speaker` / `speechMetadata.speaker` on every text part in `contents` for multi-speaker generation. Inline prefixes (`Male:`) and stage directions are NOT used in `text` (so they are never read aloud).

Convert each entry in `DialogueScript.lines` into a structured `contents[0].parts[]` item:

```json
{
  "text": "You're late again! Do you even care what time it is?",
  "speechMetadata": {
    "speaker": "Female",
    "style": "angry"
  }
}
```

> **Style & single-speaker notes:** Omit `style` inside `speechMetadata` when it is `"neutral"` or empty. If a page only contains lines from one speaker (e.g., all `Male`), still pass the full 2-speaker `multiSpeakerVoiceConfig` containing both `Male` and `Female` entries so the config invariant holds consistently across requests.

### 5.2 Request Payload Shape (`multiSpeakerVoiceConfig`)

```json
{
  "contents": [
    {
      "parts": [
        {
          "text": "You're late again! Do you even care what time it is?",
          "speechMetadata": { "speaker": "Female", "style": "angry" }
        },
        {
          "text": "Relax, the train stopped halfway here.",
          "speechMetadata": { "speaker": "Male", "style": "calm" }
        }
      ]
    }
  ],
  "generationConfig": {
    "responseModalities": ["AUDIO"],
    "speechConfig": {
      "multiSpeakerVoiceConfig": {
        "speakerVoiceConfigs": [
          {
            "speaker": "Male",
            "voiceConfig": {
              "prebuiltVoiceConfig": { "voiceName": "<maleVoiceName>" }
            }
          },
          {
            "speaker": "Female",
            "voiceConfig": {
              "prebuiltVoiceConfig": { "voiceName": "<femaleVoiceName>" }
            }
          }
        ]
      }
    }
  }
}
```

### 5.3 Guaranteeing Playable `audio/wav`
1. Extract `candidates[0].content.parts[].inlineData` where `mimeType` starts with `audio/`.
2. Canonical output MIME type is `audio/wav`:
   - If returned bytes already begin with ASCII `"RIFF"` (and `"WAVE"` at offset 8), pass through directly as `audio/wav`.
   - If the API returns raw linear PCM (`audio/L16;codec=pcm;rate=24000` or similar without a RIFF header), prepend a standard 44-byte RIFF/WAVE header (mono, 16-bit LE, parsed sample rate defaulting to `24000 Hz`) inside `background.js` before returning `audio/wav` base64 to `content.js`.
3. `content.js` decodes base64 → `Uint8Array` → `new Blob([bytes], { type: "audio/wav" })` → `URL.createObjectURL(blob)` and plays via a single reusable `HTMLAudioElement` (`audio.playbackRate = settings.playbackRate`). Always call `URL.revokeObjectURL()` when evicting a page or clearing the cache.

---

## 6. Image Grabber (`comix.li`) Strategy

`content.js` discovers reader page images in priority order (never hardcoding a single brittle selector):
1. Query candidate `<img>` elements inside the active reader container (falling back to all `<img>` elements in `document.body` if no container matches).
2. Extract the highest-resolution image URL from `srcset` (largest `w` / `x` candidate), `currentSrc`, `data-original`, `data-src`, `data-lazy-src`, or `src` (ignoring `data:image/svg+xml` placeholders, tiny icons, avatars, ads, and UI chrome).
3. Filter out images under `400px` wide (checking natural width first, then rendered width; lazy images not yet decoded are checked via container/hint attributes and re-validated after load), deduplicate by canonical URL while preserving DOM order, and assign 0-based `pageIndex`.
4. Detect the **current visible page** using `IntersectionObserver` (or viewport center-line distance calculation on scroll) so clicking Play starts on the page the user is actually reading.
5. Watch DOM mutations with a debounced `MutationObserver` and URL changes (`popstate` / `location.href` polling) to handle lazy-loaded images and SPA chapter transitions.

---

## 7. Audio Playback Queue & 1-Page Look-Ahead Prefetch

### 7.1 State Machine (per `content.js` controller)

```text
IDLE
  │ (user clicks Play)
  ▼
FETCHING_IMAGE ──► EXTRACTING_SCRIPT ──► (is_dialogue_page === false?) ──► SKIPPED_EMPTY ──► advance to N+1
                                                  │ (true)
                                                  ▼
                                         SYNTHESIZING_AUDIO
                                                  │
                                                  ▼
                                                READY
                                                  │
                                                  ▼
                                               PLAYING ◄────► PAUSED
                                                  │
                            (audio ended)         │ (Stop / nav change)
                                                  ▼
                                        autoAdvance? N+1 : IDLE
```

Any unrecoverable failure transitions to `ERROR` (bubble turns error state with tooltip/message and Retry action; `PAUSE`/`STOP`/`NEXT`/`PREV` remain clickable).

### 7.2 Page Cache & Strict Prefetch Invariant

```js
// Bounded map: at most 2 entries retained in memory (current N + look-ahead N+1)
// Entry shape:
{
  pageIndex: number,
  imageUrl: string,
  status: "idle" | "loading" | "ready" | "empty" | "error",
  script: DialogueScript | null,
  audioBlobUrl: string | null,
  audioMimeType: "audio/wav",
  voiceKey: `${maleVoiceName}:${femaleVoiceName}`,
  error: string | null,
  requestIds: string[]
}
```

**Hard rules:**
1. **`MAX_PREFETCH_PAGES = 1`**: Prefetch triggers **only** when `autoPrefetch === true`, current page `N` is `READY` or `PLAYING`, `N + 1` exists in the page list, and `N + 1` is not already `loading` / `ready` / `empty`.
2. **Never prefetch `N + 2` or higher.** Even if page `N` is long or `N + 1` turns out `SKIPPED_EMPTY` during prefetch, stop prefetching there — do **not** chain-prefetch `N + 2` until playback actually advances to `N + 1`.
3. **Memory cap:** Evict and `URL.revokeObjectURL()` any cached entry outside `{N, N + 1}` (optionally retaining `N - 1` is disallowed for audio buffers to keep footprint predictable — re-fetch if user hits Prev).
4. **Voice change invalidation:** If `SETTINGS_CHANGED` alters `maleVoiceName` or `femaleVoiceName`, clear `audioBlobUrl` on all entries (keeping extracted `script` JSON so TTS regenerates without paying for a second Vision call!).
5. **Cancellation & `runId`:** Increment `runId` on Stop, Prev, Next, or chapter URL change; send `CANCEL_REQUEST` for any in-flight `requestId`s; ignore late promise resolutions whose `runId !== currentRunId`.
6. **Playback-rate updates:** Changing `playbackRate` applies immediately to the active `HTMLAudioElement` without invalidating cached audio or scripts.
7. **Empty-page handling on `autoAdvance`:** If page `N` resolves to `SKIPPED_EMPTY` (`is_dialogue_page === false`), briefly show `"No dialogue — skipping p.N"` in the bubble and advance to `N + 1` (with a safety cap of `MAX_CONSECUTIVE_EMPTY_SKIPS = 5` to prevent runaway API calls on covers/art-only chapters).
8. **Current-page priority:** If the user hits Next while `N + 1` is still prefetching, **attach to** the existing in-flight prefetch promise instead of firing a duplicate Gemini request.

---

## 8. HTTP 429 Retry & Backoff Policy

Centralized in `background.js` inside a single `fetchGeminiWithRetry()` wrapper shared by `gemini-3.5-flash-lite` and `gemini-3.8-flash-lite-tts`.

### 8.1 Parameters (`constants.js`)

| Constant | Value | Description |
| --- | --- | --- |
| `RETRY_MAX_ATTEMPTS` | `4` | 1 initial attempt + up to **3 retries** |
| `RETRY_BASE_DELAY_MS` | `1500` | Exponential backoff base (`1.5s`, `3s`, `6s`) |
| `RETRY_JITTER_MAX_MS` | `1000` | Random jitter added per retry to prevent synchronized spikes |
| `RETRY_MAX_DELAY_MS` | `30000` | Hard ceiling for any single wait (including `Retry-After`) |
| `REQUEST_TIMEOUT_MS` | `45000` | Per-attempt `AbortController` timeout |

### 8.2 Decision Table

| HTTP Status / Error | Retryable? | Action |
| --- | --- | --- |
| `429 Too Many Requests` | **Yes** | Parse `Retry-After` header (seconds or HTTP-date). Use `min(retryAfterMs, RETRY_MAX_DELAY_MS)` if valid; otherwise `min(BASE * 2^attempt + random(0..JITTER), MAX)`. Set global `rateLimitUntilMs`. Emit `RATE_LIMIT_STATUS`. |
| `500`, `502`, `503`, `504` | **Yes** | Exponential backoff + jitter (same cap and retry budget). |
| Network error / timeout | **Yes** (once per budget) | Backoff + jitter; classify as `UPSTREAM_ERROR` if exhausted. |
| `400`, `401`, `403`, `404` | **No** | Fail immediately (`INVALID_API_KEY` for `401`/`403`, `UPSTREAM_ERROR` otherwise). |
| `AbortError` (cancelled) | **No** | Stop immediately; return `CANCELLED`. |

### 8.3 Shared Cooldown Gate (Anti-Storm Rule)
- `background.js` tracks `rateLimitUntilMs` in memory.
- Before issuing any Gemini API request (including a look-ahead prefetch), if `Date.now() < rateLimitUntilMs`, wait until `rateLimitUntilMs` expires (still respecting cancellation!).
- If a 429 occurs during a **look-ahead prefetch**, emit a non-intrusive status note and do **not** interrupt playback of page `N`. If retries still fail for the prefetch, mark `N + 1` as `error` so the user only sees the retry prompt if/when they advance to `N + 1`.

### 8.4 Retry-After Parsing
```text
If Retry-After header is numeric (e.g. "5"):
    delayMs = Number(header) * 1000
Else if Retry-After is a valid HTTP-date:
    delayMs = Date.parse(header) - Date.now()
If delayMs is invalid or <= 0:
    fall back to exponential backoff + jitter
Always clamp delayMs to [250, RETRY_MAX_DELAY_MS]
```

---

## 9. UI Surface Summary

### Floating Bubble & Subtitles (`content.js` + `content.css`)
- Draggable collapsed pill showing pulsing status dot, page indicator (`4/6`), and inline Pause button when playing (**Minimal Bubble Mode**).
- Expands on click into a compact panel with:
  - Prev (`‹`), Play/Pause/Resume, Stop (`■`), Next (`›`) buttons
  - Reading Direction toggle (`RTL Manga` / `LTR Comic`) & playback speed selector (`0.5x`–`2.0x`)
  - Prefetch status (`PF p.5…` / `PF p.5 ✓`) & **End of Chapter** badge
  - Status line (with 2-line+ wrapped error box and full hover `title`)
- Optional **Live Subtitle Pill** centered at bottom showing current estimated spoken line with colored `Male` / `Female` badge.
- Keyboard shortcuts: `Space` (Play/Pause), `ArrowLeft`/`J` (Prev), `ArrowRight`/`K` (Next), `[`/`]` (Speed down/up).

### Toolbar Popup (`popup.html` + `popup.js` + `popup.css`)
- Password-masked Gemini API key input + `"Saved (length N)"` status + Save / Test Key / Clear (never displays the raw key).
- Default reading direction, Male & Female voice inputs with prebuilt `<datalist>` suggestions, playback speed select.
- Live-synced toggles: Auto-Advance, 1-Page Prefetch, Follow-Scroll Mode, Live Subtitle Pill, Minimal Bubble Mode, Auto-Next Chapter.
- Active `comix.li` tab readout (`GET_TAB_STATE`) and Prev / Play-Pause / Stop / Next remote controls (`CONTROL_ACTION`).
