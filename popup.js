/**
 * =============================================================================
 * ZenTrack – popup.js
 * =============================================================================
 *
 * Runs inside popup.html every time the user clicks the extension icon.
 *
 * Flow:
 *   1. Send "GET_STATE" to background → forces a storage flush so we see
 *      the very latest second counts.
 *   2. Read today's domain map from chrome.storage.local.
 *   3. Sort domains highest→lowest by seconds.
 *   4. Render stat cards, a bar chart, and a per-site list.
 *   5. Start a live 1-second timer showing how long the current domain has
 *      been open since the last flush.
 *
 * All DOM manipulation uses vanilla JS — no frameworks, no external libs.
 * =============================================================================
 */

"use strict";

// ---------------------------------------------------------------------------
// 1. TIME FORMATTING
// ---------------------------------------------------------------------------

/**
 * Converts a raw second count into a human-readable string.
 *
 * Examples:
 *   formatTime(3661) → "1h 1m 1s"
 *   formatTime(125)  → "2m 5s"
 *   formatTime(45)   → "45s"
 *   formatTime(0)    → "0s"
 *
 * @param {number} totalSeconds
 * @returns {string}
 */
function formatTime(totalSeconds) {
  if (!totalSeconds || totalSeconds < 0) return "0s";

  const hours   = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = Math.floor(totalSeconds % 60);

  if (hours > 0)   return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

/**
 * Shorter format used in the stat card ("1h 1m" instead of "1h 1m 1s").
 * @param {number} totalSeconds
 * @returns {string}
 */
function formatTimeShort(totalSeconds) {
  if (!totalSeconds || totalSeconds < 0) return "0s";

  const hours   = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);

  if (hours > 0)   return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m`;
  return `${Math.floor(totalSeconds)}s`;
}

// ---------------------------------------------------------------------------
// 2. DATE KEY HELPER
// ---------------------------------------------------------------------------

/** Returns today's date string (YYYY-MM-DD) — must match background.js. */
function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// ---------------------------------------------------------------------------
// 3. STORAGE READ
// ---------------------------------------------------------------------------

/**
 * Fetches today's tracking data from chrome.storage.local.
 * @returns {Promise<Object>} Domain map: { "github.com": { seconds, visits, favicon }, … }
 */
function loadTodayData() {
  return new Promise((resolve) => {
    chrome.storage.local.get([todayKey()], (result) => {
      resolve(result[todayKey()] || {});
    });
  });
}

// ---------------------------------------------------------------------------
// 4. BACKGROUND COMMUNICATION
// ---------------------------------------------------------------------------

/**
 * Sends a message to the background service worker.
 * Returns null if the background is not available (e.g. first install edge-case).
 * @param {Object} msg
 * @returns {Promise<any>}
 */
function sendToBackground(msg) {
  return new Promise((resolve) => {
    try {
      chrome.runtime.sendMessage(msg, (response) => {
        if (chrome.runtime.lastError) {
          resolve(null);
        } else {
          resolve(response);
        }
      });
    } catch {
      resolve(null);
    }
  });
}

// ---------------------------------------------------------------------------
// 5. DOM HELPERS
// ---------------------------------------------------------------------------

/** Shorthand querySelector. */
const $ = (sel) => document.querySelector(sel);

/**
 * Sets the text content of an element by its id.
 * @param {string} id
 * @param {string} text
 */
function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

// ---------------------------------------------------------------------------
// 6. RENDER FUNCTIONS
// ---------------------------------------------------------------------------

/**
 * Renders the three summary stat cards at the top of the popup.
 *
 * @param {Array<[string, Object]>} entries - Sorted [domain, record] pairs.
 */
function renderStatCards(entries) {
  const totalSeconds = entries.reduce((sum, [, r]) => sum + (r.seconds || 0), 0);
  const topEntry     = entries[0];
  const avgSeconds   = entries.length ? Math.round(totalSeconds / entries.length) : 0;

  setText("stat-total",   formatTimeShort(totalSeconds));
  setText("stat-sites",   String(entries.length));
  setText("stat-top",     topEntry ? topEntry[0] : "—");
  setText("stat-avg",     formatTimeShort(avgSeconds));
}

/**
 * Renders the scrollable list of per-domain rows with progress bars.
 *
 * Each row shows:
 *   • Favicon (with fallback letter avatar)
 *   • Domain name
 *   • Visit count
 *   • Formatted time string
 *   • A progress bar proportional to the top site's time
 *
 * @param {Array<[string, Object]>} entries - Sorted [domain, record] pairs.
 */
function renderSiteList(entries) {
  const list = document.getElementById("site-list");
  list.innerHTML = "";

  if (entries.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.innerHTML = `
      <div class="empty-icon">🌿</div>
      <p>No data yet today.<br>Start browsing to track your time.</p>
    `;
    list.appendChild(empty);
    return;
  }

  const maxSeconds = entries[0][1].seconds || 1; // Largest value = 100% bar width.

  entries.forEach(([domain, record], index) => {
    const seconds    = record.seconds || 0;
    const barPercent = Math.max(Math.round((seconds / maxSeconds) * 100), seconds > 0 ? 2 : 0);
    const visits     = record.visits || 0;

    // --- Row container ---
    const row = document.createElement("div");
    row.className = "site-row";
    row.style.animationDelay = `${index * 35}ms`;

    // --- Favicon ---
    const faviconWrap = document.createElement("div");
    faviconWrap.className = "favicon-wrap";

    if (record.favicon) {
      const img = document.createElement("img");
      img.src       = record.favicon;
      img.alt       = domain;
      img.className = "favicon-img";
      img.onerror   = () => {
        img.replaceWith(buildFaviconFallback(domain));
      };
      faviconWrap.appendChild(img);
    } else {
      faviconWrap.appendChild(buildFaviconFallback(domain));
    }

    // --- Site info (domain + progress bar) ---
    const info = document.createElement("div");
    info.className = "site-info";

    const domainEl = document.createElement("div");
    domainEl.className   = "site-domain";
    domainEl.textContent = domain;
    domainEl.title       = domain;

    const barWrap = document.createElement("div");
    barWrap.className = "progress-wrap";

    const bar = document.createElement("div");
    bar.className = "progress-bar";
    bar.style.width = "0%"; // Animated from 0 → real value.

    barWrap.appendChild(bar);
    info.appendChild(domainEl);
    info.appendChild(barWrap);

    // --- Meta (time + visits) ---
    const meta = document.createElement("div");
    meta.className = "site-meta";

    const timeEl = document.createElement("div");
    timeEl.className   = "site-time";
    timeEl.textContent = formatTime(seconds);

    const visitsEl = document.createElement("div");
    visitsEl.className   = "site-visits";
    visitsEl.textContent = `${visits} visit${visits !== 1 ? "s" : ""}`;

    meta.appendChild(timeEl);
    meta.appendChild(visitsEl);

    // --- Assemble ---
    row.appendChild(faviconWrap);
    row.appendChild(info);
    row.appendChild(meta);
    list.appendChild(row);

    // Animate bar fill after the element is in the DOM.
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        bar.style.width = `${barPercent}%`;
      });
    });
  });
}

/**
 * Builds a letter-avatar fallback element when a favicon fails to load.
 * @param {string} domain
 * @returns {HTMLElement}
 */
function buildFaviconFallback(domain) {
  const el = document.createElement("div");
  el.className   = "favicon-fallback";
  el.textContent = (domain?.[0] || "?").toUpperCase();
  return el;
}

/**
 * Renders the "Now Tracking" live section at the top of the popup.
 * @param {Object} bgState - Response from GET_STATE message.
 */
function renderLiveSection(bgState) {
  const section = document.getElementById("now-tracking");
  const domainEl = document.getElementById("now-domain");
  const statusBadge = document.getElementById("status-badge");

  if (!bgState || !bgState.activeDomain) {
    section.style.display  = "none";
    statusBadge.textContent = "Idle";
    statusBadge.className   = "badge badge-idle";
    return;
  }

  section.style.display  = "flex";
  domainEl.textContent   = bgState.activeDomain;

  if (bgState.isTracking) {
    statusBadge.textContent = "● Live";
    statusBadge.className   = "badge badge-live";
  } else {
    statusBadge.textContent = "Paused";
    statusBadge.className   = "badge badge-idle";
  }
}

// ---------------------------------------------------------------------------
// 7. LIVE SESSION TIMER
// ---------------------------------------------------------------------------

let liveTimerInterval = null;
let liveTimerStart    = null;

/**
 * Starts ticking a live "current session" timer in the popup.
 * This shows time elapsed since the last flush, giving a real-time feel.
 *
 * @param {boolean} isTracking - Whether the background is actively tracking.
 */
function startLiveTimer(isTracking) {
  clearInterval(liveTimerInterval);

  const timerEl = document.getElementById("live-timer");
  if (!timerEl) return;

  if (!isTracking) {
    timerEl.textContent = "paused";
    return;
  }

  liveTimerStart = Date.now();

  liveTimerInterval = setInterval(() => {
    const elapsed = Math.floor((Date.now() - liveTimerStart) / 1000);
    timerEl.textContent = formatTime(elapsed);
  }, 1000);
}

// ---------------------------------------------------------------------------
// 8. FOOTER DATE
// ---------------------------------------------------------------------------

function setFooterDate() {
  const el = document.getElementById("footer-date");
  if (!el) return;
  el.textContent = new Date().toLocaleDateString("en-US", {
    weekday: "long",
    month:   "long",
    day:     "numeric",
    year:    "numeric",
  });
}

// ---------------------------------------------------------------------------
// 9. CLEAR DATA HANDLER
// ---------------------------------------------------------------------------

async function handleClearData() {
  const confirmed = confirm(
    "Delete all of today's tracking data?\n\nThis cannot be undone."
  );
  if (!confirmed) return;

  await sendToBackground({ type: "CLEAR_ALL" });

  // Re-render with empty state.
  renderStatCards([]);
  renderSiteList([]);
  document.getElementById("now-tracking").style.display = "none";
}

// ---------------------------------------------------------------------------
// 10. MAIN INIT — runs once when popup.html finishes loading
// ---------------------------------------------------------------------------

document.addEventListener("DOMContentLoaded", async () => {

  setFooterDate();

  // Step 1: Ask the background to flush any pending seconds to storage first.
  //         This ensures the data we read in step 2 includes the last ~5 s.
  const bgState = await sendToBackground({ type: "GET_STATE" });

  // Step 2: Render the live tracking indicator.
  renderLiveSection(bgState);

  // Step 3: Load today's data from storage (background just flushed it).
  const todayData = await loadTodayData();

  // Step 4: Convert the object into a sorted array: highest seconds first.
  const entries = Object.entries(todayData).sort(
    ([, a], [, b]) => (b.seconds || 0) - (a.seconds || 0)
  );

  // Step 5: Render everything.
  renderStatCards(entries);
  renderSiteList(entries);

  // Step 6: Start the live session counter in the popup.
  startLiveTimer(bgState?.isTracking ?? true);

  // Step 7: Wire up the clear-data button.
  document.getElementById("btn-clear")?.addEventListener("click", handleClearData);

  // Step 8: Wire up the "Open full view" button — opens options page.
  document.getElementById("btn-expand")?.addEventListener("click", () => {
    chrome.runtime.openOptionsPage?.();
    window.close();
  });
});
