// Content Script for NoodlePicker - 划词翻译 + 收藏高亮 + AI提问

(function () {
  'use strict';

  // Avoid duplicate injection
  if (window.__wordPickerInjected) return;
  window.__wordPickerInjected = true;

  // Kept in sync by hand with the authoritative copy in background/service-worker.js.
  const DEFAULT_SETTINGS = { enabled: true, targetLang: 'zh-CN', highlightColor: '#7C3AED', enableZhToEn: false, enableAsk: true, enableAnalyze: true, typesafeApiKey: '' };

  // Translation engines degrade badly past a few hundred chars; the English analysis
  // handles far more, so the two limits differ.
  const MAX_TRANSLATE_CHARS = 500;
  const MAX_ANALYZE_CHARS = 3000;
  const CONFIDENCE_FLOOR = 0.70; // mirrors jev/jev.py:42
  const CEFR = ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'];
  const FEATURE_LABELS = {
    idiom_phrasal: '习语 / 短语动词',
    collocation: '地道搭配',
    grammar_pattern: '句型结构',
    slang: '俚语 / 口语缩略',
    functional: '场景功能句'
  };

  // This script runs on every page and only ever tests these for truthiness, so it
  // never needs the real values. Both the message path and chrome.storage.onChanged
  // would otherwise leave live API keys in every page's JS context.
  function withoutKeys(s) {
    return {
      ...s,
      typesafeApiKey: s.typesafeApiKey ? '····' : '',
      deepseekApiKey: s.deepseekApiKey ? '····' : ''
    };
  }

  let currentPopup = null;
  let settings = { ...DEFAULT_SETTINGS };
  let conversationHistory = []; // For AI multi-turn conversation
  let selectedTextForAsk = ''; // Store the selected text context for AI
  let translationRequestId = 0; // Track latest translation request to prevent stale popups
  // Bumped whenever whatever is on screen must be abandoned: a dismissal, a newer
  // popup request, or a click on empty space. Popup builders capture it before
  // their lookups and re-check afterwards -- those lookups go through the service
  // worker, which may be asleep and take a moment to wake and answer, so without
  // the check a popup lands after the user already dismissed it, and two popups
  // can end up on the page at once with only one reachable by mouseup.
  let popupSeq = 0;

  // --- Init ---
  async function init() {
    settings = withoutKeys(await getSettings());
    applyHighlightColor();
    if (settings.enabled) {
      highlightCollectedWords();
    }
    document.addEventListener('mouseup', onMouseUp);
    document.addEventListener('keydown', onKeyDown);
    chrome.runtime.onMessage.addListener(onMessage);
    observeDomChanges();
  }

  function onMessage(request, sender, sendResponse) {
    if (request.type === 'settingsChanged') {
      settings = withoutKeys(request.settings);
      applyHighlightColor();
      if (settings.enabled) {
        highlightCollectedWords();
      } else {
        removeAllHighlights();
      }
    }
    if (request.type === 'wordRemoved') {
      removeHighlightForWord(request.word);
    }
  }

  // Listen for storage changes (settings saved from popup)
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.settings) {
      const newSettings = changes.settings.newValue;
      if (newSettings) {
        // Raw storage value -- strip the keys before it lands in page context.
        settings = withoutKeys({ ...DEFAULT_SETTINGS, ...newSettings });
        applyHighlightColor();
        if (settings.enabled) {
          highlightCollectedWords();
        } else {
          removeAllHighlights();
        }
      }
    }
  });

  // --- Settings ---

  // The highlight stylesheet reads this off documentElement and nothing else
  // sets it, so without this the popup's color picker never reaches the page.
  // The value lands in page context, hence the hex-literal check.
  function applyHighlightColor() {
    const stored = settings.highlightColor || '';
    // 3/4/6/8 digits only -- a 5- or 7-digit value passes a loose {3,8} but is
    // not a valid color, and an invalid custom property makes text-decoration-color
    // "invalid at computed-value time", so it would fall back to currentColor
    // rather than to the #7C3AED named in the var() fallback.
    const color = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(stored)
      ? stored
      : DEFAULT_SETTINGS.highlightColor;
    document.documentElement.style.setProperty('--wp-highlight-color', color);
  }

  async function getSettings() {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'getSettings' }, (res) => {
        resolve(res && res.success ? res.data : settings);
      });
    });
  }

  // --- Translation Popup ---

  function onMouseUp(e) {
    if (!settings.enabled) return;
    // Ignore clicks inside our popup
    if (e.target.closest('.wp-popup')) return;

    const selection = window.getSelection();
    const selectedText = selection.toString().trim();

    // A non-empty selection means the user just dragged across text, so it wins
    // over both the open popup and a mouseup landing on a highlighted span (that
    // branch below is for a plain click). Without this, selecting a sentence that
    // contains an already-collected word either just closed the old popup or
    // opened the highlight popup instead of translating the sentence.
    if (selectedText.length > 0) {
      if (currentPopup) dismissPopup();
      if (selectedText.length > MAX_ANALYZE_CHARS) return;
      handleSelection(selectedText, selection);
      return;
    }

    // Click on a highlighted word: show popup to uncollect
    const highlightEl = e.target.closest('.wp-highlight');
    if (highlightEl && highlightEl.dataset.wpWord) {
      if (currentPopup) dismissPopup();
      showHighlightPopup(highlightEl.dataset.wpWord, highlightEl.getBoundingClientRect());
      return;
    }

    // Nothing selected: dismiss any popup, or cancel a pending lookup so a
    // click on empty space can't be followed by a popup landing afterwards.
    if (currentPopup) {
      dismissPopup();
    } else {
      popupSeq++;
    }
  }

  function handleSelection(selectedText, selection) {
    if (isMostlyJapanese(selectedText)) {
      requestTranslation(selectedText, selection, 'ja');
      return;
    }
    if (isMostlyKorean(selectedText)) {
      requestTranslation(selectedText, selection, 'ko');
      return;
    }
    if (isMostlyVietnamese(selectedText)) {
      requestTranslation(selectedText, selection, 'vi');
      return;
    }
    if (isMostlyItalian(selectedText)) {
      requestTranslation(selectedText, selection, 'it');
      return;
    }
    if (isMostlySpanish(selectedText)) {
      requestTranslation(selectedText, selection, 'es');
      return;
    }
    if (isMostlyEnglish(selectedText)) {
      // Latin-script text (English, Spanish, Portuguese, French, German, etc.)
      // can't be reliably told apart by characters alone (e.g. "hola" vs "hello").
      // Let the translation engine auto-detect instead of assuming English.
      requestTranslation(selectedText, selection, 'auto');
      return;
    }
    if (settings.enableZhToEn && isMostlyChinese(selectedText)) {
      requestTranslation(selectedText, selection, 'zh-CN');
      return;
    }
  }

  function onKeyDown(e) {
    if (e.key === 'Escape' && currentPopup) {
      dismissPopup();
      window.getSelection().removeAllRanges();
    }
  }

  function isMostlyEnglish(text) {
    const englishChars = text.match(/[a-zA-Z]/g) || [];
    const ratio = englishChars.length / text.length;
    return ratio > 0.6;
  }

  function isMostlyChinese(text) {
    const chineseChars = text.match(/[一-鿿㐀-䶿豈-﫿　-〿＀-￯]/g) || [];
    const ratio = chineseChars.length / text.length;
    return ratio > 0.4;
  }

  function isMostlyJapanese(text) {
    // Hiragana (぀-ゟ) and Katakana (゠-ヿ) are unique to Japanese
    const kanaChars = text.match(/[぀-ゟ゠-ヿ]/g) || [];
    const ratio = kanaChars.length / text.length;
    return ratio > 0.15;
  }

  function isMostlyKorean(text) {
    // Hangul syllables (가-힣) and Hangul Jamo
    const koreanChars = text.match(/[가-힯ᄀ-ᇿ]/g) || [];
    const ratio = koreanChars.length / text.length;
    return ratio > 0.3;
  }

  function isMostlyVietnamese(text) {
    // Vietnamese-specific characters: tone-marked vowels (U+1EA0-1EF9),
    // đ (U+0111), ơ (U+01A1), ư (U+01B0)
    const viChars = text.match(/[Ạ-ỹđơư]/g) || [];
    const ratio = viChars.length / text.length;
    return ratio > 0.08;
  }

  function isMostlyItalian(text) {
    // Italian accented vowels: àèéìòóù (U+00E0, U+00E8, U+00E9, U+00EC, U+00F2, U+00F9)
    const itChars = text.match(/[àèéìòù]/g) || [];
    const ratio = itChars.length / text.length;
    return ratio > 0.03;
  }

  function isMostlySpanish(text) {
    // Spanish-only characters: ñ/Ñ (U+00F1/00D1), ¿ (U+00BF), ¡ (U+00A1).
    // Accented vowels á é í ó ú ü and their caps are shared with other Latin
    // languages, so rely on the strong markers; anything else falls through
    // to 'auto' so the translation engine detects the language.
    const esChars = text.match(/[ñÑ¿¡]/g) || [];
    return esChars.length > 0;
  }

  async function requestTranslation(text, selection, sourceLang) {
    const range = selection.getRangeAt(0);
    const rect = range.getBoundingClientRect();

    // Store selected text for AI context
    selectedTextForAsk = text;
    conversationHistory = []; // Reset conversation when new selection

    // Capture request ID to prevent stale callbacks from recreating popup
    const requestId = ++translationRequestId;

    // Long selections skip translation -- but the panel still opens, otherwise the
    // English analysis below would be unreachable for exactly the passages it suits.
    if (text.length > MAX_TRANSLATE_CHARS) {
      showPopup(text, `（${text.length} 字符，已跳过翻译）`, rect, false);
      return;
    }

    // Show loading popup
    showPopup(text, null, rect, true);

    const res = await sendMessageSafe({
      type: 'translate', text, targetLang: settings.targetLang, sourceLang: sourceLang
    });
    // Discard stale response if popup was dismissed or a newer translation started
    if (requestId !== translationRequestId) return;

    if (res && res.success && res.data) {
      showPopup(text, res.data.translatedText, rect, false);
    } else {
      const errMsg = (res && res.error) ? res.error : '翻译失败，请重试';
      showPopup(text, '❌ ' + errMsg, rect, false);
    }
  }

  // Promise wrapper around chrome.runtime.sendMessage that always settles. After
  // the extension is reloaded, tabs still running the old content script get a
  // synchronous "Extension context invalidated" throw (or a callback that never
  // fires) -- either way the loading popup used to spin forever.
  function sendMessageSafe(message, timeoutMs = 30000) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        finish({ success: false, error: '请求超时，请检查网络后重试' });
      }, timeoutMs);
      function finish(res) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(res);
      }
      try {
        chrome.runtime.sendMessage(message, (res) => {
          const lastError = chrome.runtime && chrome.runtime.lastError;
          if (lastError) {
            finish({ success: false, error: '扩展通信失败，请刷新页面后重试' });
          } else {
            finish(res || { success: false, error: '无响应，请刷新页面后重试' });
          }
        });
      } catch (err) {
        finish({ success: false, error: '扩展已更新，请刷新页面后重试' });
      }
    });
  }

  async function showPopup(originalText, translation, rect, loading) {
    // Take a ticket before the lookup; a dismissal or a newer popup during it
    // means this one must never be drawn.
    const seq = ++popupSeq;

    // Check if word is already collected BEFORE removing old popup,
    // so there's no async gap between removePopup() and setting currentPopup.
    let isCollected = false;
    let existingNote = '';
    if (!loading) {
      const collectedEntry = await checkIfCollected(originalText);
      if (seq !== popupSeq) return;
      if (collectedEntry) {
        isCollected = true;
        existingNote = collectedEntry.note || '';
      }
    }

    // Now synchronously replace the popup — no await between remove and create
    removePopup();

    const showAsk = settings.enableAsk && settings.deepseekApiKey && !loading;
    // English only -- judging the CEFR level of a Chinese passage is meaningless.
    const showAnalyze = settings.enableAnalyze && settings.typesafeApiKey
      && !loading && isMostlyEnglish(originalText);
    // The collection is a word list; keep 3000-char passages out of it even though
    // the raised selection gate now lets them reach this popup.
    const showFooter = !loading && originalText.length <= MAX_TRANSLATE_CHARS;

    const popup = document.createElement('div');
    popup.className = 'wp-popup';
    popup.innerHTML = `
      <div class="wp-popup-header">
        <span class="wp-popup-word">${escapeHtml(originalText)}</span>
      </div>
      <div class="wp-popup-translation">${loading ? '<span class="wp-loading"></span> 翻译中...' : escapeHtml(translation || '')}</div>
      <div class="wp-popup-note-display" ${existingNote ? '' : 'style="display:none"'} title="注释"><span class="wp-note-text">${escapeHtml(existingNote)}</span><button class="wp-note-delete" title="删除注释">×</button></div>
      <div class="wp-popup-note-area" style="display:none;">
        <div class="wp-note-editor">
          <input type="text" class="wp-note-input" maxlength="30" placeholder="添加注释..." value="${escapeHtml(existingNote)}">
          <button class="wp-note-confirm" title="确认">✓</button>
          <button class="wp-note-cancel" title="取消">✗</button>
        </div>
      </div>
      ${showAsk ? `
      <div class="wp-ask-section">
        <div class="wp-ask-toggle" id="wpAskToggle">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
          </svg>
          <span>AI 提问</span>
        </div>
        <div class="wp-ask-body" style="display:none;">
          <div class="wp-ask-answer" id="wpAskAnswer" style="display:none;"></div>
          <div class="wp-ask-input-row">
            <input type="text" class="wp-ask-input" id="wpAskInput" maxlength="500" placeholder="对这段内容提问...">
            <button class="wp-ask-send" id="wpAskSend" title="发送">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/>
              </svg>
            </button>
          </div>
        </div>
      </div>
      ` : ''}
      ${showAnalyze ? `
      <div class="wp-analyze-section">
        <div class="wp-analyze-toggle" id="wpAnalyzeToggle">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
            <line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/>
          </svg>
          <span>英语判定</span>
        </div>
        <div class="wp-analyze-body" style="display:none;">
          <div class="wp-analyze-result" id="wpAnalyzeResult" style="display:none;"></div>
        </div>
      </div>
      ` : ''}
      <div class="wp-popup-footer">
        ${showFooter ? `<button class="wp-collect-btn ${isCollected ? 'wp-collected' : ''}" title="${isCollected ? '取消收藏' : '收藏'}">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="${isCollected ? 'currentColor' : 'none'}" stroke="currentColor" stroke-width="2">
            <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
          </svg>
        </button>
        <button class="wp-note-btn ${existingNote ? 'wp-has-note' : ''}" title="添加注释">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>
          </svg>
        </button>` : ''}
      </div>
    `;

    // Position popup
    const scrollTop = window.pageYOffset || document.documentElement.scrollTop;
    const scrollLeft = window.pageXOffset || document.documentElement.scrollLeft;
    let top = rect.bottom + scrollTop + 8;
    let left = rect.left + scrollLeft;

    popup.style.position = 'absolute';
    popup.style.top = `${top}px`;
    popup.style.left = `${left}px`;
    popup.style.zIndex = '2147483647';

    document.body.appendChild(popup);
    currentPopup = popup;

    // Adjust position if popup overflows viewport
    const popupRect = popup.getBoundingClientRect();
    if (popupRect.right > window.innerWidth) {
      left = left - (popupRect.right - window.innerWidth) - 10;
      popup.style.left = `${left}px`;
    }
    if (popupRect.bottom > window.innerHeight) {
      top = rect.top + scrollTop - popupRect.height - 8;
      popup.style.top = `${top}px`;
    }

    // Get references
    const noteBtn = popup.querySelector('.wp-note-btn');
    const noteArea = popup.querySelector('.wp-popup-note-area');
    const noteDisplay = popup.querySelector('.wp-popup-note-display');
    const noteInput = popup.querySelector('.wp-note-input');
    const noteConfirm = popup.querySelector('.wp-note-confirm');
    const noteCancel = popup.querySelector('.wp-note-cancel');

    function updateNoteDisplay() {
      const hasNote = !!existingNote;
      noteBtn && noteBtn.classList.toggle('wp-has-note', hasNote);
      if (noteDisplay) {
        const noteText = noteDisplay.querySelector('.wp-note-text');
        if (noteText) noteText.textContent = existingNote;
        noteDisplay.style.display = hasNote ? 'block' : 'none';
      }
    }

    function getEditorNote() {
      return noteInput ? noteInput.value.trim() : '';
    }

    function saveNoteToCollection(note) {
      existingNote = note;
      updateNoteDisplay();
      chrome.runtime.sendMessage({ type: 'updateWordNote', word: originalText, note: note });
    }

    // Collect button handler
    const collectBtn = popup.querySelector('.wp-collect-btn');
    if (collectBtn) {
      collectBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        // Auto-save note from editor if it's open
        if (noteArea && noteArea.style.display !== 'none') {
          const editorNote = getEditorNote();
          saveNoteToCollection(editorNote);
          noteArea.style.display = 'none';
        }
        if (collectBtn.classList.contains('wp-collected')) {
          await removeWord(originalText);
          collectBtn.classList.remove('wp-collected');
          collectBtn.querySelector('svg').setAttribute('fill', 'none');
          removeHighlightForWord(originalText);
          // A longer highlight that covered shorter collected words is now gone;
          // redraw them so they reappear on the page.
          if (settings.enabled) highlightCollectedWords();
        } else {
          await collectWord(originalText, translation, existingNote);
          collectBtn.classList.add('wp-collected');
          collectBtn.querySelector('svg').setAttribute('fill', 'currentColor');
          highlightWordInPage(originalText);
        }
      });
    }

    // Note button handler
    if (noteBtn && noteArea) {
      noteBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        noteArea.style.display = 'block';
        noteInput.focus();
        noteInput.select();
      });
    }

    function closeNoteEditor(save) {
      noteArea.style.display = 'none';
      if (save) {
        saveNoteToCollection(noteInput.value.trim());
      }
    }

    if (noteConfirm) {
      noteConfirm.addEventListener('click', (e) => {
        e.stopPropagation();
        closeNoteEditor(true);
      });
    }

    if (noteCancel) {
      noteCancel.addEventListener('click', (e) => {
        e.stopPropagation();
        closeNoteEditor(false);
      });
    }

    if (noteInput) {
      noteInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          closeNoteEditor(true);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          closeNoteEditor(false);
        }
      });
    }

    // Note delete button handler
    const noteDeleteBtn = popup.querySelector('.wp-note-delete');
    if (noteDeleteBtn) {
      noteDeleteBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        saveNoteToCollection('');
      });
    }

    // --- Ask AI Section ---
    setupAskSection(popup, originalText);

    // --- English Analysis Section ---
    setupAnalyzeSection(popup, originalText);
  }

  function setupAskSection(popup, originalText) {
    const askToggle = popup.querySelector('#wpAskToggle');
    const askBody = popup.querySelector('.wp-ask-body');
    const askInput = popup.querySelector('#wpAskInput');
    const askSend = popup.querySelector('#wpAskSend');
    const askAnswer = popup.querySelector('#wpAskAnswer');

    if (!askToggle || !askBody) return;

    let askExpanded = false;

    askToggle.addEventListener('click', (e) => {
      e.stopPropagation();
      askExpanded = !askExpanded;
      askBody.style.display = askExpanded ? 'block' : 'none';
      askToggle.classList.toggle('wp-ask-expanded', askExpanded);
      if (askExpanded) {
        askInput.focus();
      }
    });

    async function submitQuestion() {
      const question = askInput.value.trim();
      if (!question) return;

      // Show loading in answer area
      askAnswer.style.display = 'block';
      askAnswer.innerHTML = '<span class="wp-loading"></span> AI 思考中...';
      askAnswer.className = 'wp-ask-answer';
      askInput.value = '';
      askSend.disabled = true;
      askInput.disabled = true;

      try {
        const res = await sendAskRequest(question);
        if (res && res.success) {
          askAnswer.innerHTML = escapeHtml(res.data.answer);
          askAnswer.className = 'wp-ask-answer wp-ask-done';
        } else {
          askAnswer.innerHTML = '❌ ' + escapeHtml((res && res.error) || '请求失败');
          askAnswer.className = 'wp-ask-answer wp-ask-error';
        }
      } catch (err) {
        askAnswer.innerHTML = '❌ ' + escapeHtml(err.message || '网络错误');
        askAnswer.className = 'wp-ask-answer wp-ask-error';
      } finally {
        askSend.disabled = false;
        askInput.disabled = false;
        askInput.focus();
      }
    }

    // Send button click
    askSend.addEventListener('click', (e) => {
      e.stopPropagation();
      submitQuestion();
    });

    // Enter to send
    askInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitQuestion();
      }
      // Don't close popup on Escape when typing in ask input
      if (e.key === 'Escape') {
        e.stopPropagation();
      }
    });
  }

  // --- English Analysis Section (TypeSafe / Jev) ---

  // Map Jev's fractional score onto a CEFR band, hinting when it leans to a neighbour.
  // Same logic as jev-study/study.py:cefr_label().
  function cefrLabel(score) {
    const index = Math.min(Math.max(Math.round(score), 0), CEFR.length - 1);
    const offset = score - index;
    if (offset >= 0.25 && index + 1 < CEFR.length) return CEFR[index] + ' 偏 ' + CEFR[index + 1];
    if (offset <= -0.25 && index - 1 >= 0) return CEFR[index] + ' 偏 ' + CEFR[index - 1];
    return CEFR[index];
  }

  function analyzeRow(label, value, confidence) {
    const warn = (typeof confidence === 'number' && confidence < CONFIDENCE_FLOOR)
      ? ' <span class="wp-analyze-flag">⚠</span>'
      : '';
    return `<div class="wp-analyze-row">
        <span class="wp-analyze-label">${label}</span>
        <span class="wp-analyze-value">${escapeHtml(value)}${warn}</span>
      </div>`;
  }

  function renderAnalysis(result) {
    // The noul primitive returns only a probability, no confidence -- the number
    // speaks for itself, so that row carries no flag.
    const casual = result.casual >= 0.5 ? '是' : '否';
    const feature = FEATURE_LABELS[result.feature] || result.feature;
    return analyzeRow('日常口语?', casual + ' · ' + result.casual.toFixed(2)) +
      analyzeRow('CEFR 难度', cefrLabel(result.score) + ' · ' + result.scoreConfidence.toFixed(2), result.scoreConfidence) +
      analyzeRow('最值得学', feature + ' · ' + result.featureConfidence.toFixed(2), result.featureConfidence);
  }

  function setupAnalyzeSection(popup, originalText) {
    const toggle = popup.querySelector('#wpAnalyzeToggle');
    const body = popup.querySelector('.wp-analyze-body');
    const result = popup.querySelector('#wpAnalyzeResult');

    if (!toggle || !body) return;

    let expanded = false;
    let analyzed = false;

    toggle.addEventListener('click', (e) => {
      e.stopPropagation();
      expanded = !expanded;
      body.style.display = expanded ? 'block' : 'none';
      toggle.classList.toggle('wp-analyze-expanded', expanded);

      // Analyze once per popup -- re-expanding shouldn't spend another call.
      if (expanded && !analyzed) {
        analyzed = true;
        runAnalysis(result, originalText);
      }
    });
  }

  async function runAnalysis(result, text) {
    // Same stale-guard the translation path uses: drop the result if this popup
    // was dismissed or replaced while the request was in flight.
    const requestId = translationRequestId;

    result.style.display = 'block';
    result.className = 'wp-analyze-result';
    result.innerHTML = '<span class="wp-loading"></span> 分析中...';

    try {
      const res = await sendAnalyzeRequest(text);
      if (requestId !== translationRequestId) return;

      if (res && res.success) {
        result.innerHTML = renderAnalysis(res.data);
      } else {
        result.innerHTML = '❌ ' + escapeHtml((res && res.error) || '判定失败');
        result.className = 'wp-analyze-result wp-analyze-error';
      }
    } catch (err) {
      if (requestId !== translationRequestId) return;
      result.innerHTML = '❌ ' + escapeHtml(err.message || '网络错误');
      result.className = 'wp-analyze-result wp-analyze-error';
    }
  }

  function sendAnalyzeRequest(text) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'analyzeEnglish', text: text }, (res) => {
        resolve(res || { success: false, error: '无响应' });
      });
    });
  }

  function sendAskRequest(question) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(
        {
          type: 'askQuestion',
          text: selectedTextForAsk,
          question: question,
          conversationHistory: conversationHistory.length > 0 ? conversationHistory : undefined
        },
        (res) => {
          if (res && res.success) {
            // Save to conversation history
            conversationHistory.push(
              { role: 'user', content: question },
              { role: 'assistant', content: res.data.answer }
            );
            // Keep history manageable (last 10 messages = 5 turns)
            if (conversationHistory.length > 10) {
              conversationHistory = conversationHistory.slice(-10);
            }
            resolve(res);
          } else {
            resolve(res);
          }
        }
      );
    });
  }

  function removePopup() {
    if (currentPopup) {
      currentPopup.remove();
      currentPopup = null;
    }
  }

  // Dismiss popup and cancel any pending translation request
  function dismissPopup() {
    translationRequestId++; // Invalidate pending async translation callbacks
    popupSeq++; // and any popup still waiting on a lookup
    removePopup();
  }

  // --- Highlighted Word Popup (click to uncollect) ---
  async function showHighlightPopup(wordKey, rect) {
    // Same ticket as showPopup: if the user clicked again (or dismissed) while
    // the word list was on its way, this popup must not be drawn any more --
    // otherwise a second click on a highlighted word leaves two popups behind.
    const seq = ++popupSeq;

    const words = await getCollectedWords();
    if (seq !== popupSeq) return;

    const entry = words.find(w => w.word.toLowerCase() === wordKey.toLowerCase());
    if (!entry) return;

    let existingNote = entry.note || '';
    selectedTextForAsk = entry.word;
    conversationHistory = [];

    const showAsk = settings.enableAsk && settings.deepseekApiKey;

    const popup = document.createElement('div');
    popup.className = 'wp-popup';
    popup.innerHTML = `
      <div class="wp-popup-header">
        <span class="wp-popup-word">${escapeHtml(entry.word)}</span>
      </div>
      <div class="wp-popup-translation">${escapeHtml(entry.translation)}</div>
      <div class="wp-popup-note-display" ${existingNote ? '' : 'style="display:none"'} title="注释"><span class="wp-note-text">${escapeHtml(existingNote)}</span><button class="wp-note-delete" title="删除注释">×</button></div>
      <div class="wp-popup-note-area" style="display:none;">
        <div class="wp-note-editor">
          <input type="text" class="wp-note-input" maxlength="30" placeholder="添加注释..." value="${escapeHtml(existingNote)}">
          <button class="wp-note-confirm" title="确认">✓</button>
          <button class="wp-note-cancel" title="取消">✗</button>
        </div>
      </div>
      ${showAsk ? `
      <div class="wp-ask-section">
        <div class="wp-ask-toggle" id="wpAskToggle">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>
          </svg>
          <span>AI 提问</span>
        </div>
        <div class="wp-ask-body" style="display:none;">
          <div class="wp-ask-answer" id="wpAskAnswer" style="display:none;"></div>
          <div class="wp-ask-input-row">
            <input type="text" class="wp-ask-input" id="wpAskInput" maxlength="500" placeholder="对这个词提问...">
            <button class="wp-ask-send" id="wpAskSend" title="发送">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2">
                <line x1="22" y1="2" x2="11" y2="13"/><polygon points="22 2 15 22 11 13 2 9 22 2"/>
              </svg>
            </button>
          </div>
        </div>
      </div>
      ` : ''}
      <div class="wp-popup-footer">
        <button class="wp-collect-btn wp-collected" title="取消收藏">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" stroke="currentColor" stroke-width="2">
            <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
          </svg>
        </button>
        <button class="wp-note-btn ${existingNote ? 'wp-has-note' : ''}" title="添加注释">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>
          </svg>
        </button>
      </div>
    `;

    const scrollTop = window.pageYOffset || document.documentElement.scrollTop;
    const scrollLeft = window.pageXOffset || document.documentElement.scrollLeft;
    let top = rect.bottom + scrollTop + 8;
    let left = rect.left + scrollLeft;

    popup.style.position = 'absolute';
    popup.style.top = top + 'px';
    popup.style.left = left + 'px';
    popup.style.zIndex = '2147483647';

    document.body.appendChild(popup);
    currentPopup = popup;

    const popupRect = popup.getBoundingClientRect();
    if (popupRect.right > window.innerWidth) {
      left = left - (popupRect.right - window.innerWidth) - 10;
      popup.style.left = left + 'px';
    }
    if (popupRect.bottom > window.innerHeight) {
      top = rect.top + scrollTop - popupRect.height - 8;
      popup.style.top = top + 'px';
    }

    // Get references
    const noteBtn = popup.querySelector('.wp-note-btn');
    const noteArea = popup.querySelector('.wp-popup-note-area');
    const noteDisplay = popup.querySelector('.wp-popup-note-display');
    const noteInput = popup.querySelector('.wp-note-input');
    const noteConfirm = popup.querySelector('.wp-note-confirm');
    const noteCancel = popup.querySelector('.wp-note-cancel');

    function updateNoteDisplay() {
      const hasNote = !!existingNote;
      noteBtn && noteBtn.classList.toggle('wp-has-note', hasNote);
      if (noteDisplay) {
        const noteText = noteDisplay.querySelector('.wp-note-text');
        if (noteText) noteText.textContent = existingNote;
        noteDisplay.style.display = hasNote ? 'block' : 'none';
      }
    }

    function saveNoteToCollection(note) {
      existingNote = note;
      updateNoteDisplay();
      chrome.runtime.sendMessage({ type: 'updateWordNote', word: entry.word, note: note });
    }

    // Uncollect button
    const btn = popup.querySelector('.wp-collect-btn');
    if (btn) {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        await removeWord(entry.word);
        removeHighlightForWord(entry.word);
        if (settings.enabled) highlightCollectedWords();
        removePopup();
      });
    }

    // Note button handler
    if (noteBtn && noteArea) {
      noteBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        noteArea.style.display = 'block';
        noteInput.focus();
        noteInput.select();
      });
    }

    function closeNoteEditor(save) {
      noteArea.style.display = 'none';
      if (save) {
        saveNoteToCollection(noteInput.value.trim());
      }
    }

    if (noteConfirm) {
      noteConfirm.addEventListener('click', (e) => {
        e.stopPropagation();
        closeNoteEditor(true);
      });
    }

    if (noteCancel) {
      noteCancel.addEventListener('click', (e) => {
        e.stopPropagation();
        closeNoteEditor(false);
      });
    }

    if (noteInput) {
      noteInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          closeNoteEditor(true);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          closeNoteEditor(false);
        }
      });
    }

    // Note delete button handler
    const noteDeleteBtn = popup.querySelector('.wp-note-delete');
    if (noteDeleteBtn) {
      noteDeleteBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        saveNoteToCollection('');
      });
    }

    // --- Ask AI Section ---
    setupAskSection(popup, entry.word);
  }

  // --- Word Collection ---

  async function checkIfCollected(word) {
    const res = await sendMessageSafe({ type: 'checkWord', word }, 8000);
    return res && res.success ? res.data : null;
  }

  async function collectWord(word, translation, note) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({
        type: 'addWord',
        word,
        translation,
        sourceUrl: window.location.href,
        note: note || ''
      }, () => resolve());
    });
  }

  async function removeWord(word) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'removeWord', word }, () => resolve());
    });
  }

  // --- Highlight Collected Words ---

  async function highlightCollectedWords() {
    const words = await getCollectedWords();
    if (!words || words.length === 0) return;

    // Debounce to avoid excessive DOM manipulation
    if (window.__wpHighlightTimer) clearTimeout(window.__wpHighlightTimer);
    window.__wpHighlightTimer = setTimeout(() => {
      for (const entry of words) {
        highlightWordInPage(entry.word);
      }
    }, 300);
  }

  // Tags that break a text run: a match never spans across these.
  const BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'BR', 'DD', 'DIV', 'DL', 'DT',
    'FIELDSET', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4',
    'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION',
    'TABLE', 'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL'
  ]);

  // Collect inline text uninterrupted by block boundaries, including text inside
  // existing highlight spans. A collected sentence has to see through a shorter
  // highlight already sitting inside it, otherwise the phrase's span splits the
  // sentence into fragments and the whole sentence matches nowhere.
  function collectTextRuns() {
    const runs = [];
    let current = null;

    function flush() {
      if (current && current.parts.length > 0) runs.push(current);
      current = null;
    }

    function visit(node) {
      if (!node) return;
      if (node.nodeType === Node.TEXT_NODE) {
        const text = node.textContent || '';
        if (!text) return;
        if (!current) current = { parts: [], text: '' };
        current.parts.push({ node, start: current.text.length });
        current.text += text;
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const tag = node.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE') return;
      if (node.classList && (node.classList.contains('wp-popup') || node.classList.contains('wp-tooltip'))) return;
      const block = BLOCK_TAGS.has(tag);
      if (block) flush();
      const children = node.childNodes || [];
      for (let i = 0; i < children.length; i++) visit(children[i]);
      if (block) flush();
    }

    visit(document.body);
    flush();
    return runs;
  }

  // Map a character offset in the run's joined text back to a text node position.
  // End offsets probe offset - 1 so a boundary between two nodes stays at the end
  // of the earlier node rather than jumping to offset 0 of the next one.
  function locateInRun(run, offset, isEnd) {
    const probe = isEnd ? offset - 1 : offset;
    for (const part of run.parts) {
      const len = part.node.textContent.length;
      if (probe >= part.start && probe < part.start + len) {
        return { node: part.node, offset: isEnd ? offset - part.start : offset - part.start };
      }
    }
    return null;
  }

  // True when the match already lives inside a single highlight span (e.g. a
  // rescan seeing its own work, or a shorter word covered by a longer highlight).
  function insideSameHighlight(startNode, endNode) {
    const startParent = startNode.parentElement;
    const endParent = endNode.parentElement;
    if (!startParent || !endParent) return false;
    const startHl = startParent.closest && startParent.closest('.wp-highlight');
    return !!startHl && startHl === (endParent.closest && endParent.closest('.wp-highlight'));
  }

  function wrapMatch(startPos, endPos, matchedText) {
    // Spans the range cuts through may be left empty by extractContents (e.g. the
    // match starts exactly at the first character of an older highlight). Remember
    // them so empties can be dropped afterwards.
    const startParent = startPos.node.parentElement;
    const endParent = endPos.node.parentElement;
    const oldSpans = [
      startParent && startParent.closest && startParent.closest('.wp-highlight'),
      endParent && endParent.closest && endParent.closest('.wp-highlight')
    ].filter((el, i, arr) => el && arr.indexOf(el) === i);

    const range = document.createRange();
    range.setStart(startPos.node, startPos.offset);
    range.setEnd(endPos.node, endPos.offset);
    const frag = range.extractContents();

    // The range may have cut through an older highlight span. Flatten those
    // inside the match so the new one wraps the text once, with no nesting.
    frag.querySelectorAll('.wp-tooltip').forEach(el => el.remove());
    frag.querySelectorAll('.wp-highlight').forEach(el => {
      const parent = el.parentNode;
      while (el.firstChild) parent.insertBefore(el.firstChild, el);
      parent.removeChild(el);
    });

    const span = document.createElement('span');
    span.className = 'wp-highlight';
    span.dataset.wpWord = matchedText.toLowerCase();
    span.title = '已收藏词汇 - 点击查看翻译';
    span.appendChild(frag);
    range.insertNode(span);

    for (const el of oldSpans) {
      if (!el.isConnected) continue;
      let ownText = '';
      for (const node of el.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) ownText += node.textContent;
      }
      if (!ownText) el.remove();
    }
  }

  function highlightWordInPage(word) {
    if (!word || word.length === 0) return;

    const isSingleWord = /^\w+$/.test(word);
    const pattern = isSingleWord
      ? new RegExp(`\\b(${escapeRegExp(word)})\\b`, 'gi')
      : new RegExp(`(${escapeRegExp(word)})`, 'gi');

    for (const run of collectTextRuns()) {
      const matches = [];
      pattern.lastIndex = 0;
      let match;
      while ((match = pattern.exec(run.text)) !== null) {
        matches.push({ start: match.index, end: match.index + match[1].length, text: match[1] });
      }
      // Right to left: wrapping a match only splits/removes nodes at or after
      // it, so offsets of earlier matches in the same run stay valid.
      for (let i = matches.length - 1; i >= 0; i--) {
        const m = matches[i];
        const startPos = locateInRun(run, m.start, false);
        const endPos = locateInRun(run, m.end, true);
        if (!startPos || !endPos) continue;
        if (insideSameHighlight(startPos.node, endPos.node)) continue;
        wrapMatch(startPos, endPos, m.text);
      }
    }

    // Add hover listeners for highlighted words
    document.querySelectorAll('.wp-highlight').forEach(el => {
      if (!el.__wpHoverBound) {
        el.__wpHoverBound = true;
        el.addEventListener('mouseenter', onHighlightHover);
        el.addEventListener('mouseleave', onHighlightLeave);
      }
    });
  }

  async function onHighlightHover(e) {
    const word = e.target.dataset.wpWord;
    if (!word) return;

    e.target.__wpHovered = true;

    // Check if there's already a tooltip
    if (e.target.querySelector('.wp-tooltip')) return;

    const words = await getCollectedWords();
    const entry = words.find(w => w.word.toLowerCase() === word.toLowerCase());
    if (!entry) return;

    // getCollectedWords is a round-trip. If the pointer left during it,
    // onHighlightLeave already ran -- and found no tooltip to remove -- so
    // appending now would strand one on the page with nothing left to clear it.
    if (!e.target.__wpHovered) return;

    const tooltip = document.createElement('span');
    tooltip.className = 'wp-tooltip';
    tooltip.textContent = entry.translation;
    e.target.appendChild(tooltip);
  }

  function onHighlightLeave(e) {
    e.target.__wpHovered = false;
    const tooltip = e.target.querySelector('.wp-tooltip');
    if (tooltip) tooltip.remove();
  }

  // Replaces a highlight span with the plain text it wrapped.
  //
  // Reads only the span's OWN text nodes. The hover tooltip is a child of the
  // span, so el.textContent would fold the translation into the page for good --
  // the span is replaced by exactly this string.
  //
  // The text is restored verbatim, newlines included: it was a substring of the
  // original node, so anything else (the \n stripping removeHighlightForWord
  // used to do) rewrites the page instead of unwrapping it.
  function unwrapHighlight(el) {
    let text = '';
    for (const node of el.childNodes) {
      if (node.nodeType === Node.TEXT_NODE) text += node.textContent;
    }
    // parentNode is null if the page re-rendered that subtree in the meantime.
    if (el.parentNode) el.parentNode.replaceChild(document.createTextNode(text), el);
  }

  function removeHighlightForWord(word) {
    const normalisedKey = word.toLowerCase();
    document.querySelectorAll(`.wp-highlight[data-wp-word="${CSS.escape(normalisedKey)}"]`)
      .forEach(el => unwrapHighlight(el));
  }

  function removeAllHighlights() {
    document.querySelectorAll('.wp-highlight').forEach(el => unwrapHighlight(el));
  }

  // --- Observe DOM changes (async / SPA content) ---
  // Pages that load content after the initial render (async fetch, SPA routing)
  // need a re-scan when new nodes appear. Debounced to keep the cost low.
  // highlightWordInPage() skips already-wrapped nodes, so re-scans converge
  // and never double-highlight.
  function observeDomChanges() {
    if (window.__wpMutationObserver) return;
    const observer = new MutationObserver(() => {
      if (window.__wpRescanTimer) clearTimeout(window.__wpRescanTimer);
      window.__wpRescanTimer = setTimeout(() => {
        if (settings.enabled) highlightCollectedWords();
      }, 500);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    window.__wpMutationObserver = observer;
  }

  async function getCollectedWords() {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'getWords' }, (res) => {
        resolve(res && res.success ? res.data : []);
      });
    });
  }

  // --- Utilities ---

  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
  }

  function escapeRegExp(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // --- Start ---
  init();
})();
