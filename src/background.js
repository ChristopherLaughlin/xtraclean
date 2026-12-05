/* ============================================================================
 * XtraClean — background service worker
 *
 * Pure scheduler & badge coordinator. Owns no user data and talks to no server:
 *   1. Keeps a 6h alarm so Auto-Clean rules get a chance to run.
 *   2. Nudges an eligible open x.com tab (or records a pending flag if none are ready).
 *   3. Surfaces desktop notifications when jobs finish and live toolbar badge
 *      counts while a deletion job is running or rate-limited.
 * ========================================================================== */

const SETTINGS_KEY = 'xtraclean_settings_v1';
const ALARM = 'xtraclean-autoclean';

function safeCall(fn) {
  try {
    const p = fn();
    if (p && typeof p.catch === 'function') p.catch(() => {});
  } catch (e) {}
}

chrome.runtime.onInstalled.addListener(() => {
  safeCall(() => chrome.alarms.create(ALARM, { periodInMinutes: 360, delayInMinutes: 1 }));
});
chrome.runtime.onStartup.addListener(() => {
  safeCall(() => chrome.alarms.create(ALARM, { periodInMinutes: 360, delayInMinutes: 1 }));
});

chrome.alarms.onAlarm.addListener(async (a) => {
  if (!a || a.name !== ALARM) return;
  try {
    const data = await chrome.storage.local.get(SETTINGS_KEY);
    const s = data && data[SETTINGS_KEY];
    if (!s || !s.autoClean || !s.autoClean.enabled) return;
    await nudgeOpenTab();
  } catch (e) {}
});

async function nudgeOpenTab() {
  const tabs = await chrome.tabs.query({ url: ['https://x.com/*', 'https://twitter.com/*'] });
  let delivered = false;
  for (const t of tabs) {
    try {
      const res = await chrome.tabs.sendMessage(t.id, { type: 'XC_AUTOCLEAN_RUN', source: 'alarm' });
      if (res && (res.ran || res.handled)) {
        delivered = true;
        break;
      }
    } catch (e) { /* tab discarded or not ready; try next */ }
  }
  if (!delivered) {
    try {
      await chrome.storage.local.set({ xtraclean_autoclean_pending: true });
    } catch (e) {}
  }
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === 'XC_NOTIFY' && chrome.notifications && chrome.notifications.create) {
    safeCall(() =>
      chrome.notifications.create({
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: msg.title || 'XtraClean',
        message: msg.message || '',
        priority: 1,
      })
    );
  }
  if (msg?.type === 'XC_BADGE' && chrome.action && chrome.action.setBadgeText) {
    const tabId = sender?.tab?.id;
    const text = String(msg.text || '').slice(0, 4);
    safeCall(() => chrome.action.setBadgeText(tabId != null ? { text, tabId } : { text }));
    if (msg.color && chrome.action.setBadgeBackgroundColor) {
      safeCall(() =>
        chrome.action.setBadgeBackgroundColor(
          tabId != null ? { color: msg.color, tabId } : { color: msg.color }
        )
      );
    }
  }
});
