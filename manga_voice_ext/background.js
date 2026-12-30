/* Manga Voice Extension — Service Worker (Phase 5: Dual Keys, box_2d Vision, 2-Speaker TTS, Reader Handoff). */
importScripts("constants.js");

const {
  GEMINI_API_BASE,
  MODELS,
  TTS_MODELS,
  BROWSER_TTS_MODEL,
  SPEAKERS,
  LIMITS,
  RETRY,
  STORAGE_KEYS,
  DEFAULT_SETTINGS,
  READING_ORDERS,
  MSG,
  ERROR_CODES
} = globalThis.MVE_CONSTANTS;

const ALLOWED_SPEAKERS = new Set(SPEAKERS);

function normalizeSpeaker(raw) {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (ALLOWED_SPEAKERS.has(s)) return s;
  return "male";
}

function mapSpeakerToTtsVoiceAndStyle(speaker, rawStyle) {
  const normalized = normalizeSpeaker(speaker);
  const baseStyle =
    typeof rawStyle === "string" && rawStyle.trim() && rawStyle.trim().toLowerCase() !== "neutral"
      ? rawStyle.trim()
      : "";

  switch (normalized) {
    case "female":
      return { voiceSpeaker: "Female", style: baseStyle };
    case "girl":
      return {
        voiceSpeaker: "Female",
        style: baseStyle ? `young girl, ${baseStyle}` : "young girl"
      };
    case "boy":
      return {
        voiceSpeaker: "Male",
        style: baseStyle ? `young boy, ${baseStyle}` : "young boy"
      };
    case "narrator":
      return {
        voiceSpeaker: "Male",
        style: baseStyle ? `deep calm narrator, ${baseStyle}` : "deep calm narrator"
      };
    case "male":
    default:
      return { voiceSpeaker: "Male", style: baseStyle };
  }
}
const activeRequests = new Map();
// Track 429 cooldowns per model so a rate limit on 3.8 TTS never blocks 3.1 TTS fallback.
const rateLimitUntilByModel = new Map();

function ok(data) {
  return { ok: true, data };
}

function fail(code, message, extra = {}) {
  return {
    ok: false,
    error: {
      code,
      message,
      retryable: Boolean(extra.retryable),
      ...(extra.status !== undefined ? { status: extra.status } : {}),
      ...(extra.retryAfterMs !== undefined ? { retryAfterMs: extra.retryAfterMs } : {})
    }
  };
}

function createAbortError(message = "Request cancelled.") {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function registerRequest(requestId) {
  if (!requestId) return null;
  const entry = {
    cancelled: false,
    controller: null,
    sleepTimer: null,
    sleepReject: null
  };
  activeRequests.set(requestId, entry);
  return entry;
}

function cancelRequest(requestId) {
  const entry = activeRequests.get(requestId);
  if (!entry) return false;
  entry.cancelled = true;
  if (entry.controller) {
    entry.controller.abort();
  }
  if (entry.sleepTimer !== null) {
    clearTimeout(entry.sleepTimer);
    entry.sleepTimer = null;
  }
  if (entry.sleepReject) {
    const reject = entry.sleepReject;
    entry.sleepReject = null;
    reject(createAbortError("Cancelled by user."));
  }
  activeRequests.delete(requestId);
  return true;
}

function cleanupRequest(requestId) {
  if (!requestId) return;
  const entry = activeRequests.get(requestId);
  if (entry && entry.sleepTimer !== null) {
    clearTimeout(entry.sleepTimer);
    entry.sleepTimer = null;
  }
  activeRequests.delete(requestId);
}

function cancellableSleep(ms, reqEntry) {
  if (ms <= 0) return Promise.resolve();
  if (reqEntry && reqEntry.cancelled) {
    return Promise.reject(createAbortError("Cancelled by user."));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (reqEntry) {
        reqEntry.sleepTimer = null;
        reqEntry.sleepReject = null;
      }
      resolve();
    }, ms);
    if (reqEntry) {
      reqEntry.sleepTimer = timer;
      reqEntry.sleepReject = reject;
    }
  });
}

function emitRateLimitStatus(tabId, payload) {
  if (typeof tabId !== "number" || tabId < 0) return;
  chrome.tabs.sendMessage(tabId, {
    type: MSG.RATE_LIMIT_STATUS,
    payload
  }).catch(() => {
    // Tab may have navigated or closed; ignore delivery errors.
  });
}

function parseRetryAfterMs(headerValue) {
  if (!headerValue || typeof headerValue !== "string") return null;
  const trimmed = headerValue.trim();
  if (!trimmed) return null;

  let delayMs = NaN;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    delayMs = Number(trimmed) * 1000;
  } else {
    const targetMs = Date.parse(trimmed);
    if (Number.isFinite(targetMs)) {
      delayMs = targetMs - Date.now();
    }
  }

  if (!Number.isFinite(delayMs) || delayMs <= 0) return null;
  return Math.min(Math.max(RETRY.MIN_DELAY_MS, Math.round(delayMs)), RETRY.MAX_DELAY_MS);
}

function computeBackoffDelayMs(attemptIndex) {
  const exp = RETRY.BASE_DELAY_MS * Math.pow(2, attemptIndex);
  const jitter = Math.floor(Math.random() * (RETRY.JITTER_MAX_MS + 1));
  return Math.min(Math.max(RETRY.MIN_DELAY_MS, exp + jitter), RETRY.MAX_DELAY_MS);
}

function extractGeminiErrorDetail(rawText) {
  if (!rawText) return "";
  try {
    const parsed = JSON.parse(rawText);
    const msg = parsed?.error?.message;
    if (typeof msg === "string" && msg.trim()) {
      return msg.trim().slice(0, 260);
    }
  } catch {
    // Non-JSON error body.
  }
  return rawText.trim().slice(0, 260);
}

async function fetchGeminiWithRetry({
  url,
  apiKey,
  body,
  requestId,
  tabId,
  stage,
  modelKey = "",
  isPrefetch = false,
  failFastOn429 = false
}) {
  const reqEntry = registerRequest(requestId);
  const maxRetries = RETRY.MAX_ATTEMPTS - 1;
  const gateKey = modelKey || stage;
  let lastRetryAfterMs = null;

  try {
    for (let attempt = 0; attempt < RETRY.MAX_ATTEMPTS; attempt += 1) {
      if (reqEntry && reqEntry.cancelled) {
        return fail(ERROR_CODES.CANCELLED, "Request cancelled.");
      }

      // Per-model cooldown gate so overlapping requests don't amplify 429 storms on that model,
      // while allowing instant fallback to a different TTS model quota bucket.
      const modelCooldownUntil = rateLimitUntilByModel.get(gateKey) || 0;
      const waitForGateMs = modelCooldownUntil - Date.now();
      if (waitForGateMs > 0) {
        if (failFastOn429) {
          const stageLabel = stage === "tts" ? "TTS" : "Vision";
          return fail(
            ERROR_CODES.RATE_LIMITED,
            `[${stageLabel}] ${gateKey} is cooling down after HTTP 429 — trying fallback.`,
            { status: 429, retryable: false, retryAfterMs: waitForGateMs }
          );
        }
        emitRateLimitStatus(tabId, {
          requestId,
          attempt,
          maxRetries,
          delayMs: waitForGateMs,
          retryAtMs: modelCooldownUntil,
          stage,
          isPrefetch
        });
        await cancellableSleep(waitForGateMs, reqEntry);
      }

      const controller = new AbortController();
      let timedOut = false;
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, RETRY.REQUEST_TIMEOUT_MS);

      if (reqEntry) {
        reqEntry.controller = controller;
      }

      let response;
      try {
        response = await fetch(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey
          },
          body: JSON.stringify(body),
          signal: controller.signal
        });
      } catch (err) {
        clearTimeout(timeoutTimer);
        if (reqEntry) reqEntry.controller = null;

        if (reqEntry && reqEntry.cancelled) {
          return fail(ERROR_CODES.CANCELLED, "Request cancelled.");
        }

        const isLastAttempt = attempt >= maxRetries;
        if (isLastAttempt) {
          return fail(
            ERROR_CODES.UPSTREAM_ERROR,
            timedOut
              ? `Gemini request timed out after ${RETRY.REQUEST_TIMEOUT_MS / 1000}s.`
              : `Network error calling Gemini API: ${err?.message || String(err)}`,
            { retryable: true }
          );
        }

        const delayMs = computeBackoffDelayMs(attempt);
        const retryAtMs = Date.now() + delayMs;
        emitRateLimitStatus(tabId, {
          requestId,
          attempt: attempt + 1,
          maxRetries,
          delayMs,
          retryAtMs,
          stage,
          isPrefetch
        });
        await cancellableSleep(delayMs, reqEntry);
        continue;
      } finally {
        clearTimeout(timeoutTimer);
        if (reqEntry) reqEntry.controller = null;
      }

      if (response.ok) {
        let json;
        try {
          json = await response.json();
        } catch (err) {
          return fail(
            ERROR_CODES.UPSTREAM_ERROR,
            `Failed parsing Gemini JSON response: ${err?.message || String(err)}`
          );
        }
        return ok(json);
      }

      const rawErrorText = await response.text().catch(() => "");
      const detail = extractGeminiErrorDetail(rawErrorText);
      const status = response.status;

      // Non-retryable client errors.
      if (status === 401 || status === 403) {
        return fail(
          ERROR_CODES.INVALID_API_KEY,
          detail || `Gemini API rejected key (HTTP ${status}).`,
          { status, retryable: false }
        );
      }
      if (status === 400 || status === 404) {
        return fail(
          ERROR_CODES.UPSTREAM_ERROR,
          detail || `Gemini API error (HTTP ${status}).`,
          { status, retryable: false }
        );
      }

      // Retryable: 429 and transient 5xx.
      const isRateLimit = status === 429;
      const isTransient5xx = status === 500 || status === 502 || status === 503 || status === 504;
      if (!isRateLimit && !isTransient5xx) {
        return fail(
          ERROR_CODES.UPSTREAM_ERROR,
          detail || `Gemini API error (HTTP ${status}).`,
          { status, retryable: false }
        );
      }

      // Fail fast on daily-quota (PerDay / RPD) 429s or when another fallback model is queued.
      const isDailyQuotaExhausted =
        isRateLimit && /per\s*day|PerDay|daily|RPD/i.test(detail || "");
      const headerDelayMs = isRateLimit ? parseRetryAfterMs(response.headers.get("retry-after")) : null;
      const delayMs = headerDelayMs ?? computeBackoffDelayMs(attempt);
      lastRetryAfterMs = delayMs;

      if (isRateLimit && (isDailyQuotaExhausted || failFastOn429)) {
        rateLimitUntilByModel.set(gateKey, Math.max(rateLimitUntilByModel.get(gateKey) || 0, Date.now() + delayMs));
        const stageLabel = stage === "tts" ? "TTS" : "Vision";
        return fail(
          ERROR_CODES.RATE_LIMITED,
          `[${stageLabel}] ${gateKey} quota exceeded (HTTP 429 — fast fallback). ${detail}`,
          { status, retryable: false, retryAfterMs: delayMs }
        );
      }

      if (attempt >= maxRetries) {
        const stageLabel = stage === "tts" ? "TTS" : "Vision";
        return fail(
          isRateLimit ? ERROR_CODES.RATE_LIMITED : ERROR_CODES.UPSTREAM_ERROR,
          isRateLimit
            ? `[${stageLabel}] Rate limited (HTTP 429) after ${maxRetries} retries.${detail ? ` ${detail}` : ""}`
            : `[${stageLabel}] Gemini server error (HTTP ${status}) after ${maxRetries} retries.${detail ? ` ${detail}` : ""}`,
          { status, retryable: true, retryAfterMs: lastRetryAfterMs }
        );
      }

      const retryAtMs = Date.now() + delayMs;
      if (isRateLimit) {
        rateLimitUntilByModel.set(gateKey, Math.max(rateLimitUntilByModel.get(gateKey) || 0, retryAtMs));
      }

      console.warn(`[MVE:BG] Gemini HTTP ${status} on ${stage}; retrying in ${delayMs}ms (${attempt + 1}/${maxRetries}).`);
      emitRateLimitStatus(tabId, {
        requestId,
        attempt: attempt + 1,
        maxRetries,
        delayMs,
        retryAtMs,
        stage,
        isPrefetch
      });
      await cancellableSleep(delayMs, reqEntry);
    }

    return fail(ERROR_CODES.UPSTREAM_ERROR, "Retry loop exhausted unexpectedly.");
  } catch (err) {
    if (err && err.name === "AbortError") {
      return fail(ERROR_CODES.CANCELLED, "Request cancelled.");
    }
    return fail(ERROR_CODES.UPSTREAM_ERROR, err?.message || String(err));
  } finally {
    cleanupRequest(requestId);
  }
}

