/* Shared constants loaded across background.js, content.js, and popup.html. */
(function initMveConstants(global) {
  "use strict";

  const MVE_CONSTANTS = {
    EXTENSION_PHASE: 6,

    GEMINI_API_BASE: "https://generativelanguage.googleapis.com/v1beta",

    MODELS: {
      VISION: "gemini-3.5-flash-lite",
      TTS: "gemini-3.8-flash-lite-tts"
    },

    TTS_MODELS: [
      "gemini-3.8-flash-lite-tts",
      "gemini-3.1-flash-tts-preview",
      "gemini-3.8-flash-tts",
      "gemini-2.5-flash-preview-tts",
      "browser-tts"
    ],

    BROWSER_TTS_MODEL: "browser-tts",

    SPEAKERS: ["male", "female", "boy", "girl", "narrator"],

    PLAYBACK_RATES: [0.5, 0.75, 0.9, 1.0, 1.25, 1.5, 1.75, 2.0],

    PREBUILT_VOICES: {
      MALE: [
        "Charon",
        "Puck",
        "Fenrir",
        "Orus",
        "Zephyr",
        "Enceladus",
        "Iapetus",
        "Umbriel",
        "Algenib",
        "Achird"
      ],
      FEMALE: [
        "Aoede",
        "Kore",
        "Leda",
        "Callirrhoe",
        "Autonoe",
        "Despina",
        "Erinome",
        "Laomedeia",
        "Pulcherrima",
        "Vindemiatrix"
      ]
    },

    LIMITS: {
      MAX_PREFETCH_PAGES: 1,
      MAX_SESSION_CACHE_ENTRIES: 8,
      MAX_IMAGE_BYTES: 12 * 1024 * 1024,
      MIN_PAGE_IMAGE_WIDTH: 400,
      MAX_BANNER_ASPECT_RATIO: 3.5,
      MAX_CONSECUTIVE_EMPTY_SKIPS: 5,
      FOLLOW_SCROLL_DEBOUNCE_MS: 600,
      EMPTY_SKIP_FLASH_MS: 550,
      MAX_ZOOM_SCALE: 2.0,
      PDF_MAX_ZOOM_SCALE: 1.5,
      PDF_MIN_TEXT_CHARS: 20,
      PDF_VISION_BATCH_SIZE: 3,
      MAX_PERSISTENT_SCRIPT_CACHE_PAGES: 500,
      IMAGE_FETCH_TIMEOUT_MS: 20000
    },

    RETRY: {
      MAX_ATTEMPTS: 4,
      BASE_DELAY_MS: 1500,
      JITTER_MAX_MS: 1000,
      MAX_DELAY_MS: 30000,
      MIN_DELAY_MS: 250,
      REQUEST_TIMEOUT_MS: 45000
    },

    STORAGE_KEYS: {
      API_KEY: "geminiApiKey",
      VISION_API_KEY: "visionApiKey",
      TTS_API_KEY: "ttsApiKey",
      MALE_VOICE: "maleVoiceName",
      FEMALE_VOICE: "femaleVoiceName",
      TTS_MODEL: "ttsModel",
      PLAYBACK_RATE: "playbackRate",
      READING_ORDER: "readingOrder",
      AUTO_ADVANCE: "autoAdvance",
      AUTO_PREFETCH: "autoPrefetch",
      FOLLOW_SCROLL: "followScroll",
      SHOW_SUBTITLES: "showSubtitles",
      MINIMAL_BUBBLE_MODE: "minimalBubbleMode",
      AUTO_NEXT_CHAPTER: "autoNextChapter",
      ZOOM_TO_BUBBLE: "zoomToBubble",
      PDF_SCRIPT_CACHE: "pdfScriptCache"
    },

    DEFAULT_SETTINGS: {
      maleVoiceName: "Charon",
      femaleVoiceName: "Aoede",
      ttsModel: "gemini-3.8-flash-lite-tts",
      playbackRate: 1.0,
      readingOrder: "rtl",
      autoAdvance: true,
      autoPrefetch: true,
      followScroll: true,
      showSubtitles: true,
      minimalBubbleMode: true,
      autoNextChapter: false,
      zoomToBubble: false
    },

    READING_ORDERS: {
      RTL: "rtl",
      LTR: "ltr"
    },

    BUBBLE_STATUS: {
      IDLE: "idle",
      LOADING: "loading",
      PLAYING: "playing",
      ERROR: "error"
    },

    MSG: {
      PING_BACKGROUND: "PING_BACKGROUND",
      FETCH_IMAGE_BASE64: "FETCH_IMAGE_BASE64",
      EXTRACT_DIALOGUE_SCRIPT: "EXTRACT_DIALOGUE_SCRIPT",
      EXTRACT_DIALOGUE_SCRIPTS_BATCH: "EXTRACT_DIALOGUE_SCRIPTS_BATCH",
      SYNTHESIZE_PAGE_TTS: "SYNTHESIZE_PAGE_TTS",
      CANCEL_REQUEST: "CANCEL_REQUEST",
      RATE_LIMIT_STATUS: "RATE_LIMIT_STATUS",
      GET_PUBLIC_SETTINGS: "GET_PUBLIC_SETTINGS",
      SETTINGS_CHANGED: "SETTINGS_CHANGED",
      SAVE_SETTINGS: "SAVE_SETTINGS",
      GET_SETTINGS_FOR_POPUP: "GET_SETTINGS_FOR_POPUP",
      CLEAR_API_KEY: "CLEAR_API_KEY",
      TEST_API_KEY: "TEST_API_KEY",
      GET_TAB_STATE: "GET_TAB_STATE",
      CONTROL_ACTION: "CONTROL_ACTION",
      GET_CHAPTER_MANIFEST: "GET_CHAPTER_MANIFEST",
      OPEN_READER_SESSION: "OPEN_READER_SESSION",
      GET_READER_SESSION: "GET_READER_SESSION",
      LOAD_CHAPTER_FROM_URL: "LOAD_CHAPTER_FROM_URL"
    },

    ERROR_CODES: {
      IMAGE_FETCH_FAILED: "IMAGE_FETCH_FAILED",
      IMAGE_TOO_LARGE: "IMAGE_TOO_LARGE",
      INVALID_IMAGE_URL: "INVALID_IMAGE_URL",
      MISSING_API_KEY: "MISSING_API_KEY",
      INVALID_API_KEY: "INVALID_API_KEY",
      RATE_LIMITED: "RATE_LIMITED",
      UPSTREAM_ERROR: "UPSTREAM_ERROR",
      SCHEMA_VALIDATION_FAILED: "SCHEMA_VALIDATION_FAILED",
      NO_AUDIO_DATA: "NO_AUDIO_DATA",
      CANCELLED: "CANCELLED",
      NO_ACTIVE_TAB: "NO_ACTIVE_TAB",
      UNKNOWN_MESSAGE_TYPE: "UNKNOWN_MESSAGE_TYPE"
    }
  };

  Object.freeze(MVE_CONSTANTS.MODELS);
  Object.freeze(MVE_CONSTANTS.TTS_MODELS);
  Object.freeze(MVE_CONSTANTS.SPEAKERS);
  Object.freeze(MVE_CONSTANTS.PLAYBACK_RATES);
  Object.freeze(MVE_CONSTANTS.PREBUILT_VOICES.MALE);
  Object.freeze(MVE_CONSTANTS.PREBUILT_VOICES.FEMALE);
  Object.freeze(MVE_CONSTANTS.PREBUILT_VOICES);
  Object.freeze(MVE_CONSTANTS.LIMITS);
  Object.freeze(MVE_CONSTANTS.RETRY);
  Object.freeze(MVE_CONSTANTS.STORAGE_KEYS);
  Object.freeze(MVE_CONSTANTS.DEFAULT_SETTINGS);
  Object.freeze(MVE_CONSTANTS.READING_ORDERS);
  Object.freeze(MVE_CONSTANTS.BUBBLE_STATUS);
  Object.freeze(MVE_CONSTANTS.MSG);
  Object.freeze(MVE_CONSTANTS.ERROR_CODES);
  Object.freeze(MVE_CONSTANTS);

  global.MVE_CONSTANTS = MVE_CONSTANTS;
})(typeof globalThis !== "undefined" ? globalThis : self);
