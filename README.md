<div align="center">
  <img src="manga_voice_ext/icons/icon128.png" alt="Manga Voice Logo" width="128" height="128" />

  <h1>Manga Voice</h1>

  <p><strong>AI-powered English manga, PDF &amp; comic voice reader for Microsoft Edge &amp; Vivaldi</strong></p>

  <hr />

  <p>
    <img src="https://img.shields.io/badge/version-v1.4.0-2ea44f?style=flat-square" alt="Version" />
    <img src="https://img.shields.io/badge/Manifest-V3-6f42c1?style=flat-square" alt="Manifest V3" />
    <img src="https://img.shields.io/badge/Browser-Edge%20%7C%20Vivaldi-0078D7?style=flat-square&logo=microsoftedge&logoColor=white" alt="Edge and Vivaldi" />
    <img src="https://img.shields.io/badge/Build-Zero--Build%20JS-f7df1e?style=flat-square&logo=javascript&logoColor=black" alt="Zero Build" />
    <img src="https://img.shields.io/badge/Powered%20by-Gemini%20Vision%20%26%20TTS-4285F4?style=flat-square&logo=googlegemini&logoColor=white" alt="Gemini API" />
  </p>
</div>

<br />

## Demo

▶️ Watch Manga Voice Demo (with Audio)

<div align="center">
  <video src="https://raw.githubusercontent.com/Sazin31/Manga-voice/refs/heads/main/manga-voice-demo%20(2).mp4" controls width="100%"></video>
</div>

---

## Features

- **Tail-First 5-Role Speaker Detection** — Uses Gemini Vision (`gemini-3.5-flash-lite`) to trace speech-bubble tails and narration boxes before assigning one of **5 speaker roles**: `male`, `female`, `boy`, `girl`, and `narrator`.
- **Multi-Speaker Gemini TTS + Free Fallback** — Generates expressive `audio/wav` playback with `multiSpeakerVoiceConfig` mapped to Male/Female voice slots and role-aware style hints. Automatically falls back on HTTP `429` quota limits: `gemini-3.8-flash-lite-tts` → `gemini-3.1-flash-tts-preview` → `browser-tts` (Edge TTS, free & unlimited).
- **Click-to-Override Speaker Badges** — Cycle any bubble's speaker role locally with **0 extra API calls**.
- **Online Manga & Local Archives** — Reads English manga directly on `comix.li`, plus offline local **PDF** (text extracted locally via bundled `pdf.js` with `0` API calls) and **`.cbr` RAR comic archives** via bundled `node-unrar-js`.
- **1-Page Look-Ahead Prefetch** — Prefetches at most `N + 1` while page `N` plays, keeping latency low without wasting quota.
- **CORS-Safe Background Fetching** — Image bytes and Gemini REST requests are handled exclusively by `background.js` so cross-origin manga CDNs work cleanly.
- **Zero-Build Vanilla Extension** — Pure HTML/CSS/JavaScript with no npm build step, no bundler, and no remote runtime dependencies.

---

## Supported Platforms & Sources

| Category | Details |
| :--- | :--- |
| **Browsers** | Microsoft Edge, Vivaldi (Chromium Manifest V3) |
| **Online Reader** | English manga on `comix.li` (`*://*.comix.li/*`) |
| **Local Reader** | `reader.html` — PDF (text & scanned fallback), `.cbr` comic archives |
| **Language Scope** | English dialogue & text only (non-dialogue/SFX-only pages are skipped cleanly) |

---

## Models & Fallback Chain

| Stage | Model / Engine |
| :--- | :--- |
| **Vision (OCR + Speaker Detection)** | `gemini-3.5-flash-lite` (strict structured JSON output) |
| **Default TTS** | `gemini-3.8-flash-lite-tts` |
| **Selectable TTS Options** | `gemini-3.8-flash-lite-tts`, `gemini-3.1-flash-tts-preview`, `gemini-3.8-flash-tts`, `gemini-2.5-flash-preview-tts`, `browser-tts` |
| **Auto Fallback (on `429` quota)** | `gemini-3.8-flash-lite-tts` → `gemini-3.1-flash-tts-preview` → `browser-tts` (Edge TTS) |

---

## Installation (Load Unpacked)

1. Clone or download this repository.
2. Open `edge://extensions` (Edge) or `vivaldi://extensions` (Vivaldi).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the `manga_voice_ext` folder.
5. Click the **Manga Voice** extension icon to open Settings and enter your Gemini API key.

---

## Privacy & API Key Security

- All API keys (`geminiApiKey`, optional separate `visionApiKey` and `ttsApiKey`) are stored **exclusively in `chrome.storage.local`** inside your browser.
- Keys are **never** hardcoded in the repository, synced to `chrome.storage.sync`, logged, or exposed to `content.js` / `reader.js`.
- Only `background.js` reads API keys when calling `https://generativelanguage.googleapis.com/*`.
- No Gemini API call runs automatically on page load — processing only starts when you click **Play**.

---

## Project Structure

```text
manga_voice_ext/
├── manifest.json       # Manifest V3 config & permissions
├── constants.js        # Shared constants across extension contexts
├── background.js       # Service worker: CORS-safe image fetch, Gemini Vision & TTS, API key isolation
├── content.js / .css   # comix.li DOM discovery, floating play UI & speaker badges
├── popup.html / .js / .css   # Extension settings (API keys, models, voices, playback speed)
├── reader.html / .js / .css  # Local PDF & CBR comic reader UI
├── comic-archive.js    # Local comic archive extraction helper
├── icons/              # Extension icons (16, 48, 128)
└── lib/                # Locally bundled pdf.js & node-unrar-js (offline)
```

---

<div align="center">
  <sub>Built as a zero-build Manifest V3 extension for Edge &amp; Vivaldi.</sub>
</div>