function detectImageMimeFromBytes(bytes) {
  if (bytes.length < 12) return null;

  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    return "image/gif";
  }
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  if (
    bytes[4] === 0x66 &&
    bytes[5] === 0x74 &&
    bytes[6] === 0x79 &&
    bytes[7] === 0x70
  ) {
    const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (brand === "heic" || brand === "heix" || brand === "mif1") return "image/heif";
  }
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }

  return null;
}

function normalizeMimeType(rawHeader) {
  if (!rawHeader || typeof rawHeader !== "string") return "";
  return rawHeader.split(";")[0].trim().toLowerCase();
}

function arrayBufferToBase64(buffer) {
  return uint8ArrayToBase64(new Uint8Array(buffer));
}

function uint8ArrayToBase64(bytes) {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}

function base64ToUint8Array(base64) {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function isRiffWave(bytes) {
  if (bytes.length < 12) return false;
  return (
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x41 && // A
    bytes[10] === 0x56 && // V
    bytes[11] === 0x45 // E
  );
}

function parseSampleRateFromMime(mimeType) {
  if (!mimeType || typeof mimeType !== "string") return 24000;
  const match = mimeType.match(/rate=(\d+)/i);
  if (match) {
    const parsed = Number(match[1]);
    if (Number.isFinite(parsed) && parsed >= 8000 && parsed <= 96000) {
      return parsed;
    }
  }
  return 24000;
}

function wrapPcm16InWav(pcmBytes, sampleRate = 24000, numChannels = 1, bitsPerSample = 16) {
  const blockAlign = (numChannels * bitsPerSample) / 8;
  const byteRate = sampleRate * blockAlign;
  const dataSize = pcmBytes.byteLength;
  const wavBuffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(wavBuffer);

  const writeAscii = (offset, str) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeAscii(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(8, "WAVE");
  writeAscii(12, "fmt ");
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM audio format
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(36, "data");
  view.setUint32(40, dataSize, true);

  new Uint8Array(wavBuffer, 44).set(pcmBytes);
  return new Uint8Array(wavBuffer);
}

function ensureWavAudio(rawBase64, rawMimeType) {
  const bytes = base64ToUint8Array(rawBase64);
  if (bytes.byteLength === 0) {
    throw new Error("TTS returned empty audio bytes.");
  }

  if (isRiffWave(bytes)) {
    return {
      mimeType: "audio/wav",
      base64: rawBase64,
      byteLength: bytes.byteLength,
      wrappedFromPcm: false
    };
  }

  const sampleRate = parseSampleRateFromMime(rawMimeType);
  const wavBytes = wrapPcm16InWav(bytes, sampleRate, 1, 16);
  return {
    mimeType: "audio/wav",
    base64: uint8ArrayToBase64(wavBytes),
    byteLength: wavBytes.byteLength,
    wrappedFromPcm: true
  };
}

function buildTtsParts(script) {
  const lines = Array.isArray(script?.lines) ? script.lines : [];
  const parts = [];

  for (const line of lines) {
    const text = typeof line.text === "string" ? line.text.trim() : "";
    if (!text) continue;

    const { voiceSpeaker, style } = mapSpeakerToTtsVoiceAndStyle(line.speaker, line.style);
    const speechMetadata = style ? { speaker: voiceSpeaker, style } : { speaker: voiceSpeaker };
    parts.push({
      text,
      speechMetadata
    });
  }

  return parts;
}

function extractAudioPartFromGeminiResponse(apiResponse) {
  const parts = apiResponse?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts) || parts.length === 0) {
    const blockReason = apiResponse?.promptFeedback?.blockReason;
    const finishReason = apiResponse?.candidates?.[0]?.finishReason;
    throw new Error(
      `No TTS content parts returned (finishReason: ${finishReason || "none"}, blockReason: ${blockReason || "none"}).`
    );
  }

  for (const part of parts) {
    const inline = part?.inlineData || part?.inline_data;
    if (!inline) continue;
    const mimeType = typeof inline.mimeType === "string"
      ? inline.mimeType
      : (typeof inline.mime_type === "string" ? inline.mime_type : "");
    const data = typeof inline.data === "string" ? inline.data.trim() : "";
    if (data && (!mimeType || mimeType.toLowerCase().startsWith("audio/"))) {
      return {
        rawBase64: data,
        rawMimeType: mimeType || "audio/wav"
      };
    }
  }

  throw new Error("TTS response contained no audio inlineData payload.");
}

async function resolveApiKey(purpose) {
  const stored = await chrome.storage.local.get([
    STORAGE_KEYS.API_KEY,
    STORAGE_KEYS.VISION_API_KEY,
    STORAGE_KEYS.TTS_API_KEY
  ]);
  const primary =
    typeof stored[STORAGE_KEYS.API_KEY] === "string"
      ? stored[STORAGE_KEYS.API_KEY].trim()
      : "";
  const vision =
    typeof stored[STORAGE_KEYS.VISION_API_KEY] === "string"
      ? stored[STORAGE_KEYS.VISION_API_KEY].trim()
      : "";
  const tts =
    typeof stored[STORAGE_KEYS.TTS_API_KEY] === "string"
      ? stored[STORAGE_KEYS.TTS_API_KEY].trim()
      : "";

  if (purpose === "vision") return vision || primary;
  if (purpose === "tts") return tts || primary;
  return primary;
}

function buildLegacyTtsTranscript(script) {
  const lines = Array.isArray(script?.lines) ? script.lines : [];
  const formatted = lines
    .map((line) => {
      const text = typeof line.text === "string" ? line.text.trim() : "";
      if (!text) return "";
      const { voiceSpeaker, style } = mapSpeakerToTtsVoiceAndStyle(line.speaker, line.style);
      const stylePrefix = style ? `(${style}) ` : "";
      return `${voiceSpeaker}: ${stylePrefix}${text}`;
    })
    .filter(Boolean);

  if (formatted.length === 0) return "";
  return [
    "Read the following English manga dialogue aloud naturally and expressively.",
    "Follow each speaker label (Male or Female) and any parenthetical style cue strictly, WITHOUT reading the speaker names or parenthetical cues aloud.",
    "",
    ...formatted
  ].join("\n");
}

function normalizeTtsModel(raw) {
  if (typeof raw === "string" && TTS_MODELS.includes(raw.trim())) {
    return raw.trim();
  }
  return DEFAULT_SETTINGS.ttsModel;
}

function buildTtsFallbackChain(selectedModel) {
  switch (selectedModel) {
    case "gemini-3.8-flash-lite-tts":
      return ["gemini-3.8-flash-lite-tts", "gemini-3.1-flash-tts-preview"];
    case "gemini-3.8-flash-tts":
      return ["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts", "gemini-3.1-flash-tts-preview"];
    case "gemini-3.1-flash-tts-preview":
      return ["gemini-3.1-flash-tts-preview"];
    case "gemini-2.5-flash-preview-tts":
      return ["gemini-2.5-flash-preview-tts", "gemini-3.1-flash-tts-preview"];
    case BROWSER_TTS_MODEL:
      return [];
    default:
      return [selectedModel];
  }
}

