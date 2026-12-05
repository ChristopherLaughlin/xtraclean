// Popup v3.1: status dashboard + one-click guided goal launcher.
const btn = document.getElementById('open');
const how = document.getElementById('how');
const verEl = document.getElementById('ver');
const acStateEl = document.getElementById('acState');
const delCountEl = document.getElementById('delCount');
const jobBanner = document.getElementById('jobBanner');
const quickRow = document.getElementById('quickRow');

try {
  const m = chrome.runtime.getManifest();
  if (m && m.version && verEl) verEl.textContent = 'v' + m.version;
} catch (e) {}

const isX = (u) => /^https:\/\/(x|twitter)\.com\//.test(u || '');

function focusTabAndClose(tab) {
  chrome.tabs.update(tab.id, { active: true }, () => {
    if (tab.windowId != null && chrome.windows && chrome.windows.update) {
      chrome.windows.update(tab.windowId, { focused: true }, () => window.close());
    } else {
      window.close();
    }
  });
}

// Always message the tab FIRST (before focusing another Chrome window, which
// immediately closes the extension popup and aborts pending callbacks).
function openOnTab(tab, goalId = null, shouldFocus = false) {
  chrome.tabs.sendMessage(tab.id, { type: 'XC_OPEN_PANEL', goal: goalId }, () => {
    if (chrome.runtime.lastError) {
      const payload = { xc_open_on_load: true };
      if (goalId) payload.xc_pending_goal = goalId;
      chrome.storage.local.set(payload, () => {
        chrome.tabs.reload(tab.id, () => {
          if (shouldFocus) focusTabAndClose(tab);
          else window.close();
        });
      });
    } else if (shouldFocus) {
      focusTabAndClose(tab);
    } else {
      window.close();
    }
  });
}

chrome.storage.local.get(['xtraclean_settings_v1', 'xtraclean_state_v2', 'xtraclean_deleted_v1'], (data) => {
  const s = data && data.xtraclean_settings_v1;
  if (s && s.autoClean && s.autoClean.enabled && acStateEl) {
    const days = parseInt(s.autoClean.maxAgeDays, 10) || 30;
    acStateEl.textContent = '';
    const dot = document.createElement('span');
    dot.className = 'dot on';
    acStateEl.appendChild(dot);
    acStateEl.appendChild(document.createTextNode(`On (${days}d)`));
  }
  const delStr = data && data.xtraclean_deleted_v1;
  const delCount = typeof delStr === 'string' && delStr ? delStr.split('\n').filter(Boolean).length : 0;
  if (delCountEl) delCountEl.textContent = delCount.toLocaleString() + (delCount === 1 ? ' item' : ' items');

  const st = data && data.xtraclean_state_v2;
  if (st && st.queue && st.queue.length && (st.status === 'running' || st.status === 'paused') && jobBanner) {
    const label = st.status === 'running' ? '⚡ Active job' : '⏸ Paused job';
    jobBanner.textContent = `${label}: ${st.queue.length.toLocaleString()} item(s) left — click Open XtraClean to view.`;
    jobBanner.classList.add('show');
  }
});

const targetTabPromise = new Promise((resolve) => {
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    const active = tabs && tabs[0];
    if (active && isX(active.url)) {
      resolve({ tab: active, inCurrentWindow: true });
      return;
    }
    chrome.tabs.query({ url: ['https://x.com/*', 'https://twitter.com/*'] }, (xs) => {
      if (xs && xs.length) resolve({ tab: xs[0], inCurrentWindow: false });
      else resolve({ tab: null, inCurrentWindow: false });
    });
  });
});

targetTabPromise.then(({ tab, inCurrentWindow }) => {
  if (tab && inCurrentWindow) {
    btn.textContent = 'Open XtraClean';
    btn.onclick = () => openOnTab(tab, null, false);
  } else if (tab) {
    btn.textContent = 'Open XtraClean on X';
    btn.onclick = () => openOnTab(tab, null, true);
  } else {
    btn.textContent = 'Open X & Start Cleaning';
    how.textContent = 'Opens x.com and launches the guided 3-step panel automatically.';
    btn.onclick = () => {
      chrome.storage.local.set({ xc_open_on_load: true }, () => {
        chrome.tabs.create({ url: 'https://x.com/home' }, () => window.close());
      });
    };
  }
});

if (quickRow) {
  quickRow.querySelectorAll('button[data-goal]').forEach((b) => {
    b.onclick = async () => {
      const goal = b.dataset.goal;
      const { tab, inCurrentWindow } = await targetTabPromise;
      if (tab) {
        openOnTab(tab, goal, !inCurrentWindow);
      } else {
        chrome.storage.local.set({ xc_open_on_load: true, xc_pending_goal: goal }, () => {
          chrome.tabs.create({ url: 'https://x.com/home' }, () => window.close());
        });
      }
    };
  });
}
