/**
 * 完全オフライン動作する独立式 HTML オーディオブックプレイヤービルダー。
 * 単一 .html ファイル（音声 Base64 埋め込み）と HTML＋audio/ フォルダ ZIP の両形式に対応。
 *
 * 搭載機能:
 *   - エピソード単位の結合音声＋全セリフの開始・終了ミリ秒同期ハイライト＆タップ再生
 *   - 話者名表示のオン／オフ切替（地の文＋セリフのみの電子書籍風レイアウト）
 *   - しおり自動保存＆再開 (localStorage)
 *   - カラーテーマ切替（ライト／セピア／ダーク）、文字サイズ調整（小／中／大）
 *   - 再生速度調整 (0.75x〜2.0x)、自動スクロール、連続再生、スリープタイマー
 *   - Media Session API（ロック画面・Bluetoothイヤホン操作）
 */

export interface StandalonePlayerSegment {
  id: number;
  type: "narration" | "dialogue";
  speakerName: string;
  displayText: string;
  startMs: number;
  endMs: number;
}

export interface StandalonePlayerEpisode {
  episodeId: string;
  title: string;
  durationSec: number;
  mimeType: string;
  /** html_single 時は data:<mime>;base64,... / html_zip 時は audio/ep_001.mp3 等の相対パス */
  audioSrc: string;
  segments: StandalonePlayerSegment[];
}

export interface StandalonePlayerData {
  workKey: string;
  title: string;
  author: string;
  generatedAt: string;
  episodes: StandalonePlayerEpisode[];
}

