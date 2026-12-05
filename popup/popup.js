// Popup v3.0: status dashboard + one-click guided goal launcher.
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

function openOnTab(tab, goalId = null) {
  chrome.tabs.sendMessage(tab.id, { type: 'XC_OPEN_PANEL', goal: goalId }, () => {
    if (chrome.runtime.lastError) {
      const payload = { xc_open_on_load: true };
      if (goalId) payload.xc_pending_goal = goalId;
      chrome.storage.local.set(payload, () => {
        chrome.tabs.reload(tab.id);
        window.close();
      });
    } else {
      window.close();
    }
  });
}

function focusAndOpen(tab, goalId = null) {
  if (tab.windowId != null && chrome.windows && chrome.windows.update) {
    chrome.windows.update(tab.windowId, { focused: true }, () => {
      chrome.tabs.update(tab.id, { active: true }, () => openOnTab(tab, goalId));
    });
  } else {
    chrome.tabs.update(tab.id, { active: true }, () => openOnTab(tab, goalId));
  }
}

chrome.storage.local.get(['xtraclean_settings_v1', 'xtraclean_state_v2', 'xtraclean_deleted_v1'], (data) => {
  const s = data && data.xtraclean_settings_v1;
  if (s && s.autoClean && s.autoClean.enabled && acStateEl) {
    acStateEl.innerHTML = `<span class="dot on"></span>On (${s.autoClean.maxAgeDays || 30}d)`;
  }
  const delStr = data && data.xtraclean_deleted_v1;
  const delCount = typeof delStr === 'string' && delStr ? delStr.split('\n').filter(Boolean).length : 0;
  if (delCountEl) delCountEl.textContent = delCount.toLocaleString() + (delCount === 1 ? ' item' : ' items');

  const st = data && data.xtraclean_state_v2;
  if (st && st.queue && st.queue.length && (st.status === 'running' || st.status === 'paused') && jobBanner) {
    jobBanner.textContent = `⏸ Saved job: ${st.queue.length.toLocaleString()} item(s) left — click Open XtraClean to resume.`;
    jobBanner.classList.add('show');
  }
});

let targetXTab = null;

chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
  const active = tabs[0];
  if (active && isX(active.url)) {
    targetXTab = active;
    btn.textContent = 'Open XtraClean';
    btn.onclick = () => openOnTab(active);
    return;
  }
  chrome.tabs.query({ url: ['https://x.com/*', 'https://twitter.com/*'] }, (xs) => {
    if (xs && xs.length) {
      targetXTab = xs[0];
      btn.textContent = 'Open XtraClean on X';
      btn.onclick = () => focusAndOpen(xs[0]);
    } else {
      btn.textContent = 'Open X & Start Cleaning';
      how.innerHTML = 'Opens <b>x.com</b> and launches the guided 3-step panel automatically.';
      btn.onclick = () => {
        chrome.storage.local.set({ xc_open_on_load: true }, () => {
          chrome.tabs.create({ url: 'https://x.com/home' });
          window.close();
        });
      };
    }
  });
});

if (quickRow) {
  quickRow.querySelectorAll('button[data-goal]').forEach((b) => {
    b.onclick = () => {
      const goal = b.dataset.goal;
      if (targetXTab) {
        focusAndOpen(targetXTab, goal);
      } else {
        chrome.storage.local.set({ xc_open_on_load: true, xc_pending_goal: goal }, () => {
          chrome.tabs.create({ url: 'https://x.com/home' });
          window.close();
        });
      }
    };
  });
}
