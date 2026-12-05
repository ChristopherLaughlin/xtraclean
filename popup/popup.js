// Popup v2.0: live status dashboard + one-click panel launcher & quick navigation.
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

function openOnTab(tab, navTarget = null) {
  chrome.tabs.sendMessage(tab.id, { type: 'XC_OPEN_PANEL', nav: navTarget }, () => {
    if (chrome.runtime.lastError) {
      chrome.storage.local.set({ xc_open_on_load: true }, () => {
        chrome.tabs.reload(tab.id);
        window.close();
      });
    } else {
      window.close();
    }
  });
}

function focusAndOpen(tab, navTarget = null) {
  if (tab.windowId != null && chrome.windows && chrome.windows.update) {
    chrome.windows.update(tab.windowId, { focused: true }, () => {
      chrome.tabs.update(tab.id, { active: true }, () => openOnTab(tab, navTarget));
    });
  } else {
    chrome.tabs.update(tab.id, { active: true }, () => openOnTab(tab, navTarget));
  }
}

// Hydrate live status from chrome.storage.local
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
    jobBanner.textContent = `⏸ Saved job: ${st.queue.length.toLocaleString()} item(s) remaining — open XtraClean to resume.`;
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
      btn.textContent = 'Open X to get started';
      how.innerHTML = 'You need to be on <b>x.com</b>. This opens it for you and launches XtraClean automatically.';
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
  quickRow.querySelectorAll('button[data-nav]').forEach((b) => {
    b.onclick = () => {
      const nav = b.dataset.nav;
      if (targetXTab) {
        focusAndOpen(targetXTab, nav);
      } else {
        chrome.storage.local.set({ xc_open_on_load: true }, () => {
          chrome.tabs.create({ url: 'https://x.com/home' });
          window.close();
        });
      }
    };
  });
}