function escapeHtmlAttr(str: string): string {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeJsonForScriptTag(data: unknown): string {
  return JSON.stringify(data).replace(/</g, "\\u003c");
}

export function buildStandaloneHtmlPlayer(data: StandalonePlayerData): string {
  const safeTitle = escapeHtmlAttr(data.title);
  const safeAuthor = escapeHtmlAttr(data.author);
  const embeddedJson = safeJsonForScriptTag(data);

  return `<!doctype html>
<html lang="ja" data-theme="light" data-font="md">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeTitle} - オーディオブックプレイヤー</title>
  <style>
    :root {
      --bg: #f7f6f2;
      --surface: #ffffff;
      --border: #e2dfd7;
      --text: #1f2328;
      --muted: #656d76;
      --accent: #2f6f6d;
      --accent-soft: #e6f2f1;
      --active-bg: #fff3c4;
      --active-border: #d4a017;
      --dialogue-bg: #f5faf9;
      --dialogue-bar: #3d7a78;
      --narration-bar: #c4bfb2;
      --font-size: 17px;
    }
    html[data-theme="sepia"] {
      --bg: #f4ecd8;
      --surface: #fbf6e9;
      --border: #dfd3b8;
      --text: #3b2f1e;
      --muted: #7a6850;
      --accent: #7c4d25;
      --accent-soft: #efe3cb;
      --active-bg: #fce6a8;
      --active-border: #c48824;
      --dialogue-bg: #f7eed9;
      --dialogue-bar: #946334;
      --narration-bar: #c8b89a;
    }
    html[data-theme="dark"] {
      --bg: #14171a;
      --surface: #1d2227;
      --border: #2e363e;
      --text: #e6edf3;
      --muted: #919ba6;
      --accent: #58b8b3;
      --accent-soft: #1d3534;
      --active-bg: #3d3316;
      --active-border: #d4a017;
      --dialogue-bg: #18272a;
      --dialogue-bar: #4ba19d;
      --narration-bar: #444d56;
    }
    html[data-font="sm"] { --font-size: 15px; }
    html[data-font="md"] { --font-size: 17px; }
    html[data-font="lg"] { --font-size: 20px; }

    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: "Hiragino Kaku Gothic ProN", "Yu Gothic UI", "Noto Sans JP", sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.85;
      padding-bottom: 110px;
    }
    .topbar {
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      padding: 12px 16px;
    }
    .topbar-inner {
      max-width: 820px;
      margin: 0 auto;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }
    .book-title {
      margin: 0;
      font-size: 18px;
      line-height: 1.35;
      color: var(--text);
    }
    .book-author {
      margin: 2px 0 0;
      font-size: 12px;
      color: var(--muted);
    }
    .toolbar-row {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
    }
    select, button {
      font-family: inherit;
      font-size: 12.5px;
      padding: 5px 9px;
      border: 1px solid var(--border);
      border-radius: 6px;
      background: var(--surface);
      color: var(--text);
      cursor: pointer;
    }
    button.primary {
      background: var(--accent);
      color: #fff;
      border-color: var(--accent);
      font-weight: 600;
    }
    button.active {
      background: var(--accent-soft);
      border-color: var(--accent);
      color: var(--accent);
      font-weight: 600;
    }
    .reader {
      max-width: 820px;
      margin: 16px auto;
      padding: 0 14px;
    }
    .ep-heading {
      margin: 0 0 14px;
      padding-bottom: 8px;
      border-bottom: 1px solid var(--border);
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      flex-wrap: wrap;
      gap: 8px;
    }
    .ep-heading h2 {
      margin: 0;
      font-size: 19px;
    }
    .ep-heading .meta {
      font-size: 12px;
      color: var(--muted);
    }
    .seg-list {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .seg {
      border-left: 3px solid var(--narration-bar);
      background: var(--surface);
      border-radius: 6px;
      padding: 10px 14px;
      cursor: pointer;
      transition: background 0.15s ease, border-color 0.15s ease;
      scroll-margin-top: 24px;
      scroll-margin-bottom: 140px;
    }
    .seg.dialogue {
      border-left-color: var(--dialogue-bar);
      background: var(--dialogue-bg);
    }
    .seg.active {
      background: var(--active-bg);
      border-left-color: var(--active-border);
      box-shadow: 0 0 0 1px var(--active-border);
    }
    .seg-speaker {
      font-size: 11px;
      font-weight: 700;
      color: var(--accent);
      margin-bottom: 3px;
    }
    body.hide-speakers .seg-speaker {
      display: none;
    }
    body.hide-speakers .seg {
      border-left-color: transparent;
      background: transparent;
      padding: 6px 10px;
    }
    body.hide-speakers .seg.active {
      background: var(--active-bg);
      border-left-color: var(--active-border);
    }
    .seg-text {
      font-size: var(--font-size);
      white-space: pre-wrap;
    }
    .ep-nav-bottom {
      margin-top: 20px;
      display: flex;
      justify-content: space-between;
      gap: 10px;
    }
    .player-dock {
      position: fixed;
      left: 0;
      right: 0;
      bottom: 0;
      z-index: 30;
      background: var(--surface);
      border-top: 1px solid var(--border);
      box-shadow: 0 -4px 16px rgba(0, 0, 0, 0.08);
      padding: 8px 14px 10px;
    }
    .dock-inner {
      max-width: 820px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .seek-row {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 11px;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
    }
    .seek-row input[type="range"] {
      flex: 1;
      accent-color: var(--accent);
      cursor: pointer;
    }
    .dock-controls {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .dock-group {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .sleep-badge {
      font-size: 11px;
      color: var(--accent);
      font-weight: 600;
    }
    .toast {
      position: fixed;
      right: 14px;
      bottom: 112px;
      z-index: 40;
      background: #1f2328;
      color: #fff;
      padding: 8px 12px;
      border-radius: 8px;
      font-size: 12.5px;
      display: none;
    }
    .toast.visible { display: block; }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="topbar-inner">
      <div>
        <h1 class="book-title">${safeTitle}</h1>
        <p class="book-author">${safeAuthor}</p>
      </div>
      <div class="toolbar-row">
        <select id="epSelect" aria-label="エピソード選択" style="max-width:220px;"></select>
        <button id="toggleSpeakerBtn" type="button" class="active" title="話者名表示のオン／オフ">話者名: ON</button>
        <select id="themeSelect" aria-label="カラーテーマ">
          <option value="light">ライト</option>
          <option value="sepia">セピア</option>
          <option value="dark">ダーク</option>
        </select>
        <select id="fontSelect" aria-label="文字サイズ">
          <option value="sm">文字 小</option>
          <option value="md" selected>文字 中</option>
          <option value="lg">文字 大</option>
        </select>
      </div>
    </div>
  </header>

  <main class="reader">
    <div class="ep-heading">
      <h2 id="epTitle"></h2>
      <span id="epMeta" class="meta"></span>
    </div>
    <div id="segList" class="seg-list"></div>
    <div class="ep-nav-bottom">
      <button id="prevEpBtn" type="button">← 前の話</button>
      <button id="nextEpBtn" type="button">次の話 →</button>
    </div>
  </main>

  <div class="player-dock">
    <div class="dock-inner">
      <div class="seek-row">
        <span id="curTime">00:00</span>
        <input id="seekBar" type="range" min="0" max="100" step="0.1" value="0" aria-label="シークバー" />
        <span id="durTime">00:00</span>
      </div>
      <div class="dock-controls">
        <div class="dock-group">
          <button id="playPauseBtn" class="primary" type="button">再生</button>
          <button id="stopBtn" type="button">停止</button>
          <select id="rateSelect" aria-label="再生速度">
            <option value="0.75">0.75x</option>
            <option value="0.85">0.85x</option>
            <option value="1" selected>1.0x</option>
            <option value="1.15">1.15x</option>
            <option value="1.3">1.3x</option>
            <option value="1.5">1.5x</option>
            <option value="1.75">1.75x</option>
            <option value="2">2.0x</option>
          </select>
        </div>
        <div class="dock-group">
          <label style="font-size:12px; display:inline-flex; align-items:center; gap:4px;">
            <input id="autoScrollChk" type="checkbox" checked />
            追従
          </label>
          <label style="font-size:12px; display:inline-flex; align-items:center; gap:4px;">
            <input id="autoNextChk" type="checkbox" checked />
            連続再生
          </label>
          <select id="sleepSelect" aria-label="スリープタイマー">
            <option value="off">タイマー: なし</option>
            <option value="ep_end">この話の終わり</option>
            <option value="15">15分後停止</option>
            <option value="30">30分後停止</option>
            <option value="60">60分後停止</option>
          </select>
          <span id="sleepBadge" class="sleep-badge"></span>
        </div>
      </div>
    </div>
  </div>

  <div id="toast" class="toast"></div>
  <audio id="audio" preload="auto"></audio>

  <script id="bookData" type="application/json">${embeddedJson}</script>
  <script>
    (function () {
      const BOOK = JSON.parse(document.getElementById("bookData").textContent);
      const STORAGE_KEY = "novelTts.standalone." + (BOOK.workKey || "book");

      const els = {
        epSelect: document.getElementById("epSelect"),
        epTitle: document.getElementById("epTitle"),
        epMeta: document.getElementById("epMeta"),
        segList: document.getElementById("segList"),
        prevEpBtn: document.getElementById("prevEpBtn"),
        nextEpBtn: document.getElementById("nextEpBtn"),
        toggleSpeakerBtn: document.getElementById("toggleSpeakerBtn"),
        themeSelect: document.getElementById("themeSelect"),
        fontSelect: document.getElementById("fontSelect"),
        playPauseBtn: document.getElementById("playPauseBtn"),
        stopBtn: document.getElementById("stopBtn"),
        rateSelect: document.getElementById("rateSelect"),
        autoScrollChk: document.getElementById("autoScrollChk"),
        autoNextChk: document.getElementById("autoNextChk"),
        sleepSelect: document.getElementById("sleepSelect"),
        sleepBadge: document.getElementById("sleepBadge"),
        curTime: document.getElementById("curTime"),
        durTime: document.getElementById("durTime"),
        seekBar: document.getElementById("seekBar"),
        audio: document.getElementById("audio"),
        toast: document.getElementById("toast"),
      };

      const st = {
        epIndex: 0,
        activeSegIdx: -1,
        showSpeakers: true,
        isSeeking: false,
        sleepMode: "off",
        sleepDeadline: 0,
        sleepTimer: null,
        toastTimer: null,
        lastSavedAt: 0,
        onReadyHandler: null,
        pendingSeekSec: null,
      };

      function showToast(msg) {
        els.toast.textContent = msg;
        els.toast.classList.add("visible");
        clearTimeout(st.toastTimer);
        st.toastTimer = setTimeout(() => els.toast.classList.remove("visible"), 3200);
      }

      function fmtTime(sec) {
        if (!Number.isFinite(sec) || sec < 0) return "00:00";
        const s = Math.floor(sec);
        const h = Math.floor(s / 3600);
        const m = Math.floor((s % 3600) / 60);
        const r = s % 60;
        if (h > 0) return h + ":" + String(m).padStart(2, "0") + ":" + String(r).padStart(2, "0");
        return String(m).padStart(2, "0") + ":" + String(r).padStart(2, "0");
      }

      function escapeHtml(s) {
        return String(s ?? "")
          .replace(/&/g, "&amp;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;")
          .replace(/"/g, "&quot;");
      }

      function loadState() {
        try {
          const raw = localStorage.getItem(STORAGE_KEY);
          return raw ? JSON.parse(raw) : {};
        } catch {
          return {};
        }
      }

      function saveState(force, explicitTimeSec) {
        const now = Date.now();
        if (!force && now - st.lastSavedAt < 1500) return;
        st.lastSavedAt = now;
        const ep = BOOK.episodes[st.epIndex];
        const rawSec =
          typeof explicitTimeSec === "number" && Number.isFinite(explicitTimeSec) && explicitTimeSec >= 0
            ? explicitTimeSec
            : (els.audio.currentTime || 0);
        try {
          localStorage.setItem(
            STORAGE_KEY,
            JSON.stringify({
              episodeId: ep ? ep.episodeId : "",
              timeSec: Number(rawSec.toFixed(2)),
              theme: els.themeSelect.value,
              font: els.fontSelect.value,
              rate: els.rateSelect.value,
              showSpeakers: st.showSpeakers,
              autoScroll: els.autoScrollChk.checked,
              autoNext: els.autoNextChk.checked,
            }),
          );
        } catch {
          // ignore
        }
      }

      function applySpeakerVisibility() {
        document.body.classList.toggle("hide-speakers", !st.showSpeakers);
        els.toggleSpeakerBtn.textContent = st.showSpeakers ? "話者名: ON" : "話者名: OFF";
        els.toggleSpeakerBtn.classList.toggle("active", st.showSpeakers);
      }

      function updateMediaSession() {
        if (!("mediaSession" in navigator)) return;
        const ep = BOOK.episodes[st.epIndex];
        if (!ep) return;
        try {
          navigator.mediaSession.metadata = new MediaMetadata({
            title: ep.title,
            artist: BOOK.author,
            album: BOOK.title,
          });
          navigator.mediaSession.setActionHandler("play", () => els.audio.play());
          navigator.mediaSession.setActionHandler("pause", () => els.audio.pause());
          navigator.mediaSession.setActionHandler("previoustrack", () => {
            if (st.epIndex > 0) loadEpisode(st.epIndex - 1, true, 0);
          });
          navigator.mediaSession.setActionHandler("nexttrack", () => {
            if (st.epIndex < BOOK.episodes.length - 1) loadEpisode(st.epIndex + 1, true, 0);
          });
          navigator.mediaSession.setActionHandler("seekto", (details) => {
            if (typeof details.seekTime === "number" && Number.isFinite(details.seekTime) && details.seekTime >= 0) {
              const maxDur = Number.isFinite(els.audio.duration) ? els.audio.duration : Infinity;
              const clamped = Math.min(details.seekTime, maxDur);
              els.audio.currentTime = clamped;
              highlightSegmentByTimeMs(clamped * 1000);
              saveState(true, clamped);
            }
          });
        } catch {
          // ignore
        }
      }

      function highlightSegmentByTimeMs(ms) {
        const ep = BOOK.episodes[st.epIndex];
        if (!ep || !ep.segments.length) return;
        let found = -1;
        for (let i = 0; i < ep.segments.length; i++) {
          const seg = ep.segments[i];
          if (ms >= seg.startMs && ms < seg.endMs) {
            found = i;
            break;
          }
          if (ms >= seg.startMs) found = i;
        }
        if (found === st.activeSegIdx) return;
        const prevEl = st.activeSegIdx >= 0 ? els.segList.children[st.activeSegIdx] : null;
        if (prevEl) prevEl.classList.remove("active");
        st.activeSegIdx = found;
        const curEl = found >= 0 ? els.segList.children[found] : null;
        if (curEl) {
          curEl.classList.add("active");
          if (els.autoScrollChk.checked && !els.audio.paused) {
            curEl.scrollIntoView({ behavior: "smooth", block: "center" });
          }
        }
      }

      function loadEpisode(index, autoPlay, seekSec) {
        if (index < 0 || index >= BOOK.episodes.length) return;
        st.epIndex = index;
        st.activeSegIdx = -1;
        const ep = BOOK.episodes[index];
        els.epSelect.value = String(index);
        els.epTitle.textContent = ep.title;
        els.epMeta.textContent = (index + 1) + " / " + BOOK.episodes.length + " 話 · " + fmtTime(ep.durationSec);
        els.prevEpBtn.disabled = index <= 0;
        els.nextEpBtn.disabled = index >= BOOK.episodes.length - 1;

        els.segList.innerHTML = ep.segments
          .map((seg, i) => {
            const cls = seg.type === "dialogue" ? "seg dialogue" : "seg narration";
            return (
              '<div class="' + cls + '" data-idx="' + i + '">' +
              '<div class="seg-speaker">' + escapeHtml(seg.speakerName) + "</div>" +
              '<div class="seg-text">' + escapeHtml(seg.displayText) + "</div>" +
              "</div>"
            );
          })
          .join("");

        els.audio.src = ep.audioSrc;
        els.audio.playbackRate = Number(els.rateSelect.value || "1");
        els.durTime.textContent = fmtTime(ep.durationSec);
        els.seekBar.max = String(ep.durationSec || 100);

        const targetSec = typeof seekSec === "number" && Number.isFinite(seekSec) && seekSec > 0 ? seekSec : 0;
        if (st.onReadyHandler) {
          els.audio.removeEventListener("loadedmetadata", st.onReadyHandler);
          st.onReadyHandler = null;
        }
        st.pendingSeekSec = null;
        const onReady = () => {
          if (st.onReadyHandler === onReady) {
            st.onReadyHandler = null;
          }
          els.audio.removeEventListener("loadedmetadata", onReady);
          if (Number.isFinite(els.audio.duration) && els.audio.duration > 0) {
            els.seekBar.max = String(els.audio.duration);
            els.durTime.textContent = fmtTime(els.audio.duration);
          }
          const desiredSec = st.pendingSeekSec !== null ? st.pendingSeekSec : targetSec;
          st.pendingSeekSec = null;
          if (desiredSec > 0 && desiredSec < (els.audio.duration || ep.durationSec)) {
            els.audio.currentTime = desiredSec;
            els.seekBar.value = String(desiredSec);
            els.curTime.textContent = fmtTime(desiredSec);
            highlightSegmentByTimeMs(desiredSec * 1000);
            saveState(true, desiredSec);
          } else {
            els.seekBar.value = "0";
            els.curTime.textContent = "00:00";
            highlightSegmentByTimeMs(0);
            saveState(true, 0);
          }
          if (autoPlay) {
            els.audio.playbackRate = Number(els.rateSelect.value || "1");
            els.audio.play().catch(() => {});
          }
        };
        st.onReadyHandler = onReady;
        els.audio.addEventListener("loadedmetadata", onReady);
        els.audio.load();
        updateMediaSession();
        saveState(true, targetSec);
      }

      function clearSleepTimer() {
        clearInterval(st.sleepTimer);
        st.sleepTimer = null;
        st.sleepDeadline = 0;
        els.sleepBadge.textContent = "";
      }

      function applySleepSetting(mode) {
        clearSleepTimer();
        st.sleepMode = mode;
        if (mode === "off") return;
        if (mode === "ep_end") {
          els.sleepBadge.textContent = "話末停止";
          return;
        }
        const mins = Number(mode);
        if (!Number.isFinite(mins) || mins <= 0) return;
        st.sleepDeadline = Date.now() + mins * 60 * 1000;
        const tick = () => {
          const leftMs = st.sleepDeadline - Date.now();
          if (leftMs <= 0) {
            els.audio.pause();
            clearSleepTimer();
            els.sleepSelect.value = "off";
            st.sleepMode = "off";
            showToast("スリープタイマーで再生を停止しました");
            return;
          }
          const leftMin = Math.ceil(leftMs / 60000);
          els.sleepBadge.textContent = "残" + leftMin + "分";
        };
        tick();
        st.sleepTimer = setInterval(tick, 10000);
      }

      // 初期オプション構築
      els.epSelect.innerHTML = BOOK.episodes
        .map((ep, i) => '<option value="' + i + '">' + escapeHtml(ep.title) + "</option>")
        .join("");

      const saved = loadState();
      if (saved.theme && [...els.themeSelect.options].some((o) => o.value === String(saved.theme))) {
        els.themeSelect.value = String(saved.theme);
        document.documentElement.setAttribute("data-theme", String(saved.theme));
      }
      if (saved.font && [...els.fontSelect.options].some((o) => o.value === String(saved.font))) {
        els.fontSelect.value = String(saved.font);
        document.documentElement.setAttribute("data-font", String(saved.font));
      }
      if (saved.rate && [...els.rateSelect.options].some((o) => o.value === String(saved.rate))) {
        els.rateSelect.value = String(saved.rate);
      }
      if (typeof saved.showSpeakers === "boolean") st.showSpeakers = saved.showSpeakers;
      if (typeof saved.autoScroll === "boolean") els.autoScrollChk.checked = saved.autoScroll;
      if (typeof saved.autoNext === "boolean") els.autoNextChk.checked = saved.autoNext;
      applySpeakerVisibility();

      // イベント登録
      els.epSelect.addEventListener("change", () => {
        loadEpisode(Number(els.epSelect.value), !els.audio.paused, 0);
      });
      els.prevEpBtn.addEventListener("click", () => {
        if (st.epIndex > 0) loadEpisode(st.epIndex - 1, !els.audio.paused, 0);
      });
      els.nextEpBtn.addEventListener("click", () => {
        if (st.epIndex < BOOK.episodes.length - 1) loadEpisode(st.epIndex + 1, !els.audio.paused, 0);
      });
      els.toggleSpeakerBtn.addEventListener("click", () => {
        st.showSpeakers = !st.showSpeakers;
        applySpeakerVisibility();
        saveState(true);
      });
      els.themeSelect.addEventListener("change", () => {
        document.documentElement.setAttribute("data-theme", els.themeSelect.value);
        saveState(true);
      });
      els.fontSelect.addEventListener("change", () => {
        document.documentElement.setAttribute("data-font", els.fontSelect.value);
        saveState(true);
      });
      els.rateSelect.addEventListener("change", () => {
        els.audio.playbackRate = Number(els.rateSelect.value || "1");
        saveState(true);
      });
      els.autoScrollChk.addEventListener("change", () => saveState(true));
      els.autoNextChk.addEventListener("change", () => saveState(true));
      els.sleepSelect.addEventListener("change", () => applySleepSetting(els.sleepSelect.value));

      els.segList.addEventListener("click", (e) => {
        const card = e.target.closest(".seg");
        if (!card) return;
        const idx = Number(card.dataset.idx);
        const ep = BOOK.episodes[st.epIndex];
        const seg = ep && ep.segments[idx];
        if (!seg) return;
        const sec = seg.startMs / 1000;
        if (els.audio.readyState === 0) {
          st.pendingSeekSec = sec;
        } else {
          els.audio.currentTime = sec;
        }
        els.audio.playbackRate = Number(els.rateSelect.value || "1");
        els.audio.play().catch(() => {});
        highlightSegmentByTimeMs(seg.startMs);
        saveState(true, sec);
      });

      els.playPauseBtn.addEventListener("click", () => {
        if (els.audio.paused) {
          els.audio.playbackRate = Number(els.rateSelect.value || "1");
          els.audio.play().catch(() => {});
        } else {
          els.audio.pause();
        }
      });
      els.stopBtn.addEventListener("click", () => {
        els.audio.pause();
        els.audio.currentTime = 0;
        els.seekBar.value = "0";
        els.curTime.textContent = "00:00";
        highlightSegmentByTimeMs(0);
        saveState(true);
      });

      els.seekBar.addEventListener("input", () => {
        st.isSeeking = true;
        els.curTime.textContent = fmtTime(Number(els.seekBar.value));
      });
      const finishSeek = () => {
        if (!st.isSeeking) return;
        st.isSeeking = false;
        const t = Number(els.seekBar.value);
        if (Number.isFinite(t) && t >= 0) {
          els.audio.currentTime = t;
          highlightSegmentByTimeMs(t * 1000);
          saveState(true, t);
        }
      };
      els.seekBar.addEventListener("change", finishSeek);
      els.seekBar.addEventListener("pointerup", finishSeek);
      els.seekBar.addEventListener("touchend", finishSeek);
      els.seekBar.addEventListener("blur", finishSeek);

      els.audio.addEventListener("play", () => {
        els.playPauseBtn.textContent = "一時停止";
        if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "playing";
      });
      els.audio.addEventListener("pause", () => {
        els.playPauseBtn.textContent = "再生";
        if ("mediaSession" in navigator) navigator.mediaSession.playbackState = "paused";
        saveState(true);
      });
      els.audio.addEventListener("timeupdate", () => {
        const cur = els.audio.currentTime || 0;
        if (!st.isSeeking) {
          els.seekBar.value = String(cur);
          els.curTime.textContent = fmtTime(cur);
        }
        highlightSegmentByTimeMs(cur * 1000);
        saveState(false);
      });
      els.audio.addEventListener("ended", () => {
        if (st.sleepMode === "ep_end") {
          clearSleepTimer();
          els.sleepSelect.value = "off";
          st.sleepMode = "off";
          showToast("この話の終わりで停止しました");
          return;
        }
        if (els.autoNextChk.checked && st.epIndex < BOOK.episodes.length - 1) {
          loadEpisode(st.epIndex + 1, true, 0);
        }
      });

      // しおりから初期エピソード復元
      let startIdx = 0;
      let startSec = 0;
      if (saved.episodeId) {
        const found = BOOK.episodes.findIndex((e) => e.episodeId === saved.episodeId);
        if (found >= 0) {
          startIdx = found;
          startSec = Number(saved.timeSec || 0);
        }
      }
      if (BOOK.episodes.length > 0) {
        loadEpisode(startIdx, false, startSec);
        if (startIdx > 0 || startSec > 5) {
          showToast("しおりから再開: " + BOOK.episodes[startIdx].title + " (" + fmtTime(startSec) + ")");
        }
      }
    })();
  </script>
</body>
</html>
`;
}