function buildTtsRequestBody(ttsModel, script, maleVoiceName, femaleVoiceName) {
  const usesSpeechMetadata = ttsModel.startsWith("gemini-3.8-");
  let contentsParts;
  if (usesSpeechMetadata) {
    const ttsParts = buildTtsParts(script);
    if (ttsParts.length === 0) return null;
    contentsParts = ttsParts;
  } else {
    const transcript = buildLegacyTtsTranscript(script);
    if (!transcript) return null;
    contentsParts = [{ text: transcript }];
  }

  return {
    usesSpeechMetadata,
    body: {
      contents: [{ parts: contentsParts }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: {
          multiSpeakerVoiceConfig: {
            speakerVoiceConfigs: [
              {
                speaker: "Male",
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: maleVoiceName }
                }
              },
              {
                speaker: "Female",
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: femaleVoiceName }
                }
              }
            ]
          }
        }
      }
    }
  };
}

async function handleSynthesizePageTts(payload, requestId, senderTabId) {
  const stored = await chrome.storage.local.get([
    STORAGE_KEYS.MALE_VOICE,
    STORAGE_KEYS.FEMALE_VOICE,
    STORAGE_KEYS.TTS_MODEL
  ]);

  const selectedModel = normalizeTtsModel(stored[STORAGE_KEYS.TTS_MODEL]);
  const rawScript = payload && payload.script ? payload.script : null;
  const pageIndex = payload && Number.isInteger(payload.pageIndex) ? payload.pageIndex : 0;

  let script;
  try {
    script = validateDialogueScript(rawScript, DEFAULT_SETTINGS.readingOrder);
  } catch (err) {
    return fail(
      ERROR_CODES.SCHEMA_VALIDATION_FAILED,
      `Invalid DialogueScript passed to TTS: ${err?.message || String(err)}`
    );
  }

  if (!script.is_dialogue_page || script.lines.length === 0) {
    return fail(
      ERROR_CODES.NO_AUDIO_DATA,
      "DialogueScript has no spoken lines to synthesize."
    );
  }

  if (selectedModel === BROWSER_TTS_MODEL) {
    return ok({
      fallbackToBrowserTts: true,
      model: BROWSER_TTS_MODEL,
      fallbackFrom: BROWSER_TTS_MODEL,
      reason: "Browser / Edge TTS selected."
    });
  }

  const apiKey = await resolveApiKey("tts");
  if (!apiKey) {
    return fail(
      ERROR_CODES.MISSING_API_KEY,
      "No Gemini TTS or primary API key saved in chrome.storage.local."
    );
  }

  const maleVoiceName =
    typeof stored[STORAGE_KEYS.MALE_VOICE] === "string" && stored[STORAGE_KEYS.MALE_VOICE].trim()
      ? stored[STORAGE_KEYS.MALE_VOICE].trim()
      : DEFAULT_SETTINGS.maleVoiceName;
  const femaleVoiceName =
    typeof stored[STORAGE_KEYS.FEMALE_VOICE] === "string" && stored[STORAGE_KEYS.FEMALE_VOICE].trim()
      ? stored[STORAGE_KEYS.FEMALE_VOICE].trim()
      : DEFAULT_SETTINGS.femaleVoiceName;

  const chain = buildTtsFallbackChain(selectedModel);
  const isPrefetch = Boolean(payload && payload.isPrefetch);
  let lastError = null;

  for (let i = 0; i < chain.length; i += 1) {
    const ttsModel = chain[i];
    const hasNextGemini = i < chain.length - 1;
    const built = buildTtsRequestBody(ttsModel, script, maleVoiceName, femaleVoiceName);
    if (!built) {
      return fail(
        ERROR_CODES.NO_AUDIO_DATA,
        "DialogueScript has no non-empty spoken lines to synthesize."
      );
    }

    const endpoint = `${GEMINI_API_BASE}/models/${ttsModel}:generateContent`;
    const apiResult = await fetchGeminiWithRetry({
      url: endpoint,
      apiKey,
      body: built.body,
      requestId,
      tabId: senderTabId,
      stage: "tts",
      modelKey: ttsModel,
      isPrefetch,
      // Always fast-fail on 429 inside TTS chain so fallback (3.8 -> 3.1 -> Edge TTS) happens immediately.
      failFastOn429: true
    });

    if (apiResult.ok) {
      let audioOut;
      let rawMimeType = "";
      try {
        const extracted = extractAudioPartFromGeminiResponse(apiResult.data);
        rawMimeType = extracted.rawMimeType;
        audioOut = ensureWavAudio(extracted.rawBase64, extracted.rawMimeType);
      } catch (err) {
        console.error(`[MVE:BG] TTS audio extraction failed (${ttsModel}):`, err?.message || err);
        return fail(
          ERROR_CODES.NO_AUDIO_DATA,
          `Failed extracting audio/wav from TTS response: ${err?.message || String(err)}`
        );
      }

      const usedFallback = ttsModel !== selectedModel;
      console.info("[MVE:BG] SYNTHESIZE_PAGE_TTS ok:", {
        model: ttsModel,
        selectedModel,
        usedFallback,
        usesSpeechMetadata: built.usesSpeechMetadata,
        pageIndex,
        lineCount: script.lines.length,
        speakerCount: 2,
        voices: { Male: maleVoiceName, Female: femaleVoiceName },
        rawMimeType,
        mimeType: audioOut.mimeType,
        wrappedFromPcm: audioOut.wrappedFromPcm,
        byteLength: audioOut.byteLength,
        base64Length: audioOut.base64.length
      });

      return ok({
        mimeType: audioOut.mimeType,
        base64: audioOut.base64,
        byteLength: audioOut.byteLength,
        model: ttsModel,
        fallbackFrom: usedFallback ? selectedModel : null,
        speakerCount: 2
      });
    }

    lastError = apiResult.error;
    if (lastError?.code === ERROR_CODES.CANCELLED || lastError?.code === ERROR_CODES.INVALID_API_KEY) {
      return apiResult;
    }

    const canFallback =
      lastError?.code === ERROR_CODES.RATE_LIMITED ||
      lastError?.status === 429 ||
      lastError?.status === 404;

    if (!canFallback) {
      return apiResult;
    }

    if (hasNextGemini) {
      console.warn(`[MVE:BG] TTS ${ttsModel} hit ${lastError.status || lastError.code}; falling back to ${chain[i + 1]} on same API key.`);
    }
  }

  // All Gemini TTS models in the chain hit quota / unavailability -> fall back to Edge TTS (speechSynthesis).
  console.warn(`[MVE:BG] All Gemini TTS models exhausted (${chain.join(" -> ")}); falling back to ${BROWSER_TTS_MODEL}.`);
  return ok({
    fallbackToBrowserTts: true,
    model: BROWSER_TTS_MODEL,
    fallbackFrom: selectedModel,
    reason: lastError?.message || "Gemini TTS quota exhausted."
  });
}

async function readImageDimensions(bytes, mimeType) {
  if (typeof createImageBitmap !== "function") {
    return { width: null, height: null };
  }
  let bitmap = null;
  try {
    const blob = new Blob([bytes], { type: mimeType });
    bitmap = await createImageBitmap(blob);
    return { width: bitmap.width, height: bitmap.height };
  } catch (err) {
    console.warn("[MVE:BG] Unable to decode image dimensions:", err?.message || err);
    return { width: null, height: null };
  } finally {
    if (bitmap && typeof bitmap.close === "function") {
      bitmap.close();
    }
  }
}

async function fetchImageOnce(imageUrl, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(imageUrl, {
      ...options,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

async function handleFetchImageBase64(payload) {
  const rawUrl = payload && typeof payload.imageUrl === "string" ? payload.imageUrl.trim() : "";
  if (!rawUrl) {
    return fail(ERROR_CODES.INVALID_IMAGE_URL, "Missing imageUrl in FETCH_IMAGE_BASE64 request.");
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return fail(ERROR_CODES.INVALID_IMAGE_URL, `Invalid image URL: ${rawUrl}`);
  }

  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    return fail(ERROR_CODES.INVALID_IMAGE_URL, `Unsupported image protocol: ${parsedUrl.protocol}`);
  }

  let response;
  try {
    const baseOptions = {
      method: "GET",
      credentials: "omit",
      headers: {
        Accept: "image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8,*/*;q=0.5"
      }
    };
    response = await fetchImageOnce(
      parsedUrl.href,
      baseOptions,
      LIMITS.IMAGE_FETCH_TIMEOUT_MS
    );

    if (response.status === 403) {
      response = await fetchImageOnce(
        parsedUrl.href,
        { ...baseOptions, referrerPolicy: "no-referrer" },
        LIMITS.IMAGE_FETCH_TIMEOUT_MS
      );
    }
  } catch (err) {
    const isAbort = err && err.name === "AbortError";
    return fail(
      ERROR_CODES.IMAGE_FETCH_FAILED,
      isAbort
        ? `Timed out fetching image after ${LIMITS.IMAGE_FETCH_TIMEOUT_MS / 1000}s.`
        : `Network error fetching image: ${err?.message || String(err)}`,
      { retryable: true }
    );
  }

  if (!response.ok) {
    return fail(
      ERROR_CODES.IMAGE_FETCH_FAILED,
      `Image request failed with HTTP ${response.status}.`,
      { status: response.status, retryable: response.status >= 500 || response.status === 429 }
    );
  }

  const contentLengthHeader = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLengthHeader) && contentLengthHeader > LIMITS.MAX_IMAGE_BYTES) {
    return fail(
      ERROR_CODES.IMAGE_TOO_LARGE,
      `Image exceeds ${Math.round(LIMITS.MAX_IMAGE_BYTES / (1024 * 1024))} MB limit.`
    );
  }

  let buffer;
  try {
    buffer = await response.arrayBuffer();
  } catch (err) {
    return fail(
      ERROR_CODES.IMAGE_FETCH_FAILED,
      `Failed reading image bytes: ${err?.message || String(err)}`
    );
  }

  if (buffer.byteLength === 0) {
    return fail(ERROR_CODES.IMAGE_FETCH_FAILED, "Fetched image response was empty.");
  }

  if (buffer.byteLength > LIMITS.MAX_IMAGE_BYTES) {
    return fail(
      ERROR_CODES.IMAGE_TOO_LARGE,
      `Image exceeds ${Math.round(LIMITS.MAX_IMAGE_BYTES / (1024 * 1024))} MB limit (${buffer.byteLength} bytes).`
    );
  }

  const bytes = new Uint8Array(buffer);
  const headerMime = normalizeMimeType(response.headers.get("content-type"));
  const sniffedMime = detectImageMimeFromBytes(bytes);

  let resolvedMime = "";
  if (headerMime.startsWith("image/") && headerMime !== "image/svg+xml") {
    resolvedMime = sniffedMime || headerMime;
  } else if (sniffedMime) {
    resolvedMime = sniffedMime;
  } else {
    return fail(
      ERROR_CODES.IMAGE_FETCH_FAILED,
      `Response is not a supported raster image (content-type: "${headerMime || "unknown"}").`
    );
  }

  const { width, height } = await readImageDimensions(bytes, resolvedMime);
  const base64 = arrayBufferToBase64(buffer);
  const finalUrl = response.url || parsedUrl.href;

  console.info("[MVE:BG] FETCH_IMAGE_BASE64 ok:", {
    finalUrl,
    mimeType: resolvedMime,
    width,
    height,
    byteLength: buffer.byteLength,
    base64Length: base64.length
  });

  return ok({
    mimeType: resolvedMime,
    base64,
    byteLength: buffer.byteLength,
    finalUrl,
    width,
    height
  });
}

