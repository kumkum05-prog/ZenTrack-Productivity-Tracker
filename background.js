/**
 * =============================================================================
 * ZenTrack – background.js (Service Worker)
 * =============================================================================
 *
 * THE TRACKING ENGINE. This file does four things:
 *
 *   1. WATCHES tabs  — chrome.tabs.onActivated + onUpdated detect every URL change.
 *   2. TRACKS time   — A 1-second setInterval loop increments a counter for the
 *                      active domain. Every 5 seconds that counter is flushed to
 *                      chrome.storage.local (batching writes prevents I/O thrash).
 *   3. DETECTS idle  — chrome.idle.onStateChanged pauses the loop when the user
 *                      walks away, so idle time is never billed to a site.
 *   4. HANDLES focus — chrome.windows.onFocusChanged pauses tracking when the
 *                      browser window itself loses focus entirely.
 *
 * Storage schema (chrome.storage.local):
 * {
 *   "2024-06-15": {
 *     "github.com":  { seconds: 3612, visits: 4, favicon: "https://..." },
 *     "youtube.com": { seconds: 821,  visits: 9, favicon: "https://..." }
 *   },
 *   "2024-06-16": { ... }
 * }
 *
 * =============================================================================
 */

"use strict";

// ---------------------------------------------------------------------------
// 1. CONSTANTS
// ---------------------------------------------------------------------------

/** The storage key for today's data (YYYY-MM-DD, local time). */
function todayKey() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * How many seconds of in-memory accumulation to allow before flushing to
 * storage. Keeping this at 5 means at most 5 seconds of data are lost if the
 * service worker is killed by Chrome between flushes.
 */
const FLUSH_EVERY_SECONDS = 5;

/**
 * Chrome's idle detection threshold (seconds). The user is considered idle
 * after this many seconds of no mouse/keyboard input.
 */
const IDLE_THRESHOLD_SECONDS = 60;

// ---------------------------------------------------------------------------
// 2. IN-MEMORY STATE
// ---------------------------------------------------------------------------

const state = {
  /** Hostname of the page the user is currently on, e.g. "github.com". */
  activeDomain: null,

  /** Favicon data-URL or remote URL for the active domain. */
  activeFavicon: "",

  /** Accumulated seconds for the active domain NOT yet written to storage. */
  pendingSeconds: 0,

  /**
   * Counter used to decide when to flush. Incremented every tick.
   * When it reaches FLUSH_EVERY_SECONDS we write to storage and reset.
   */
  ticksSinceFlush: 0,

  /** When false, the 1-second ticker does nothing (idle / window unfocused). */
  isTracking: true,

  /** Reference to the setInterval timer so we can clear it if needed. */
  intervalId: null,
};

// ---------------------------------------------------------------------------
// 3. DOMAIN / URL HELPERS
// ---------------------------------------------------------------------------

/**
 * Extracts a clean hostname from any URL string.
 * Returns null for chrome://, about:, file://, and other non-web URLs.
 *
 * @param {string} url
 * @returns {string|null}
 */
function extractDomain(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol)) return null;
    // Strip leading "www." so "www.github.com" and "github.com" merge.
    return parsed.hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

/**
 * Builds a Google-hosted favicon URL for any domain.
 * @param {string} domain
 * @returns {string}
 */
function faviconFor(domain) {
  return `https://www.google.com/s2/favicons?domain=${domain}&sz=32`;
}

// ---------------------------------------------------------------------------
// 4. STORAGE HELPERS
// ---------------------------------------------------------------------------

/**
 * Reads today's domain map from chrome.storage.local.
 * @returns {Promise<Object>}
 */
function readToday() {
  return new Promise((resolve) => {
    chrome.storage.local.get([todayKey()], (result) => {
      resolve(result[todayKey()] || {});
    });
  });
}

/**
 * Writes a domain map back to today's key.
 * @param {Object} dayData
 * @returns {Promise<void>}
 */
function writeToday(dayData) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [todayKey()]: dayData }, resolve);
  });
}

/**
 * Flushes state.pendingSeconds into chrome.storage.local for state.activeDomain.
 * Also increments the visit counter if this is the first flush for a new domain
 * (tracked via the `_newVisit` flag set by switchDomain).
 *
 * Called every FLUSH_EVERY_SECONDS ticks, or immediately when the domain changes.
 */
async function flushPending() {
  if (!state.activeDomain || state.pendingSeconds <= 0) return;

  const dayData = await readToday();

  // Initialise the domain record if it doesn't exist yet.
  if (!dayData[state.activeDomain]) {
    dayData[state.activeDomain] = { seconds: 0, visits: 0, favicon: "" };
  }

  const record = dayData[state.activeDomain];
  record.seconds += state.pendingSeconds;

  // Persist favicon if we have one and the record doesn't yet.
  if (state.activeFavicon && !record.favicon) {
    record.favicon = state.activeFavicon;
  }

  // If this is a new visit (domain just switched to this one), bump the counter.
  if (state._newVisit) {
    record.visits += 1;
    state._newVisit = false;
  }

  await writeToday(dayData);

  // Reset in-memory accumulator.
  state.pendingSeconds = 0;
  state.ticksSinceFlush = 0;
}

// ---------------------------------------------------------------------------
// 5. DOMAIN SWITCH
// ---------------------------------------------------------------------------

/**
 * Called whenever the active tab's URL changes.
 * Flushes any pending time for the OLD domain, then starts tracking the new one.
 *
 * @param {string|null} newDomain  - The new hostname (or null for internal pages).
 * @param {string}      faviconUrl - The tab's favicon URL.
 */
