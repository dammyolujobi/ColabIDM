const LOCAL_APP_URL = 'http://127.0.0.1:8765';

const el = {
  openDashboardBtn: document.getElementById('openDashboardBtn'),
  wakeColabBtn: document.getElementById('wakeColabBtn'),
  appStatus: document.getElementById('appStatus'),
  colabStatus: document.getElementById('colabStatus'),
  offlineNotice: document.getElementById('offlineNotice'),
  presetSelect: document.getElementById('presetSelect'),
  filenameInput: document.getElementById('filenameInput'),
  interceptToggle: document.getElementById('interceptToggle'),
  interceptMinSelect: document.getElementById('interceptMinSelect'),
  capturePageBtn: document.getElementById('capturePageBtn'),
  feedback: document.getElementById('feedback'),
  detectedCount: document.getElementById('detectedCount'),
  videoList: document.getElementById('videoList'),
};

let activeTab = null;
let appOnline = false;
let colabNotebookUrl = 'https://colab.research.google.com';
let detectedItems = [];

function formatSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(2)} GB`;
  if (n >= 1024 ** 2) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showFeedback(text, isError = false) {
  el.feedback.textContent = text;
  el.feedback.className = `feedback ${isError ? 'err' : 'ok'}`;
  el.feedback.hidden = false;
}

function extForKind(kind) {
  const map = { MP4: '.mp4', WEBM: '.webm', MKV: '.mkv', MOV: '.mov' };
  return map[String(kind || '').toUpperCase()] || '.mp4';
}

async function triggerCapture({ url, mode, kind = 'MP4', headers = {}, contentType = '' }) {
  el.feedback.hidden = true;
  const customName = el.filenameInput.value.trim();
  const ext = mode === 'direct' ? extForKind(kind) : '.mp4';
  const filename = customName || (activeTab?.title ? `${activeTab.title}${ext}` : undefined);
  const res = await chrome.runtime.sendMessage({
    type: 'CAPTURE_VIDEO',
    payload: {
      url,
      filename,
      mode,
      presetId: el.presetSelect.value,
      headers,
      contentType,
      cookieUrl: activeTab?.url || url,
    },
  });

  if (res?.ok) {
    showFeedback(`Queued "${res.job.filename}"!`);
  } else {
    showFeedback(res?.error || 'Failed to send to local app', true);
  }
}

function renderVideos() {
  el.detectedCount.textContent = String(detectedItems.length);
  if (detectedItems.length === 0) {
    el.videoList.innerHTML = `<div class="empty">Play a video on this page to detect direct streams, or click <strong>Compress Current Page</strong> above.</div>`;
    return;
  }

  el.videoList.innerHTML = detectedItems.map((item, idx) => {
    const size = formatSize(item.contentLength);
    let label = item.url;
    try {
      const u = new URL(item.url);
      label = `${u.hostname}${u.pathname}`;
    } catch {
      // keep raw
    }
    const directBtn = item.isDirect
      ? `<button class="btn btn-ghost btn-xs" data-idx="${idx}" data-mode="direct" ${appOnline ? '' : 'disabled'}>Direct</button>`
      : '';
    return `
      <div class="video-item">
        <div class="video-top">
          <span class="kind-badge">${escapeHtml(item.kind)}</span>
          <span style="color:#8b9bb4;font-size:11px;">${escapeHtml(size)}</span>
        </div>
        <div class="video-url" title="${escapeHtml(item.url)}">${escapeHtml(label)}</div>
        <div class="video-actions">
          <button class="btn btn-primary btn-xs" data-idx="${idx}" data-mode="colab" ${appOnline ? '' : 'disabled'}>Compress &amp; Download</button>
          ${directBtn}
        </div>
      </div>
    `;
  }).join('');
}

async function init() {
  try {
    const saved = await chrome.storage.local.get(['interceptEnabled', 'interceptMinBytes']);
    const enabled = saved.interceptEnabled === undefined ? true : Boolean(saved.interceptEnabled);
    const minBytes = saved.interceptMinBytes === undefined ? 20971520 : Number(saved.interceptMinBytes);
    el.interceptToggle.checked = enabled;
    el.interceptMinSelect.value = String(minBytes);
    el.interceptMinSelect.disabled = !enabled;
  } catch {
    // Ignore storage error
  }

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTab = tab || null;
  if (activeTab?.title) {
    el.filenameInput.placeholder = `${activeTab.title}.mp4`;
  }

  // Query local app status
  try {
    const res = await fetch(`${LOCAL_APP_URL}/api/status`);
    if (!res.ok) throw new Error('offline');
    const data = await res.json();
    appOnline = true;
    el.appStatus.textContent = 'App Running';
    el.appStatus.className = 'status-pill online';
    el.openDashboardBtn.hidden = false;
    el.offlineNotice.hidden = true;
    el.capturePageBtn.disabled = false;

    el.colabStatus.hidden = false;
    colabNotebookUrl = data.config?.colabNotebookUrl || 'https://colab.research.google.com';
    if (data.colab?.connected) {
      el.colabStatus.textContent = `Colab Connected • ${data.colab.gpu || 'CPU'}`;
      el.colabStatus.className = 'status-pill online';
      el.wakeColabBtn.hidden = !data.config?.colabNotebookUrl;
    } else {
      el.colabStatus.textContent = 'Colab Disconnected';
      el.colabStatus.className = 'status-pill offline';
      el.wakeColabBtn.hidden = false;
    }

    if (data.config?.defaultPreset && data.config.defaultPreset !== 'custom') {
      el.presetSelect.value = data.config.defaultPreset;
    }
  } catch {
    appOnline = false;
    el.appStatus.textContent = 'Offline — run start-colab-idm.bat';
    el.appStatus.className = 'status-pill offline';
    el.offlineNotice.hidden = false;
    el.capturePageBtn.disabled = true;
  }

  // Load detected streams for this tab
  if (activeTab?.id !== undefined) {
    const resp = await chrome.runtime.sendMessage({ type: 'GET_TAB_MEDIA', tabId: activeTab.id });
    detectedItems = resp?.items || [];
  }
  renderVideos();
}

el.openDashboardBtn.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'OPEN_OR_FOCUS_UI' }).catch(() => {});
});

el.interceptToggle.addEventListener('change', () => {
  const enabled = el.interceptToggle.checked;
  el.interceptMinSelect.disabled = !enabled;
  chrome.storage.local.set({ interceptEnabled: enabled }).catch(() => {});
});

el.interceptMinSelect.addEventListener('change', () => {
  const minBytes = Number(el.interceptMinSelect.value) || 0;
  chrome.storage.local.set({ interceptMinBytes: minBytes }).catch(() => {});
});

el.wakeColabBtn.addEventListener('click', () => {
  chrome.tabs.create({ url: colabNotebookUrl });
});

el.capturePageBtn.addEventListener('click', () => {
  if (!activeTab?.url) return;
  triggerCapture({
    url: activeTab.url,
    mode: 'colab',
    headers: { referer: activeTab.url },
  });
});

el.videoList.addEventListener('click', (e) => {
  const btn = e.target.closest('button[data-idx]');
  if (!btn) return;
  const item = detectedItems[Number(btn.dataset.idx)];
  if (!item) return;
  triggerCapture({
    url: item.url,
    mode: btn.dataset.mode,
    kind: item.kind,
    headers: {
      referer: item.referer || activeTab?.url || '',
      user_agent: item.userAgent || '',
    },
    contentType: item.contentType || '',
  });
});

init();