function buildDialogueScriptResponseSchema() {
  // Intentionally omit is_dialogue_page from the model schema so Flash-Lite never
  // commits to false before scanning all bubbles; background.js derives it from lines.length > 0.
  return {
    type: "OBJECT",
    required: ["reading_order", "lines"],
    propertyOrdering: ["reading_order", "lines"],
    properties: {
      reading_order: {
        type: "STRING",
        enum: ["rtl", "ltr"],
        description: "Panel reading order used to sort lines."
      },
      lines: {
        type: "ARRAY",
        description:
          "Ordered spoken English dialogue lines, thought bubbles, and story narration boxes. Return [] only if the page has zero readable spoken English text.",
        items: {
          type: "OBJECT",
          required: ["box_2d", "text", "tail_points_to", "is_narration", "speaker", "style"],
          propertyOrdering: ["box_2d", "text", "tail_points_to", "is_narration", "speaker", "style"],
          properties: {
            box_2d: {
              type: "ARRAY",
              description:
                "Bounding box of the speech bubble or narration box as [ymin, xmin, ymax, xmax] normalized to 0-1000 integers.",
              items: { type: "INTEGER" }
            },
            text: {
              type: "STRING",
              description:
                "Clean English spoken dialogue with line-break hyphenation merged. No speaker labels, panel numbers, or SFX."
            },
            tail_points_to: {
              type: "STRING",
              description:
                'Brief visual description of the exact character the bubble tail points to (e.g., "older woman in headdress on right", "young bald boy", "bearded man on left", or "none (caption box)"). Must be identified BEFORE choosing speaker.'
            },
            is_narration: {
              type: "BOOLEAN",
              description: "True if this is a caption/narration box with no speech tail; false for spoken/thought bubbles."
            },
            speaker: {
              type: "STRING",
              enum: ["male", "female", "boy", "girl", "narrator"],
              description:
                "Strictly one of male, female, boy, girl, narrator based on tail_points_to age & gender cues."
            },
            style: {
              type: "STRING",
              description:
                "Concise vocal delivery style hint inferred from expression, bubble shape, and punctuation (e.g. neutral, angry, shouting, calm, whisper, excited, sad, shocked, sarcastic)."
            }
          }
        }
      }
    }
  };
}

function buildVisionPrompt(readingOrder, chapterHint, mode = "manga") {
  const contextNote = chapterHint ? `Page context hint: "${chapterHint}".\n` : "";

  if (mode === "pdf") {
    return [
      "You are extracting readable English body text from a single scanned PDF book page for text-to-speech playback.",
      contextNote,
      "Rules:",
      "1. Reading order: Top-to-bottom, left-to-right (handle multi-column layouts column-by-column, left to right).",
      "2. Group text cleanly into natural spoken sentences or short paragraphs (one entry in lines per paragraph/block).",
      "3. SKIP page numbers, running headers, running footers, watermarks, URLs, decorative dividers, and copyright footers.",
      "4. Merge hyphenated line breaks cleanly into natural English prose.",
      '5. Set tail_points_to to "none (book text)", is_narration to true, speaker to "narrator", and style to "neutral".',
      "6. Bounding box (box_2d): For every line/paragraph, return [ymin, xmin, ymax, xmax] normalized to 0-1000 enclosing that entire paragraph/line block.",
      "7. Return an empty lines array ONLY if the page has no readable English body text (blank page, pure illustration, or cover art only).",
      '8. Set reading_order to "ltr" and return strict JSON matching the provided schema.'
    ].join("\n");
  }

  const isRtl = readingOrder === READING_ORDERS.RTL;
  const orderRule = isRtl
    ? 'Use RTL manga reverse-Z reading order: start at the TOP-RIGHT panel, move LEFT across each row, then drop down to the next row starting from the RIGHT. Inside each panel, order bubbles right-to-left, top-to-bottom.'
    : 'Use LTR comic Z reading order: start at the TOP-LEFT panel, move RIGHT across each row, then drop down to the next row starting from the LEFT. Inside each panel, order bubbles left-to-right, top-to-bottom.';

  return [
    "You are extracting an English voice-acting script from a single manga or comic page.",
    contextNote,
    "Rules:",
    `1. Reading order: ${readingOrder.toUpperCase()}. ${orderRule}`,
    "2. Include ALL spoken English dialogue, shouts/yells in bubbles, thought bubbles, dark/spiky/jagged speech bubbles, and story narration boxes.",
    "3. Do NOT skip a page just because it has large artwork, dramatic action, or sound effects — if ANY readable English speech bubble exists, transcribe every one of them.",
    "4. SKIP only pure floating sound effects (like BOOM, WHOOSH, SMASH, KRZZT with no bubble), silent action panels, scanlator credits, watermarks, URLs, chapter/editor corner blurbs, and page numbers.",
    '5. Tail-First Speaker Detection: For EVERY bubble, FIRST inspect where the speech bubble tail points and describe that character in tail_points_to (e.g. "older woman in headdress on right", "young bald boy", "bearded man on left", or "none (caption box)"). Set is_narration to true for caption/narration boxes with no tail. THEN assign speaker strictly from: "male" (adult man), "female" (adult woman), "boy" (child/young boy), "girl" (child/young girl), or "narrator" (caption/narration box with no tail). Keep speaker labels consistent for the same character across panels.',
    '6. Style: Provide a concise delivery style hint per line (e.g. "neutral", "excited", "angry", "shouting", "whisper", "calm", "sad", "shocked", "sarcastic").',
    "7. Text cleanup: Merge hyphenated line wraps into natural English sentences. Do NOT include speaker names, panel numbers, or outer quotes.",
    "8. Bounding box (box_2d): For every line, return [ymin, xmin, ymax, xmax] as integers normalized to 0-1000 (0 = top/left edge, 1000 = bottom/right edge). The box MUST enclose the ENTIRE outer border of the speech bubble or narration box — covering ALL wrapped text lines from top to bottom and leftmost to rightmost word (do not crop tightly or miss outer words).",
    "9. Return an empty lines array ONLY if the entire page genuinely contains zero readable spoken English dialogue (e.g. cover art, credits page, blank page, or pure art/SFX spread).",
    `10. Set reading_order to "${readingOrder}" and return strict JSON matching the provided schema.`
  ].join("\n");
}

function extractTextFromGeminiCandidate(apiResponse) {
  const parts = apiResponse?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts) || parts.length === 0) {
    const blockReason = apiResponse?.promptFeedback?.blockReason;
    const finishReason = apiResponse?.candidates?.[0]?.finishReason;
    throw new Error(
      `No content parts returned by Gemini (finishReason: ${finishReason || "none"}, blockReason: ${blockReason || "none"}).`
    );
  }

  const textParts = parts
    .filter((p) => typeof p?.text === "string" && p.text.trim().length > 0 && !p.thought)
    .map((p) => p.text.trim());

  if (textParts.length === 0) {
    throw new Error("Gemini returned no non-empty JSON text part.");
  }

  let raw = textParts.join("\n").trim();
  // Defensive strip if model wraps output in ```json ... ``` fences.
  raw = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  return raw;
}

function normalizeBox2d(rawBox) {
  if (!Array.isArray(rawBox) || rawBox.length !== 4) return null;
  const nums = rawBox.map((n) => Math.round(Number(n)));
  if (nums.some((n) => !Number.isFinite(n))) return null;
  const ymin = Math.min(1000, Math.max(0, nums[0]));
  const xmin = Math.min(1000, Math.max(0, nums[1]));
  const ymax = Math.min(1000, Math.max(0, nums[2]));
  const xmax = Math.min(1000, Math.max(0, nums[3]));
  if (ymax <= ymin || xmax <= xmin) return null;
  return [ymin, xmin, ymax, xmax];
}

