/* ============================================================================
 * XtraClean — background service worker
 *
 * Pure scheduler & badge coordinator. Owns no user data and talks to no server:
 *   1. Keeps a 6h alarm so Auto-Clean rules get a chance to run.
 *   2. Nudges an open x.com tab (or records a pending flag if none are ready).
 *   3. Surfaces desktop notifications when jobs finish and live toolbar badge
 *      counts while a deletion job is running or rate-limited.
 * ========================================================================== */

const SETTINGS_KEY = 'xtraclean_settings_v1';
const ALARM = 'xtraclean-autoclean';

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM, { periodInMinutes: 360, delayInMinutes: 1 });
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(ALARM, { periodInMinutes: 360, delayInMinutes: 1 });
});

chrome.alarms.onAlarm.addListener(async (a) => {
  if (a.name !== ALARM) return;
  const data = await chrome.storage.local.get(SETTINGS_KEY);
  const s = data[SETTINGS_KEY];
  if (!s || !s.autoClean || !s.autoClean.enabled) return;
  await nudgeOpenTab();
});

async function nudgeOpenTab() {
  const tabs = await chrome.tabs.query({ url: ['https://x.com/*', 'https://twitter.com/*'] });
  let delivered = false;
  for (const t of tabs) {
    try {
      await chrome.tabs.sendMessage(t.id, { type: 'XC_AUTOCLEAN_RUN', source: 'alarm' });
      delivered = true;
      break;
    } catch (e) { /* tab discarded or not ready; try next */ }
  }
  if (!delivered) {
    await chrome.storage.local.set({ xtraclean_autoclean_pending: true });
  }
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === 'XC_NOTIFY') {
    try {
      chrome.notifications.create({
        type: 'basic',
        iconUrl: chrome.runtime.getURL('icons/icon128.png'),
        title: msg.title || 'XtraClean',
        message: msg.message || '',
        priority: 1,
      });
    } catch (e) {}
  }
  if (msg?.type === 'XC_BADGE' && chrome.action && chrome.action.setBadgeText) {
    try {
      const tabId = sender?.tab?.id;
      const text = String(msg.text || '').slice(0, 4);
      chrome.action.setBadgeText(tabId != null ? { text, tabId } : { text });
      if (msg.color && chrome.action.setBadgeBackgroundColor) {
        chrome.action.setBadgeBackgroundColor(
          tabId != null ? { color: msg.color, tabId } : { color: msg.color }
        );
      }
    } catch (e) {}
  }
});