async function switchDomain(newDomain, faviconUrl = "") {
  // Flush time accumulated on the outgoing domain.
  await flushPending();

  if (newDomain === state.activeDomain) return; // Nothing changed.

  state.activeDomain  = newDomain;
  state.activeFavicon = faviconUrl || (newDomain ? faviconFor(newDomain) : "");
  state.pendingSeconds  = 0;
  state.ticksSinceFlush = 0;
  state._newVisit       = !!newDomain; // Flag the next flush to bump visits.
}

// ---------------------------------------------------------------------------
// 6. THE 1-SECOND TRACKING LOOP
// ---------------------------------------------------------------------------

/**
 * Core tick — runs every 1 000 ms via setInterval.
 *
 * When tracking is active and a valid domain is set, it:
 *   1. Increments pendingSeconds by 1.
 *   2. Every FLUSH_EVERY_SECONDS ticks, writes the accumulated total to storage.
 */
function tick() {
  if (!state.isTracking || !state.activeDomain) return;

  state.pendingSeconds  += 1;
  state.ticksSinceFlush += 1;

  if (state.ticksSinceFlush >= FLUSH_EVERY_SECONDS) {
    flushPending(); // fire-and-forget; async, safe.
  }
}

/**
 * Starts the interval. Safe to call multiple times — clears any existing timer first.
 */
function startInterval() {
  if (state.intervalId) clearInterval(state.intervalId);
  state.intervalId = setInterval(tick, 1000);
}

// Service workers can be suspended by Chrome and re-activated. Re-start the
// timer every time this script is evaluated (i.e., every time the SW wakes).
startInterval();

// ---------------------------------------------------------------------------
// 7. TAB EVENT LISTENERS
// ---------------------------------------------------------------------------

/**
 * Fires when the user switches to a different tab.
 */
chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    await switchDomain(extractDomain(tab.url), tab.favIconUrl);
  } catch (err) {
    // Tab may have been closed before we could query it — safe to ignore.
    console.warn("[ZenTrack] onActivated error:", err.message);
  }
});

/**
 * Fires whenever a tab's URL or load status changes.
 * We only act when the page has fully loaded (status === "complete") and
 * the tab is currently active — otherwise we'd track background tabs.
 */
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  if (changeInfo.status !== "complete" || !tab.active) return;
  await switchDomain(extractDomain(tab.url), tab.favIconUrl);
});

// ---------------------------------------------------------------------------
// 8. IDLE DETECTION
// ---------------------------------------------------------------------------

/**
 * Set the idle detection interval once (60 seconds of inactivity = idle).
 * This persists across service worker suspensions because it's a Chrome API call.
 */
chrome.idle.setDetectionInterval(IDLE_THRESHOLD_SECONDS);

/**
 * Fires when Chrome detects the user has gone idle, locked the screen,
 * or returned to active use.
 *
 *   "active"  → resume tracking
 *   "idle"    → pause; flush pending seconds so no idle time is attributed
 *   "locked"  → same as idle
 */
chrome.idle.onStateChanged.addListener(async (newState) => {
  if (newState === "active") {
    state.isTracking = true;
    console.log("[ZenTrack] User active — tracking resumed.");
  } else {
    // Pause FIRST, then flush so in-flight seconds go to storage.
    state.isTracking = false;
    await flushPending();
    console.log(`[ZenTrack] User ${newState} — tracking paused.`);
  }
});

// ---------------------------------------------------------------------------
// 9. WINDOW FOCUS DETECTION
// ---------------------------------------------------------------------------

/**
 * If the user switches to another application entirely, Chrome fires
 * WINDOW_ID_NONE. We pause tracking just like idle.
 */
chrome.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) {
    state.isTracking = false;
    await flushPending();
    console.log("[ZenTrack] Browser lost focus — tracking paused.");
  } else {
    state.isTracking = true;
    // Re-seed the active domain from the focused window's active tab.
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.url) {
        await switchDomain(extractDomain(tab.url), tab.favIconUrl);
      }
    } catch (err) {
      console.warn("[ZenTrack] Focus re-seed error:", err.message);
    }
    console.log("[ZenTrack] Browser focused — tracking resumed.");
  }
});

// ---------------------------------------------------------------------------
// 10. MESSAGE PASSING (Popup → Background)
// ---------------------------------------------------------------------------

/**
 * The popup sends messages here to get live state without waiting for a flush.
 * We flush immediately before responding so the popup always sees fresh data.
 */
chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    switch (message.type) {

      // Popup opened: flush first, then return active-tab info.
      case "GET_STATE": {
        await flushPending();
        sendResponse({
          activeDomain:  state.activeDomain,
          activeFavicon: state.activeFavicon,
          isTracking:    state.isTracking,
          pendingSeconds: state.pendingSeconds,
        });
        break;
      }

      // Popup requested a full data clear.
      case "CLEAR_ALL": {
        await chrome.storage.local.clear();
        state.pendingSeconds  = 0;
        state.ticksSinceFlush = 0;
        sendResponse({ ok: true });
        break;
      }

      default:
        sendResponse({ error: "Unknown message type: " + message.type });
    }
  })();

  return true; // Keep the message channel open for async sendResponse.
});

// ---------------------------------------------------------------------------
// 11. INSTALLATION HOOK
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(async () => {
  console.log("[ZenTrack] Installed. Seeding active tab…");
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.url) {
      await switchDomain(extractDomain(tab.url), tab.favIconUrl);
    }
  } catch (err) {
    console.warn("[ZenTrack] Install seed error:", err.message);
  }
});