function validateDialogueScript(rawObj, fallbackReadingOrder) {
  if (!rawObj || typeof rawObj !== "object" || Array.isArray(rawObj)) {
    throw new Error("Expected a JSON object for DialogueScript.");
  }

  const rawOrder =
    typeof rawObj.reading_order === "string" ? rawObj.reading_order.trim().toLowerCase() : "";
  const readingOrder =
    rawOrder === READING_ORDERS.RTL || rawOrder === READING_ORDERS.LTR
      ? rawOrder
      : fallbackReadingOrder;

  if (!Array.isArray(rawObj.lines)) {
    throw new Error("DialogueScript.lines must be an array.");
  }

  const normalizedLines = [];
  for (let i = 0; i < rawObj.lines.length; i += 1) {
    const item = rawObj.lines[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error(`lines[${i}] must be an object.`);
    }

    const speaker = normalizeSpeaker(item.speaker);

    const text = typeof item.text === "string" ? item.text.replace(/\s+/g, " ").trim() : "";
    if (!text) {
      continue;
    }

    const tail_points_to =
      typeof item.tail_points_to === "string" ? item.tail_points_to.trim().slice(0, 120) : "";
    const is_narration = Boolean(item.is_narration) || speaker === "narrator";

    const style =
      typeof item.style === "string" && item.style.trim()
        ? item.style.trim().slice(0, 48)
        : "neutral";

    const box_2d = normalizeBox2d(item.box_2d);
    normalizedLines.push({
      speaker,
      style,
      text,
      box_2d,
      tail_points_to,
      is_narration
    });
  }

  return {
    is_dialogue_page: normalizedLines.length > 0,
    reading_order: readingOrder,
    lines: normalizedLines
  };
}

async function handleExtractDialogueScript(payload, requestId, senderTabId) {
  const apiKey = await resolveApiKey("vision");

  if (!apiKey) {
    return fail(
      ERROR_CODES.MISSING_API_KEY,
      "No Gemini Vision or primary API key saved in chrome.storage.local."
    );
  }

  const imageBase64 =
    payload && typeof payload.imageBase64 === "string" ? payload.imageBase64.trim() : "";
  const mimeType =
    payload && typeof payload.mimeType === "string" ? payload.mimeType.trim().toLowerCase() : "";
  const pageIndex =
    payload && Number.isInteger(payload.pageIndex) ? payload.pageIndex : 0;
  const rawReadingOrder =
    payload && typeof payload.readingOrder === "string"
      ? payload.readingOrder.trim().toLowerCase()
      : DEFAULT_SETTINGS.readingOrder;
  const readingOrder =
    rawReadingOrder === READING_ORDERS.LTR ? READING_ORDERS.LTR : READING_ORDERS.RTL;
  const chapterHint =
    payload && typeof payload.chapterHint === "string"
      ? payload.chapterHint.trim().slice(0, 120)
      : "";
  const mode = payload && payload.mode === "pdf" ? "pdf" : "manga";

  if (!imageBase64 || !mimeType.startsWith("image/")) {
    return fail(
      ERROR_CODES.INVALID_IMAGE_URL,
      "Missing imageBase64 or valid image MIME type for Vision extraction."
    );
  }

  const endpoint = `${GEMINI_API_BASE}/models/${MODELS.VISION}:generateContent`;
  const requestBody = {
    contents: [
      {
        role: "user",
        parts: [
          {
            text: buildVisionPrompt(readingOrder, chapterHint, mode)
          },
          {
            inline_data: {
              mime_type: mimeType,
              data: imageBase64
            }
          }
        ]
      }
    ],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: "application/json",
      responseSchema: buildDialogueScriptResponseSchema()
    }
  };

  const apiResult = await fetchGeminiWithRetry({
    url: endpoint,
    apiKey,
    body: requestBody,
    requestId,
    tabId: senderTabId,
    stage: "vision",
    isPrefetch: Boolean(payload && payload.isPrefetch)
  });

  if (!apiResult.ok) {
    return apiResult;
  }

  let script;
  let rawJsonText = "";
  try {
    rawJsonText = extractTextFromGeminiCandidate(apiResult.data);
    const parsed = JSON.parse(rawJsonText);
    script = validateDialogueScript(parsed, readingOrder);
  } catch (err) {
    console.error("[MVE:BG] Vision schema validation failed:", err?.message || err);
    return fail(
      ERROR_CODES.SCHEMA_VALIDATION_FAILED,
      `Vision output failed DialogueScript validation: ${err?.message || String(err)}`
    );
  }

  const finishReason = apiResult.data?.candidates?.[0]?.finishReason || "unknown";
  if (script.lines.length === 0) {
    console.warn("[MVE:BG] Vision returned 0 lines — diagnostic:", {
      model: MODELS.VISION,
      pageIndex,
      mimeType,
      base64Length: imageBase64.length,
      finishReason,
      rawJsonSnippet: rawJsonText.slice(0, 400)
    });
  }

  console.info("[MVE:BG] EXTRACT_DIALOGUE_SCRIPT ok:", {
    model: MODELS.VISION,
    pageIndex,
    readingOrder: script.reading_order,
    is_dialogue_page: script.is_dialogue_page,
    lineCount: script.lines.length,
    finishReason
  });

  return ok({
    script,
    model: MODELS.VISION
  });
}

function buildBatchDialogueScriptResponseSchema() {
  return {
    type: "OBJECT",
    required: ["pages"],
    propertyOrdering: ["pages"],
    properties: {
      pages: {
        type: "ARRAY",
        description: "One entry for EVERY attached page image, preserving each image's exact page_index.",
        items: {
          type: "OBJECT",
          required: ["page_index", "reading_order", "lines"],
          propertyOrdering: ["page_index", "reading_order", "lines"],
          properties: {
            page_index: {
              type: "INTEGER",
              description: "Exact 0-based page_index label provided right before that image."
            },
            reading_order: {
              type: "STRING",
              enum: ["rtl", "ltr"]
            },
            lines: {
              type: "ARRAY",
              description:
                "Ordered spoken English dialogue lines, thought bubbles, narration boxes, or readable body prose for this page ONLY. Return [] if the page has zero readable spoken English text.",
              items: {
                type: "OBJECT",
                required: ["box_2d", "text", "tail_points_to", "is_narration", "speaker", "style"],
                propertyOrdering: ["box_2d", "text", "tail_points_to", "is_narration", "speaker", "style"],
                properties: {
                  box_2d: {
                    type: "ARRAY",
                    description: "Bounding box [ymin, xmin, ymax, xmax] normalized to 0-1000 integers within THAT single page image.",
                    items: { type: "INTEGER" }
                  },
                  text: {
                    type: "STRING",
                    description: "Clean English text with line-break hyphenation merged. No speaker labels, panel numbers, or SFX."
                  },
                  tail_points_to: {
                    type: "STRING",
                    description: 'Brief visual description of who the bubble tail points to (e.g., "older woman in headdress on right", "young bald boy", or "none (caption box)"). Must be filled BEFORE choosing speaker.'
                  },
                  is_narration: {
                    type: "BOOLEAN",
                    description: "True for caption/narration boxes with no tail; false for spoken/thought bubbles."
                  },
                  speaker: {
                    type: "STRING",
                    enum: ["male", "female", "boy", "girl", "narrator"],
                    description: "Strictly one of male, female, boy, girl, narrator based on tail_points_to age & gender cues."
                  },
                  style: {
                    type: "STRING",
                    description: "Concise delivery style hint (e.g. neutral, angry, shouting, calm, whisper, excited, sad, shocked, sarcastic)."
                  }
                }
              }
            }
          }
        }
      }
    }
  };
}

function buildBatchVisionPrompt(pageIndexes, readingOrder, chapterHint) {
  const isRtl = readingOrder === READING_ORDERS.RTL;
  const orderRule = isRtl
    ? 'Use RTL manga reverse-Z reading order: TOP-RIGHT panel first, move LEFT across each row, then down to the next row from the RIGHT.'
    : 'Use LTR comic/book Z reading order: TOP-LEFT panel first, move RIGHT across each row, then down to the next row from the LEFT.';
  const contextNote = chapterHint ? `Book/comic hint: "${chapterHint}".\n` : "";

  return [
    `You are extracting readable English voice-acting scripts from ${pageIndexes.length} consecutive local PDF comic/manga/book pages in ONE pass.`,
    contextNote,
    `Each image below is preceded by its exact label: "PAGE_INDEX: N". Return a JSON object with a "pages" array containing ONE entry per attached image (${pageIndexes.join(", ")}), keeping each page's lines strictly inside its own entry.`,
    "Rules for EVERY page:",
    `1. Reading order: ${readingOrder.toUpperCase()}. ${orderRule}`,
    "2. Include ALL spoken English dialogue, shouts/yells in bubbles, thought bubbles, dark/spiky/jagged bubbles, story narration boxes, or readable book prose paragraphs.",
    "3. SKIP floating sound effects (BOOM, WHOOSH, SMASH, KRZZT with no bubble), silent action panels, scanlator credits, watermarks, URLs, running headers/footers, and page numbers.",
    '4. Tail-First Speaker Detection: For EVERY bubble, FIRST inspect where the bubble tail points and fill tail_points_to (e.g. "older woman in headdress on right", "young bald boy", or "none (caption box)"). Set is_narration to true for caption/narration boxes with no tail. THEN set speaker strictly from: "male" (adult man), "female" (adult woman), "boy" (child/young boy), "girl" (child/young girl), or "narrator" (caption/narration box or plain prose with no character). Keep characters consistent across panels.',
    '5. Style: Concise delivery style hint per line (e.g. "neutral", "excited", "angry", "shouting", "whisper", "calm", "sad", "shocked", "sarcastic").',
    "6. Text cleanup: Merge hyphenated line wraps into natural English sentences. Do NOT include speaker names, panel numbers, or outer quotes.",
    "7. Bounding box (box_2d): Return [ymin, xmin, ymax, xmax] integers normalized 0-1000 relative to THAT individual page image, enclosing the ENTIRE speech bubble, narration box, or paragraph block.",
    "8. Return an empty lines array for a page ONLY if that page genuinely has zero readable English text (cover art, credits, blank, or pure art/SFX).",
    `9. Set reading_order to "${readingOrder}" on each page entry and return strict JSON matching the schema.`
  ].join("\n");
}

