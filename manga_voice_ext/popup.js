/* Manga Voice Extension — Settings Popup (Phase 5: Dual Keys + Open in Reader). */
(function initMvePopup() {
  "use strict";

  const { PREBUILT_VOICES, DEFAULT_SETTINGS, MSG } = globalThis.MVE_CONSTANTS;

  const els = {
    version: document.getElementById("pp-version"),
    connBadge: document.getElementById("pp-conn-badge"),
    openReaderBtn: document.getElementById("pp-open-reader-btn"),
    keyStatus: document.getElementById("pp-key-status"),
    apiKeyInput: document.getElementById("pp-api-key-input"),
    saveKeyBtn: document.getElementById("pp-save-key-btn"),
    testKeyBtn: document.getElementById("pp-test-key-btn"),
    clearKeyBtn: document.getElementById("pp-clear-key-btn"),
    visionKeyStatus: document.getElementById("pp-vision-key-status"),
    visionKeyInput: document.getElementById("pp-vision-key-input"),
    saveVisionKeyBtn: document.getElementById("pp-save-vision-key-btn"),
    testVisionKeyBtn: document.getElementById("pp-test-vision-key-btn"),
    clearVisionKeyBtn: document.getElementById("pp-clear-vision-key-btn"),
    ttsKeyStatus: document.getElementById("pp-tts-key-status"),
    ttsKeyInput: document.getElementById("pp-tts-key-input"),
    saveTtsKeyBtn: document.getElementById("pp-save-tts-key-btn"),
    testTtsKeyBtn: document.getElementById("pp-test-tts-key-btn"),
    clearTtsKeyBtn: document.getElementById("pp-clear-tts-key-btn"),
    keyFeedback: document.getElementById("pp-key-feedback"),
    readingOrder: document.getElementById("pp-reading-order"),
    playbackRate: document.getElementById("pp-playback-rate"),
    maleVoice: document.getElementById("pp-male-voice"),
    femaleVoice: document.getElementById("pp-female-voice"),
    ttsModel: document.getElementById("pp-tts-model"),
    maleVoiceList: document.getElementById("pp-male-voice-list"),
    femaleVoiceList: document.getElementById("pp-female-voice-list"),
    zoomToBubble: document.getElementById("pp-zoom-to-bubble"),
    autoAdvance: document.getElementById("pp-auto-advance"),
    autoPrefetch: document.getElementById("pp-auto-prefetch"),
    followScroll: document.getElementById("pp-follow-scroll"),
    showSubtitles: document.getElementById("pp-show-subtitles"),
    minimalBubble: document.getElementById("pp-minimal-bubble"),
    autoNextChapter: document.getElementById("pp-auto-next-chapter"),
    tabPage: document.getElementById("pp-tab-page"),
    tabMeta: document.getElementById("pp-tab-meta"),
    ctrlPrev: document.getElementById("pp-ctrl-prev"),
    ctrlPlay: document.getElementById("pp-ctrl-play"),
    ctrlStop: document.getElementById("pp-ctrl-stop"),
    ctrlNext: document.getElementById("pp-ctrl-next")
  };

  let activeComixTabId = null;

  function populateVoiceDatalists() {
    for (const v of PREBUILT_VOICES.MALE) {
      const opt = document.createElement("option");
      opt.value = v;
      els.maleVoiceList.appendChild(opt);
    }
    for (const v of PREBUILT_VOICES.FEMALE) {
      const opt = document.createElement("option");
      opt.value = v;
      els.femaleVoiceList.appendChild(opt);
    }
  }

  function setFeedback(text, kind = "") {
    els.keyFeedback.textContent = text;
    els.keyFeedback.className = "pp-feedback" + (kind ? ` is-${kind}` : "");
  }

  function renderKeyBadges(primaryLen, visionLen, ttsLen) {
    if (primaryLen > 0) {
      els.keyStatus.textContent = `Saved (length ${primaryLen})`;
      els.keyStatus.classList.add("is-saved");
    } else if (visionLen > 0 || ttsLen > 0) {
      els.keyStatus.textContent = "Split keys set";
      els.keyStatus.classList.add("is-saved");
    } else {
      els.keyStatus.textContent = "Not set";
      els.keyStatus.classList.remove("is-saved");
    }

    if (visionLen > 0) {
      els.visionKeyStatus.textContent = `Custom (length ${visionLen})`;
      els.visionKeyStatus.classList.add("is-saved");
    } else {
      els.visionKeyStatus.textContent = primaryLen > 0 ? "Using primary" : "Not set";
      els.visionKeyStatus.classList.remove("is-saved");
    }

    if (ttsLen > 0) {
      els.ttsKeyStatus.textContent = `Custom (length ${ttsLen})`;
      els.ttsKeyStatus.classList.add("is-saved");
    } else {
      els.ttsKeyStatus.textContent = primaryLen > 0 ? "Using primary" : "Not set";
      els.ttsKeyStatus.classList.remove("is-saved");
    }
  }

  const keyLengths = { primary: 0, vision: 0, tts: 0 };

  function applySettingsToForm(data) {
    keyLengths.primary = Number(data.apiKeyLength) || 0;
    keyLengths.vision = Number(data.visionApiKeyLength) || 0;
    keyLengths.tts = Number(data.ttsApiKeyLength) || 0;
    renderKeyBadges(keyLengths.primary, keyLengths.vision, keyLengths.tts);

    els.readingOrder.value = data.readingOrder === "ltr" ? "ltr" : "rtl";
    els.playbackRate.value = String(data.playbackRate ?? DEFAULT_SETTINGS.playbackRate);
    els.maleVoice.value = data.maleVoiceName || DEFAULT_SETTINGS.maleVoiceName;
    els.femaleVoice.value = data.femaleVoiceName || DEFAULT_SETTINGS.femaleVoiceName;
    els.ttsModel.value = data.ttsModel || DEFAULT_SETTINGS.ttsModel;
    els.zoomToBubble.checked = Boolean(data.zoomToBubble);
    els.autoAdvance.checked = data.autoAdvance !== false;
    els.autoPrefetch.checked = data.autoPrefetch !== false;
    els.followScroll.checked = data.followScroll !== false;
    els.showSubtitles.checked = data.showSubtitles !== false;
    els.minimalBubble.checked = data.minimalBubbleMode !== false;
    els.autoNextChapter.checked = Boolean(data.autoNextChapter);
  }

  async function savePartialSettings(patch, feedbackText) {
    try {
      const res = await chrome.runtime.sendMessage({
        type: MSG.SAVE_SETTINGS,
        payload: patch
      });
      if (!res || !res.ok) {
        setFeedback(res?.error?.message || "Failed saving settings.", "error");
        return false;
      }
      if (feedbackText) {
        setFeedback(feedbackText, "ok");
      }
      return true;
    } catch (err) {
      setFeedback(err?.message || "Could not reach background worker.", "error");
      return false;
    }
  }

  async function loadSettings() {
    els.version.textContent = `v${chrome.runtime.getManifest().version}`;
    try {
      const res = await chrome.runtime.sendMessage({ type: MSG.GET_SETTINGS_FOR_POPUP });
      if (res && res.ok && res.data) {
        applySettingsToForm(res.data);
      } else {
        setFeedback(res?.error?.message || "Failed loading settings.", "error");
      }
    } catch (err) {
      setFeedback(err?.message || "Could not reach background worker.", "error");
    }
  }

  function setControlsEnabled(enabled) {
    els.ctrlPrev.disabled = !enabled;
    els.ctrlPlay.disabled = !enabled;
    els.ctrlStop.disabled = !enabled;
    els.ctrlNext.disabled = !enabled;
  }

  async function refreshActiveTabState() {
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const tab = tabs && tabs[0];
      if (tab && tab.url && tab.url.startsWith(chrome.runtime.getURL("reader.html"))) {
        activeComixTabId = null;
        els.connBadge.textContent = "Reader open";
        els.connBadge.classList.add("is-connected");
        els.tabPage.textContent = "Tab";
        els.tabMeta.textContent = "Use the Guided Reader top bar to control playback.";
        setControlsEnabled(false);
        return;
      }
      if (!tab || !tab.url || !/^https?:\/\/([^/]+\.)?comix\.li\//i.test(tab.url)) {
        activeComixTabId = null;
        els.connBadge.textContent = "No comix.li tab";
        els.connBadge.classList.remove("is-connected");
        els.tabPage.textContent = "—";
        els.tabMeta.textContent = "Open a chapter on comix.li or launch Reader directly.";
        setControlsEnabled(false);
        return;
      }

      activeComixTabId = tab.id;
      const res = await chrome.tabs.sendMessage(tab.id, { type: MSG.GET_TAB_STATE });
      if (!res || !res.ok || !res.data) {
        throw new Error("Refresh tab");
      }

      const d = res.data;
      els.connBadge.textContent = "Connected";
      els.connBadge.classList.add("is-connected");
      setControlsEnabled(true);

      const pageNum = d.totalPages > 0 ? d.currentPageIndex + 1 : 0;
      els.tabPage.textContent = `${pageNum}/${d.totalPages}`;

      const parts = [d.state || "idle"];
      if (d.prefetchedPageIndex !== null && d.prefetchedPageIndex !== undefined) {
        parts.push(`Prefetched p.${d.prefetchedPageIndex + 1}`);
      } else if (d.cacheSize > 0) {
        parts.push(`Cache: ${d.cacheSize}`);
      }
      if (d.endOfChapter) parts.push("End of Chapter");
      if (d.lastError) parts.push(`Error: ${d.lastError}`);
      els.tabMeta.textContent = parts.join(" · ");

      if (d.isPlaying) {
        els.ctrlPlay.textContent = "⏸ Pause";
      } else if (d.isPaused) {
        els.ctrlPlay.textContent = "▶ Resume";
      } else {
        els.ctrlPlay.textContent = "▶ Play";
      }
    } catch {
      els.connBadge.textContent = "Refresh tab";
      els.connBadge.classList.remove("is-connected");
      els.tabPage.textContent = "—";
      els.tabMeta.textContent = "Reload the comix.li tab to connect Manga Voice.";
      setControlsEnabled(false);
    }
  }

  async function sendTabAction(action) {
    if (typeof activeComixTabId !== "number") return;
    try {
      await chrome.tabs.sendMessage(activeComixTabId, {
        type: MSG.CONTROL_ACTION,
        payload: { action }
      });
      setTimeout(refreshActiveTabState, 180);
    } catch {
      refreshActiveTabState();
    }
  }

  function bindKeyControls(target, inputEl, saveBtn, testBtn, clearBtn, storageField, label) {
    saveBtn.addEventListener("click", async () => {
      const rawKey = inputEl.value.trim();
      if (!rawKey) {
        setFeedback(`Paste a ${label} before clicking Save.`, "error");
        return;
      }
      saveBtn.disabled = true;
      const ok = await savePartialSettings(
        { [storageField]: rawKey },
        `${label} saved (length ${rawKey.length}).`
      );
      saveBtn.disabled = false;
      if (ok) {
        inputEl.value = "";
        keyLengths[target] = rawKey.length;
        renderKeyBadges(keyLengths.primary, keyLengths.vision, keyLengths.tts);
      }
    });

    testBtn.addEventListener("click", async () => {
      const pastedKey = inputEl.value.trim();
      testBtn.disabled = true;
      setFeedback(`Testing ${label}…`);
      try {
        const res = await chrome.runtime.sendMessage({
          type: MSG.TEST_API_KEY,
          payload: { target, ...(pastedKey ? { apiKey: pastedKey } : {}) }
        });
        if (res && res.ok) {
          setFeedback(`${label} valid (${res.data.model}).`, "ok");
        } else {
          setFeedback(
            `${res?.error?.code || "ERROR"}: ${res?.error?.message || "Key test failed."}`,
            "error"
          );
        }
      } catch (err) {
        setFeedback(err?.message || "Key test failed.", "error");
      } finally {
        testBtn.disabled = false;
      }
    });

    clearBtn.addEventListener("click", async () => {
      clearBtn.disabled = true;
      try {
        const res = await chrome.runtime.sendMessage({
          type: MSG.CLEAR_API_KEY,
          payload: { target }
        });
        if (res && res.ok) {
          inputEl.value = "";
          keyLengths[target] = 0;
          renderKeyBadges(keyLengths.primary, keyLengths.vision, keyLengths.tts);
          setFeedback(`${label} cleared.`, "ok");
        } else {
          setFeedback(res?.error?.message || "Failed clearing key.", "error");
        }
      } catch (err) {
        setFeedback(err?.message || "Failed clearing key.", "error");
      } finally {
        clearBtn.disabled = false;
      }
    });
  }

  function bindEvents() {
    els.openReaderBtn.addEventListener("click", async () => {
      els.openReaderBtn.disabled = true;
      try {
        if (typeof activeComixTabId === "number") {
          const manifestRes = await chrome.tabs.sendMessage(activeComixTabId, {
            type: MSG.GET_CHAPTER_MANIFEST,
            payload: { openReader: true, collectAll: true }
          }).catch(() => null);
          if (manifestRes && manifestRes.ok) {
            // content.js collects all lazy-loaded pages and sends OPEN_READER_SESSION
            // directly to background.js so closing the popup won't interrupt collection.
            window.close();
            return;
          }
        }
        await chrome.tabs.create({ url: chrome.runtime.getURL("reader.html") });
        window.close();
      } catch (err) {
        setFeedback(err?.message || "Could not open Reader tab.", "error");
      } finally {
        els.openReaderBtn.disabled = false;
      }
    });

    bindKeyControls(
      "primary",
      els.apiKeyInput,
      els.saveKeyBtn,
      els.testKeyBtn,
      els.clearKeyBtn,
      "geminiApiKey",
      "Primary key"
    );
    bindKeyControls(
      "vision",
      els.visionKeyInput,
      els.saveVisionKeyBtn,
      els.testVisionKeyBtn,
      els.clearVisionKeyBtn,
      "visionApiKey",
      "Vision key"
    );
    bindKeyControls(
      "tts",
      els.ttsKeyInput,
      els.saveTtsKeyBtn,
      els.testTtsKeyBtn,
      els.clearTtsKeyBtn,
      "ttsApiKey",
      "TTS key"
    );

    els.readingOrder.addEventListener("change", () => {
      savePartialSettings({ readingOrder: els.readingOrder.value });
    });

    els.playbackRate.addEventListener("change", () => {
      savePartialSettings({ playbackRate: Number(els.playbackRate.value) });
    });

    els.ttsModel.addEventListener("change", () => {
      savePartialSettings(
        { ttsModel: els.ttsModel.value },
        `TTS model switched to ${els.ttsModel.value}.`
      );
    });

    const saveVoices = () => {
      const maleVoiceName = els.maleVoice.value.trim() || DEFAULT_SETTINGS.maleVoiceName;
      const femaleVoiceName = els.femaleVoice.value.trim() || DEFAULT_SETTINGS.femaleVoiceName;
      els.maleVoice.value = maleVoiceName;
      els.femaleVoice.value = femaleVoiceName;
      savePartialSettings({ maleVoiceName, femaleVoiceName }, "Voices updated (audio cache cleared).");
    };
    els.maleVoice.addEventListener("change", saveVoices);
    els.femaleVoice.addEventListener("change", saveVoices);

    els.zoomToBubble.addEventListener("change", () => {
      savePartialSettings({ zoomToBubble: els.zoomToBubble.checked });
    });
    els.autoAdvance.addEventListener("change", () => {
      savePartialSettings({ autoAdvance: els.autoAdvance.checked });
    });
    els.autoPrefetch.addEventListener("change", () => {
      savePartialSettings({ autoPrefetch: els.autoPrefetch.checked });
    });
    els.followScroll.addEventListener("change", () => {
      savePartialSettings({ followScroll: els.followScroll.checked });
    });
    els.showSubtitles.addEventListener("change", () => {
      savePartialSettings({ showSubtitles: els.showSubtitles.checked });
    });
    els.minimalBubble.addEventListener("change", () => {
      savePartialSettings({ minimalBubbleMode: els.minimalBubble.checked });
    });
    els.autoNextChapter.addEventListener("change", () => {
      savePartialSettings({ autoNextChapter: els.autoNextChapter.checked });
    });

    els.ctrlPrev.addEventListener("click", () => sendTabAction("prev"));
    els.ctrlPlay.addEventListener("click", () => sendTabAction("toggle"));
    els.ctrlStop.addEventListener("click", () => sendTabAction("stop"));
    els.ctrlNext.addEventListener("click", () => sendTabAction("next"));
  }

  populateVoiceDatalists();
  bindEvents();
  loadSettings();
  refreshActiveTabState();
  setInterval(refreshActiveTabState, 1500);
})();