async function handleExtractDialogueScriptsBatch(payload, requestId, senderTabId) {
  const apiKey = await resolveApiKey("vision");
  if (!apiKey) {
    return fail(
      ERROR_CODES.MISSING_API_KEY,
      "No Gemini Vision or primary API key saved in chrome.storage.local."
    );
  }

  const rawPages = Array.isArray(payload?.pages) ? payload.pages : [];
  if (rawPages.length === 0) {
    return fail(ERROR_CODES.INVALID_IMAGE_URL, "No pages supplied for batch Vision extraction.");
  }

  const maxBatch = LIMITS.PDF_VISION_BATCH_SIZE || 3;
  const pages = rawPages.slice(0, maxBatch).filter((p) => {
    const b64 = typeof p?.imageBase64 === "string" ? p.imageBase64.trim() : "";
    const mime = typeof p?.mimeType === "string" ? p.mimeType.trim().toLowerCase() : "";
    return Number.isInteger(p?.pageIndex) && b64.length > 0 && mime.startsWith("image/");
  });

  if (pages.length === 0) {
    return fail(ERROR_CODES.INVALID_IMAGE_URL, "Batch Vision pages were missing valid image data.");
  }

  const rawReadingOrder =
    payload && typeof payload.readingOrder === "string"
      ? payload.readingOrder.trim().toLowerCase()
      : DEFAULT_SETTINGS.readingOrder;
  const readingOrder =
    rawReadingOrder === READING_ORDERS.RTL ? READING_ORDERS.RTL : READING_ORDERS.LTR;
  const chapterHint =
    payload && typeof payload.chapterHint === "string"
      ? payload.chapterHint.trim().slice(0, 120)
      : "";

  const pageIndexes = pages.map((p) => p.pageIndex);
  const parts = [{ text: buildBatchVisionPrompt(pageIndexes, readingOrder, chapterHint) }];
  for (const p of pages) {
    parts.push({ text: `PAGE_INDEX: ${p.pageIndex}` });
    parts.push({
      inline_data: {
        mime_type: p.mimeType.trim().toLowerCase(),
        data: p.imageBase64.trim()
      }
    });
  }

  const endpoint = `${GEMINI_API_BASE}/models/${MODELS.VISION}:generateContent`;
  const requestBody = {
    contents: [{ role: "user", parts }],
    generationConfig: {
      temperature: 0.1,
      responseMimeType: "application/json",
      responseSchema: buildBatchDialogueScriptResponseSchema()
    }
  };

  const apiResult = await fetchGeminiWithRetry({
    url: endpoint,
    apiKey,
    body: requestBody,
    requestId,
    tabId: senderTabId,
    stage: "vision",
    isPrefetch: Boolean(payload && payload.isPrefetch)
  });

  if (!apiResult.ok) {
    return apiResult;
  }

  const scriptsByPageIndex = {};
  let rawJsonText = "";
  try {
    rawJsonText = extractTextFromGeminiCandidate(apiResult.data);
    const parsed = JSON.parse(rawJsonText);
    if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.pages)) {
      throw new Error("Expected batch response with a pages array.");
    }

    const expectedSet = new Set(pageIndexes);
    for (let i = 0; i < parsed.pages.length; i += 1) {
      const entry = parsed.pages[i];
      if (!entry || typeof entry !== "object") continue;
      let idx = Number.isInteger(entry.page_index) ? entry.page_index : null;
      if (idx === null || !expectedSet.has(idx)) {
        // Positional fallback if model omitted or offset page_index.
        if (i < pageIndexes.length) idx = pageIndexes[i];
        else continue;
      }
      scriptsByPageIndex[idx] = validateDialogueScript(entry, readingOrder);
    }
  } catch (err) {
    console.error("[MVE:BG] Batch Vision schema validation failed:", err?.message || err);
    return fail(
      ERROR_CODES.SCHEMA_VALIDATION_FAILED,
      `Batch Vision output failed validation: ${err?.message || String(err)}`
    );
  }

  const finishReason = apiResult.data?.candidates?.[0]?.finishReason || "unknown";
  console.info("[MVE:BG] EXTRACT_DIALOGUE_SCRIPTS_BATCH ok:", {
    model: MODELS.VISION,
    pageIndexes,
    readingOrder,
    returnedCount: Object.keys(scriptsByPageIndex).length,
    lineCounts: Object.fromEntries(
      Object.entries(scriptsByPageIndex).map(([k, v]) => [k, v.lines.length])
    ),
    finishReason
  });

  return ok({
    scriptsByPageIndex,
    model: MODELS.VISION,
    pageCount: pages.length
  });
}

const PUBLIC_STORAGE_KEYS = [
  STORAGE_KEYS.API_KEY,
  STORAGE_KEYS.VISION_API_KEY,
  STORAGE_KEYS.TTS_API_KEY,
  STORAGE_KEYS.MALE_VOICE,
  STORAGE_KEYS.FEMALE_VOICE,
  STORAGE_KEYS.TTS_MODEL,
  STORAGE_KEYS.PLAYBACK_RATE,
  STORAGE_KEYS.READING_ORDER,
  STORAGE_KEYS.AUTO_ADVANCE,
  STORAGE_KEYS.AUTO_PREFETCH,
  STORAGE_KEYS.FOLLOW_SCROLL,
  STORAGE_KEYS.SHOW_SUBTITLES,
  STORAGE_KEYS.MINIMAL_BUBBLE_MODE,
  STORAGE_KEYS.AUTO_NEXT_CHAPTER,
  STORAGE_KEYS.ZOOM_TO_BUBBLE
];

const readerSessions = new Map();

function clampPlaybackRate(rate) {
  const n = Number(rate);
  if (!Number.isFinite(n)) return DEFAULT_SETTINGS.playbackRate;
  return Math.min(2.0, Math.max(0.5, Math.round(n * 100) / 100));
}

function trimmedKeyLen(val) {
  return typeof val === "string" ? val.trim().length : 0;
}

function buildPublicSettings(stored) {
  const primaryLen = trimmedKeyLen(stored[STORAGE_KEYS.API_KEY]);
  const visionLen = trimmedKeyLen(stored[STORAGE_KEYS.VISION_API_KEY]);
  const ttsLen = trimmedKeyLen(stored[STORAGE_KEYS.TTS_API_KEY]);
  const hasApiKey = primaryLen > 0 || visionLen > 0 || ttsLen > 0;
  const readingOrder =
    stored[STORAGE_KEYS.READING_ORDER] === "ltr" || stored[STORAGE_KEYS.READING_ORDER] === "rtl"
      ? stored[STORAGE_KEYS.READING_ORDER]
      : DEFAULT_SETTINGS.readingOrder;

  return {
    hasApiKey,
    hasVisionKey: visionLen > 0 || primaryLen > 0,
    hasTtsKey: ttsLen > 0 || primaryLen > 0,
    maleVoiceName:
      typeof stored[STORAGE_KEYS.MALE_VOICE] === "string" && stored[STORAGE_KEYS.MALE_VOICE].trim()
        ? stored[STORAGE_KEYS.MALE_VOICE].trim()
        : DEFAULT_SETTINGS.maleVoiceName,
    femaleVoiceName:
      typeof stored[STORAGE_KEYS.FEMALE_VOICE] === "string" && stored[STORAGE_KEYS.FEMALE_VOICE].trim()
        ? stored[STORAGE_KEYS.FEMALE_VOICE].trim()
        : DEFAULT_SETTINGS.femaleVoiceName,
    ttsModel: normalizeTtsModel(stored[STORAGE_KEYS.TTS_MODEL]),
    playbackRate:
      typeof stored[STORAGE_KEYS.PLAYBACK_RATE] === "number"
        ? clampPlaybackRate(stored[STORAGE_KEYS.PLAYBACK_RATE])
        : DEFAULT_SETTINGS.playbackRate,
    readingOrder,
    autoAdvance:
      typeof stored[STORAGE_KEYS.AUTO_ADVANCE] === "boolean"
        ? stored[STORAGE_KEYS.AUTO_ADVANCE]
        : DEFAULT_SETTINGS.autoAdvance,
    autoPrefetch:
      typeof stored[STORAGE_KEYS.AUTO_PREFETCH] === "boolean"
        ? stored[STORAGE_KEYS.AUTO_PREFETCH]
        : DEFAULT_SETTINGS.autoPrefetch,
    followScroll:
      typeof stored[STORAGE_KEYS.FOLLOW_SCROLL] === "boolean"
        ? stored[STORAGE_KEYS.FOLLOW_SCROLL]
        : DEFAULT_SETTINGS.followScroll,
    showSubtitles:
      typeof stored[STORAGE_KEYS.SHOW_SUBTITLES] === "boolean"
        ? stored[STORAGE_KEYS.SHOW_SUBTITLES]
        : DEFAULT_SETTINGS.showSubtitles,
    minimalBubbleMode:
      typeof stored[STORAGE_KEYS.MINIMAL_BUBBLE_MODE] === "boolean"
        ? stored[STORAGE_KEYS.MINIMAL_BUBBLE_MODE]
        : DEFAULT_SETTINGS.minimalBubbleMode,
    autoNextChapter:
      typeof stored[STORAGE_KEYS.AUTO_NEXT_CHAPTER] === "boolean"
        ? stored[STORAGE_KEYS.AUTO_NEXT_CHAPTER]
        : DEFAULT_SETTINGS.autoNextChapter,
    zoomToBubble:
      typeof stored[STORAGE_KEYS.ZOOM_TO_BUBBLE] === "boolean"
        ? stored[STORAGE_KEYS.ZOOM_TO_BUBBLE]
        : DEFAULT_SETTINGS.zoomToBubble
  };
}

async function broadcastSettingsChanged(publicSettings) {
  try {
    const tabs = await chrome.tabs.query({ url: ["*://*.comix.li/*"] });
    for (const tab of tabs) {
      if (typeof tab.id !== "number") continue;
      chrome.tabs.sendMessage(tab.id, {
        type: MSG.SETTINGS_CHANGED,
        payload: publicSettings
      }).catch(() => {});
    }
    // Also notify any open extension reader.html tabs.
    chrome.runtime.sendMessage({
      type: MSG.SETTINGS_CHANGED,
      payload: publicSettings
    }).catch(() => {});
  } catch (err) {
    console.warn("[MVE:BG] Could not broadcast settings:", err?.message || err);
  }
}

async function handleGetPublicSettings() {
  const stored = await chrome.storage.local.get(PUBLIC_STORAGE_KEYS);
  return ok(buildPublicSettings(stored));
}

async function handleGetSettingsForPopup() {
  const stored = await chrome.storage.local.get(PUBLIC_STORAGE_KEYS);
  // Never return raw API key strings to popup UI — only presence & length.
  return ok({
    ...buildPublicSettings(stored),
    apiKeyLength: trimmedKeyLen(stored[STORAGE_KEYS.API_KEY]),
    visionApiKeyLength: trimmedKeyLen(stored[STORAGE_KEYS.VISION_API_KEY]),
    ttsApiKeyLength: trimmedKeyLen(stored[STORAGE_KEYS.TTS_API_KEY])
  });
}

async function handleSaveSettings(payload) {
  const patch = {};
  if (payload && typeof payload === "object") {
    if (typeof payload.geminiApiKey === "string" && payload.geminiApiKey.trim().length > 0) {
      patch[STORAGE_KEYS.API_KEY] = payload.geminiApiKey.trim();
    }
    if (typeof payload.visionApiKey === "string" && payload.visionApiKey.trim().length > 0) {
      patch[STORAGE_KEYS.VISION_API_KEY] = payload.visionApiKey.trim();
    }
    if (typeof payload.ttsApiKey === "string" && payload.ttsApiKey.trim().length > 0) {
      patch[STORAGE_KEYS.TTS_API_KEY] = payload.ttsApiKey.trim();
    }
    if (typeof payload.maleVoiceName === "string" && payload.maleVoiceName.trim()) {
      patch[STORAGE_KEYS.MALE_VOICE] = payload.maleVoiceName.trim().slice(0, 64);
    }
    if (typeof payload.femaleVoiceName === "string" && payload.femaleVoiceName.trim()) {
      patch[STORAGE_KEYS.FEMALE_VOICE] = payload.femaleVoiceName.trim().slice(0, 64);
    }
    if (typeof payload.ttsModel === "string" && TTS_MODELS.includes(payload.ttsModel.trim())) {
      patch[STORAGE_KEYS.TTS_MODEL] = payload.ttsModel.trim();
    }
    if (payload.playbackRate !== undefined) {
      patch[STORAGE_KEYS.PLAYBACK_RATE] = clampPlaybackRate(payload.playbackRate);
    }
    if (payload.readingOrder === "rtl" || payload.readingOrder === "ltr") {
      patch[STORAGE_KEYS.READING_ORDER] = payload.readingOrder;
    }
    if (typeof payload.autoAdvance === "boolean") {
      patch[STORAGE_KEYS.AUTO_ADVANCE] = payload.autoAdvance;
    }
    if (typeof payload.autoPrefetch === "boolean") {
      patch[STORAGE_KEYS.AUTO_PREFETCH] = payload.autoPrefetch;
    }
    if (typeof payload.followScroll === "boolean") {
      patch[STORAGE_KEYS.FOLLOW_SCROLL] = payload.followScroll;
    }
    if (typeof payload.showSubtitles === "boolean") {
      patch[STORAGE_KEYS.SHOW_SUBTITLES] = payload.showSubtitles;
    }
    if (typeof payload.minimalBubbleMode === "boolean") {
      patch[STORAGE_KEYS.MINIMAL_BUBBLE_MODE] = payload.minimalBubbleMode;
    }
    if (typeof payload.autoNextChapter === "boolean") {
      patch[STORAGE_KEYS.AUTO_NEXT_CHAPTER] = payload.autoNextChapter;
    }
    if (typeof payload.zoomToBubble === "boolean") {
      patch[STORAGE_KEYS.ZOOM_TO_BUBBLE] = payload.zoomToBubble;
    }
  }

  if (Object.keys(patch).length > 0) {
    await chrome.storage.local.set(patch);
  }

  const stored = await chrome.storage.local.get(PUBLIC_STORAGE_KEYS);
  const publicSettings = buildPublicSettings(stored);
  await broadcastSettingsChanged(publicSettings);
  return ok({ saved: true, settings: publicSettings });
}

async function handleClearApiKey(payload) {
  const target = payload && typeof payload.target === "string" ? payload.target : "primary";
  const keyToRemove =
    target === "vision"
      ? STORAGE_KEYS.VISION_API_KEY
      : target === "tts"
        ? STORAGE_KEYS.TTS_API_KEY
        : STORAGE_KEYS.API_KEY;
  await chrome.storage.local.remove([keyToRemove]);
  const stored = await chrome.storage.local.get(PUBLIC_STORAGE_KEYS);
  const publicSettings = buildPublicSettings(stored);
  await broadcastSettingsChanged(publicSettings);
  return ok({ cleared: true, target });
}

async function handleTestApiKey(payload) {
  const target = payload && typeof payload.target === "string" ? payload.target : "primary";
  let apiKey =
    payload && typeof payload.apiKey === "string" ? payload.apiKey.trim() : "";

  if (!apiKey) {
    apiKey = await resolveApiKey(target === "vision" ? "vision" : target === "tts" ? "tts" : "primary");
  }

  if (!apiKey) {
    return fail(
      ERROR_CODES.MISSING_API_KEY,
      `No API key saved for "${target}" in chrome.storage.local.`
    );
  }

  const endpoint = `${GEMINI_API_BASE}/models/${MODELS.VISION}:generateContent`;
  const result = await fetchGeminiWithRetry({
    url: endpoint,
    apiKey,
    body: {
      contents: [{ parts: [{ text: "Reply with OK." }] }],
      generationConfig: { maxOutputTokens: 8, temperature: 0 }
    },
    requestId: `test-key-${target}-${Date.now()}`,
    tabId: -1,
    stage: "vision"
  });

  if (!result.ok) {
    return result;
  }

  return ok({ valid: true, target, model: MODELS.VISION });
}

async function handleOpenReaderSession(payload) {
  const sessionId = `r-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const rawPages = Array.isArray(payload?.pages) ? payload.pages : [];
  const pages = rawPages
    .filter((p) => p && typeof p.url === "string" && /^https?:\/\//i.test(p.url))
    .map((p, idx) => ({ pageIndex: idx, url: p.url }));

  const session = {
    sessionId,
    chapterUrl: typeof payload?.chapterUrl === "string" ? payload.chapterUrl : "",
    chapterTitle: typeof payload?.chapterTitle === "string" ? payload.chapterTitle : "",
    readingOrder: payload?.readingOrder === "ltr" ? "ltr" : "rtl",
    startPageIndex: Number.isInteger(payload?.startPageIndex)
      ? Math.min(Math.max(0, payload.startPageIndex), Math.max(0, pages.length - 1))
      : 0,
    pages,
    nextChapterUrl: typeof payload?.nextChapterUrl === "string" ? payload.nextChapterUrl : "",
    createdAt: Date.now()
  };

  readerSessions.set(sessionId, session);
  // Persist briefly in session storage so MV3 service worker restarts don't lose handoff data.
  if (chrome.storage && chrome.storage.session) {
    await chrome.storage.session.set({ [`mve_reader_${sessionId}`]: session }).catch(() => {});
  }

  const readerUrl = chrome.runtime.getURL(`reader.html?session=${encodeURIComponent(sessionId)}`);
  await chrome.tabs.create({ url: readerUrl });
  return ok({ sessionId, pageCount: pages.length });
}

async function handleGetReaderSession(payload) {
  const sessionId = payload && typeof payload.sessionId === "string" ? payload.sessionId : "";
  if (!sessionId) {
    return fail(ERROR_CODES.INVALID_IMAGE_URL, "Missing reader sessionId.");
  }

  let session = readerSessions.get(sessionId) || null;
  if (!session && chrome.storage && chrome.storage.session) {
    const key = `mve_reader_${sessionId}`;
    const stored = await chrome.storage.session.get([key]).catch(() => ({}));
    session = stored[key] || null;
  }

  if (!session) {
    return fail(ERROR_CODES.INVALID_IMAGE_URL, "Reader session not found or expired.");
  }
  return ok(session);
}

function extractImageUrlsFromHtml(html, baseUrl) {
  const found = [];
  const seen = new Set();
  const skipPattern = /(?:favicon|avatar|profile|emoji|logo|sprite|spinner|loader|loading|placeholder|blank|spacer|pixel|1x1|doubleclick|googlesyndication|adservice|banner|icon|\.svg(?:$|\?)|\.ico(?:$|\?))/i;

  const pushUrl = (raw) => {
    if (!raw || typeof raw !== "string") return;
    const unescaped = raw
      .replace(/\\u002F/gi, "/")
      .replace(/\\\//g, "/")
      .replace(/&amp;/g, "&")
      .trim();
    if (!unescaped || unescaped.startsWith("data:") || unescaped.startsWith("blob:")) return;
    let abs;
    try {
      abs = new URL(unescaped, baseUrl).href;
    } catch {
      return;
    }
    if (!/^https?:\/\//i.test(abs)) return;
    if (skipPattern.test(abs)) return;
    if (!/\.(?:webp|jpe?g|png|avif)(?:$|\?)/i.test(abs)) return;
    if (seen.has(abs)) return;
    seen.add(abs);
    found.push(abs);
  };

  // 1. Prefer Next.js __NEXT_DATA__ JSON payload if present.
  const nextDataMatch = html.match(/<script[^>]*id=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i);
  if (nextDataMatch) {
    const urlMatches = nextDataMatch[1].match(/https?:\\?\/\\?\/[^"'\s<>]+\.(?:webp|jpe?g|png|avif)(?:\?[^"'\s<>]*)?/gi);
    if (urlMatches) {
      for (const u of urlMatches) pushUrl(u);
    }
  }

  // 2. Scan <img> src / data-src attributes if none found in __NEXT_DATA__.
  if (found.length === 0) {
    const imgAttrRegex = /(?:data-original|data-lazy-src|data-src|src)=["']([^"']+)["']/gi;
    let m;
    while ((m = imgAttrRegex.exec(html)) !== null) {
      pushUrl(m[1]);
    }
  }

  // 3. Scan inline script hydration payloads for chapter image URLs.
  if (found.length === 0) {
    const anyMatches = html.match(/https?:\\?\/\\?\/[^"'\s<>]+\.(?:webp|jpe?g|png|avif)(?:\?[^"'\s<>]*)?/gi);
    if (anyMatches) {
      for (const u of anyMatches) pushUrl(u);
    }
  }

  return found;
}

async function handleLoadChapterFromUrl(payload) {
  const rawUrl = payload && typeof payload.chapterUrl === "string" ? payload.chapterUrl.trim() : "";
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return fail(ERROR_CODES.INVALID_IMAGE_URL, "Please paste a valid https://comix.li/... chapter URL.");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return fail(ERROR_CODES.INVALID_IMAGE_URL, "Only http/https chapter URLs are supported.");
  }

  let html = "";
  let finalUrl = parsed.href;
  try {
    const res = await fetch(parsed.href, { method: "GET", credentials: "omit" });
    if (!res.ok) {
      return fail(ERROR_CODES.IMAGE_FETCH_FAILED, `Chapter page returned HTTP ${res.status}.`);
    }
    finalUrl = res.url || parsed.href;
    html = await res.text();
  } catch (err) {
    return fail(ERROR_CODES.IMAGE_FETCH_FAILED, `Failed fetching chapter URL: ${err?.message || String(err)}`);
  }

  const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
  const chapterTitle = titleMatch ? titleMatch[1].replace(/\s+/g, " ").trim() : parsed.pathname;
  const urls = extractImageUrlsFromHtml(html, finalUrl);

  if (urls.length === 0) {
    return fail(
      ERROR_CODES.IMAGE_FETCH_FAILED,
      "No manga page images found in server HTML (this chapter may be client-rendered). Open the chapter tab on comix.li and click 'Open in Reader' from the popup."
    );
  }

  // Best-effort next-chapter link extraction from HTML.
  let nextChapterUrl = "";
  const curMatch = finalUrl.match(/chapter-(\d+)/i);
  if (curMatch) {
    const nextNum = Number(curMatch[1]) + 1;
    const linkRegex = /href=["']([^"']*chapter-(\d+)[^"']*)["']/gi;
    let m;
    while ((m = linkRegex.exec(html)) !== null) {
      if (Number(m[2]) === nextNum) {
        try {
          nextChapterUrl = new URL(m[1], finalUrl).href;
        } catch {}
        break;
      }
    }
  }

  return ok({
    chapterUrl: finalUrl,
    chapterTitle,
    pages: urls.map((url, idx) => ({ pageIndex: idx, url })),
    nextChapterUrl
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") {
    return false;
  }

  const senderTabId = sender && sender.tab && typeof sender.tab.id === "number"
    ? sender.tab.id
    : -1;

  (async () => {
    try {
      switch (message.type) {
        case MSG.PING_BACKGROUND:
          return sendResponse(
            ok({
              ready: true,
              version: chrome.runtime.getManifest().version
            })
          );

        case MSG.FETCH_IMAGE_BASE64:
          return sendResponse(await handleFetchImageBase64(message.payload));

        case MSG.EXTRACT_DIALOGUE_SCRIPT:
          return sendResponse(
            await handleExtractDialogueScript(message.payload, message.requestId, senderTabId)
          );

        case MSG.EXTRACT_DIALOGUE_SCRIPTS_BATCH:
          return sendResponse(
            await handleExtractDialogueScriptsBatch(message.payload, message.requestId, senderTabId)
          );

        case MSG.SYNTHESIZE_PAGE_TTS:
          return sendResponse(
            await handleSynthesizePageTts(message.payload, message.requestId, senderTabId)
          );

        case MSG.CANCEL_REQUEST: {
          const targetId = message.payload && typeof message.payload.requestId === "string"
            ? message.payload.requestId
            : "";
          return sendResponse(ok({ cancelled: cancelRequest(targetId) }));
        }

        case MSG.GET_PUBLIC_SETTINGS:
          return sendResponse(await handleGetPublicSettings());

        case MSG.GET_SETTINGS_FOR_POPUP:
          return sendResponse(await handleGetSettingsForPopup());

        case MSG.SAVE_SETTINGS:
          return sendResponse(await handleSaveSettings(message.payload));

        case MSG.CLEAR_API_KEY:
          return sendResponse(await handleClearApiKey(message.payload));

        case MSG.TEST_API_KEY:
          return sendResponse(await handleTestApiKey(message.payload));

        case MSG.OPEN_READER_SESSION:
          return sendResponse(await handleOpenReaderSession(message.payload));

        case MSG.GET_READER_SESSION:
          return sendResponse(await handleGetReaderSession(message.payload));

        case MSG.LOAD_CHAPTER_FROM_URL:
          return sendResponse(await handleLoadChapterFromUrl(message.payload));

        default:
          return sendResponse(
            fail(
              ERROR_CODES.UNKNOWN_MESSAGE_TYPE,
              `Unsupported message type: ${message.type}`
            )
          );
      }
    } catch (err) {
      console.error("[MVE:BG] Unexpected handler error:", err);
      return sendResponse(
        fail(
          ERROR_CODES.UPSTREAM_ERROR,
          err?.message || "Unexpected background service worker error."
        )
      );
    }
  })();

  return true;
});

/* Temporary Phase 2 helper for saving/clearing the API key in chrome.storage.local before Phase 4 popup UI. */
globalThis.setGeminiApiKey = async function setGeminiApiKey(key) {
  const trimmed = typeof key === "string" ? key.trim() : "";
  if (!trimmed) {
    throw new Error("API key must be a non-empty string.");
  }
  await chrome.storage.local.set({ [STORAGE_KEYS.API_KEY]: trimmed });
  console.info(`[MVE:BG] Gemini API key saved to chrome.storage.local (length ${trimmed.length}).`);
  return true;
};

globalThis.clearGeminiApiKey = async function clearGeminiApiKey() {
  await chrome.storage.local.remove([STORAGE_KEYS.API_KEY]);
  console.info("[MVE:BG] Gemini API key cleared from chrome.storage.local.");
  return true;
};

/* Helper for the service worker console to verify which Vision & TTS models are enabled on the saved key. */
globalThis.listGeminiModels = async function listGeminiModels(filterText = "") {
  const stored = await chrome.storage.local.get([STORAGE_KEYS.API_KEY]);
  const apiKey =
    typeof stored[STORAGE_KEYS.API_KEY] === "string"
      ? stored[STORAGE_KEYS.API_KEY].trim()
      : "";

  if (!apiKey) {
    throw new Error('No Gemini API key saved in chrome.storage.local. Run setGeminiApiKey("...") first.');
  }

  const allModels = [];
  let pageToken = "";

  do {
    const url = new URL(`${GEMINI_API_BASE}/models`);
    url.searchParams.set("pageSize", "100");
    if (pageToken) {
      url.searchParams.set("pageToken", pageToken);
    }

    const res = await fetch(url.href, {
      method: "GET",
      headers: {
        "x-goog-api-key": apiKey
      }
    });

    if (!res.ok) {
      const detail = extractGeminiErrorDetail(await res.text().catch(() => ""));
      throw new Error(`GET /v1beta/models failed (HTTP ${res.status}): ${detail}`);
    }

    const data = await res.json();
    if (Array.isArray(data.models)) {
      allModels.push(...data.models);
    }
    pageToken = typeof data.nextPageToken === "string" ? data.nextPageToken : "";
  } while (pageToken);

  const needle = typeof filterText === "string" ? filterText.trim().toLowerCase() : "";
  const formatted = allModels
    .map((m) => ({
      id: typeof m.name === "string" ? m.name.replace(/^models\//, "") : "",
      displayName: m.displayName || "",
      methods: Array.isArray(m.supportedGenerationMethods)
        ? m.supportedGenerationMethods.join(", ")
        : ""
    }))
    .filter((m) => {
      if (!needle) return true;
      return (
        m.id.toLowerCase().includes(needle) ||
        m.displayName.toLowerCase().includes(needle) ||
        m.methods.toLowerCase().includes(needle)
      );
    })
    .sort((a, b) => a.id.localeCompare(b.id));

  console.info(
    `[MVE:BG] Found ${formatted.length} model(s)${needle ? ` matching "${needle}"` : ""} (out of ${allModels.length} total):`
  );
  console.table(formatted);
  return formatted;
};

// Remove legacy OpenRouter/OpenAI storage keys left behind by earlier versions.
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local
    .remove(["openRouterApiKey", "openRouterTtsModel", "openRouterVoice", "pdfTtsProvider"])
    .catch(() => {});
});

console.info("[MVE:BG] Service worker ready (v1.4.0: Gemini TTS fallback -> Edge TTS).", {
  version: chrome.runtime.getManifest().version,
  visionModel: MODELS.VISION,
  ttsModels: TTS_MODELS,
  defaults: DEFAULT_SETTINGS
});
