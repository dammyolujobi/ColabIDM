import {
  classifyMediaCandidate,
  formatNetscapeCookies,
  mergeChromeCookies,
  parseTotalBytesFromHeaders,
  shouldInterceptBrowserDownload,
  upsertTabMedia,
} from './lib/sniffer.js';

const LOCAL_APP_URL = 'http://127.0.0.1:8765';
const DEFAULT_INTERCEPT_ENABLED = true;
const DEFAULT_INTERCEPT_MIN_BYTES = 20 * 1024 * 1024;
const pendingHeaders = new Map();
const tabWriteChains = new Map();

async function getInterceptSettings() {
  try {
    const res = await chrome.storage.local.get(['interceptEnabled', 'interceptMinBytes']);
    return {
      enabled: res.interceptEnabled === undefined ? DEFAULT_INTERCEPT_ENABLED : Boolean(res.interceptEnabled),
      minBytes: res.interceptMinBytes === undefined ? DEFAULT_INTERCEPT_MIN_BYTES : Math.max(0, Number(res.interceptMinBytes) || 0),
    };
  } catch {
    return { enabled: DEFAULT_INTERCEPT_ENABLED, minBytes: DEFAULT_INTERCEPT_MIN_BYTES };
  }
}

async function fetchLocalStatusQuick(timeoutMs = 2000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${LOCAL_APP_URL}/api/status`, { signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function enqueueTabUpdate(tabId, fn) {
  const prev = tabWriteChains.get(tabId) || Promise.resolve();
  const next = prev.then(fn, fn);
  tabWriteChains.set(tabId, next);
  return next;
}

function tabKey(tabId) {
  return `media_tab_${tabId}`;
}

async function getTabMedia(tabId) {
  if (tabId < 0) return [];
  const key = tabKey(tabId);
  const res = await chrome.storage.session.get(key);
  return Array.isArray(res[key]) ? res[key] : [];
}

async function setTabMedia(tabId, items) {
  if (tabId < 0) return;
  const key = tabKey(tabId);
  await chrome.storage.session.set({ [key]: items });
  const text = items.length > 0 ? String(items.length) : '';
  await chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  await chrome.action.setBadgeBackgroundColor({ tabId, color: '#14b8a6' }).catch(() => {});
}

async function clearTabMedia(tabId) {
  if (tabId < 0) return;
  await chrome.storage.session.remove(tabKey(tabId));
  await chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
}

function getHeader(headers, name) {
  const lower = name.toLowerCase();
  const found = (headers || []).find((h) => h.name.toLowerCase() === lower);
  return found ? found.value || '' : '';
}

chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0) return;
    pendingHeaders.set(details.requestId, {
      referer: getHeader(details.requestHeaders, 'referer'),
      userAgent: getHeader(details.requestHeaders, 'user-agent'),
    });
    if (pendingHeaders.size > 500) {
      const oldest = pendingHeaders.keys().next().value;
      pendingHeaders.delete(oldest);
    }
  },
  { urls: ['<all_urls>'] },
  ['requestHeaders', 'extraHeaders'],
);

chrome.webRequest.onHeadersReceived.addListener(
  (details) => {
    if (details.tabId < 0) return;
    const reqMeta = pendingHeaders.get(details.requestId) || {};
    pendingHeaders.delete(details.requestId);

    const contentType = getHeader(details.responseHeaders, 'content-type');
    const contentRange = getHeader(details.responseHeaders, 'content-range');
    const contentLengthHeader = getHeader(details.responseHeaders, 'content-length');
    const totalBytes = parseTotalBytesFromHeaders(contentRange, contentLengthHeader);
    const classified = classifyMediaCandidate({
      url: details.url,
      contentType,
      contentLength: totalBytes,
    });
    if (!classified) return;

    enqueueTabUpdate(details.tabId, async () => {
      const current = await getTabMedia(details.tabId);
      const updated = upsertTabMedia(current, {
        url: details.url,
        kind: classified.kind,
        isDirect: classified.isDirect,
        contentType,
        contentLength: totalBytes,
        referer: reqMeta.referer || '',
        userAgent: reqMeta.userAgent || '',
      });
      await setTabMedia(details.tabId, updated);
    });
  },
  { urls: ['<all_urls>'] },
  ['responseHeaders', 'extraHeaders'],
);

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.url) {
    enqueueTabUpdate(tabId, () => clearTabMedia(tabId));
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  enqueueTabUpdate(tabId, () => clearTabMedia(tabId)).finally(() => {
    tabWriteChains.delete(tabId);
  });
});

async function getCookiesForUrls(urls = []) {
  const uniqueUrls = Array.from(new Set(urls.filter((u) => typeof u === 'string' && /^https?:\/\//i.test(u))));
  const lists = [];
  for (const u of uniqueUrls) {
    try {
      const cookies = await chrome.cookies.getAll({ url: u });
      if (cookies.length > 0) lists.push(cookies);
    } catch {
      // Ignore inaccessible URL
    }
  }
  const merged = mergeChromeCookies(...lists);
  return merged.length > 0 ? formatNetscapeCookies(merged) : null;
}

function notify(title, message) {
  chrome.notifications.create({
    type: 'basic',
    iconUrl: 'icons/icon128.png',
    title,
    message,
  });
}

let openUiPromise = null;

async function openOrFocusDownloadPopup(jobId = '') {
  if (openUiPromise) {
    return openUiPromise;
  }
  openUiPromise = (async () => {
    try {
      const allWins = await chrome.windows.getAll({ populate: true });
      let existingWin = null;
      let existingTab = null;
      for (const w of allWins) {
        const match = (w.tabs || []).find(
          (t) =>
            typeof t.url === 'string' &&
            (t.url.startsWith(LOCAL_APP_URL) || t.url.startsWith('http://localhost:8765')),
        );
        if (match) {
          existingWin = w;
          existingTab = match;
          break;
        }
      }

      if (existingWin?.id !== undefined) {
        if (existingTab?.id !== undefined) {
          await chrome.tabs.update(existingTab.id, { active: true }).catch(() => {});
        }
        await chrome.windows.update(existingWin.id, { focused: true, state: 'normal' }).catch(() => {});
        return;
      }

      const targetUrl = jobId
        ? `${LOCAL_APP_URL}/?view=popup&job=${encodeURIComponent(jobId)}`
        : `${LOCAL_APP_URL}/?view=popup`;
      await chrome.windows.create({
        url: targetUrl,
        type: 'popup',
        width: 560,
        height: 420,
        focused: true,
      });
    } catch {
      // Ignore window creation errors if browser restricts popups
    }
  })().finally(() => {
    openUiPromise = null;
  });
  return openUiPromise;
}

async function sendCaptureToLocalApp({ url, filename, mode = 'colab', presetId, headers = {}, contentType = '', cookieUrl }) {
  const cookies = await getCookiesForUrls([url, cookieUrl]);
  const res = await fetch(`${LOCAL_APP_URL}/api/capture`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url,
      filename,
      mode,
      presetId,
      headers,
      cookies,
      contentType,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Local app returned HTTP ${res.status}`);
  }
  return data.job;
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: 'colabidm-capture',
      title: 'Compress & Download with ColabIDM',
      contexts: ['page', 'link', 'video'],
    });
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== 'colabidm-capture') return;
  const targetUrl = info.srcUrl || info.linkUrl || info.pageUrl || tab?.url;
  if (!targetUrl) return;
  const isLinkOrMedia = Boolean(info.linkUrl || info.srcUrl);

  try {
    const job = await sendCaptureToLocalApp({
      url: targetUrl,
      filename: !isLinkOrMedia && tab?.title ? `${tab.title}.mp4` : undefined,
      mode: 'colab',
      headers: { referer: tab?.url || '' },
      cookieUrl: tab?.url || targetUrl,
    });
    notify('ColabIDM — Queued', `Compressing & downloading "${job.filename}"`);
    await openOrFocusDownloadPopup(job.id);
  } catch (err) {
    notify(
      'ColabIDM — Could Not Queue',
      err.message.includes('fetch') ? 'Local app is offline. Run start-colab-idm.bat first.' : err.message,
    );
  }
});

if (chrome.downloads?.onCreated) {
  chrome.downloads.onCreated.addListener(async (item) => {
    if (!item || item.byExtensionId === chrome.runtime.id) return;
    const targetUrl = item.finalUrl || item.url;
    const { enabled, minBytes } = await getInterceptSettings();
    if (!shouldInterceptBrowserDownload({ url: targetUrl, totalBytes: item.totalBytes, enabled, minBytes })) {
      return;
    }

    // Fail open: never cancel the browser download if local ColabIDM is offline
    const status = await fetchLocalStatusQuick(2000);
    if (!status?.app?.running) {
      return;
    }

    const mode = status.colab?.connected ? 'colab' : 'direct';
    const rawName = item.filename ? item.filename.split(/[/\\]/).pop() : '';

    try {
      const job = await sendCaptureToLocalApp({
        url: targetUrl,
        filename: rawName || undefined,
        mode,
        headers: { referer: item.referrer || '' },
        contentType: item.mime || '',
        cookieUrl: item.referrer || targetUrl,
      });
      await chrome.downloads.cancel(item.id).catch(() => {});
      await chrome.downloads.erase({ id: item.id }).catch(() => {});
      notify(
        'ColabIDM — Download Intercepted',
        mode === 'colab'
          ? `Compressing & downloading "${job.filename}" via Colab`
          : `Accelerating "${job.filename}" (Direct multi-stream)`,
      );
      await openOrFocusDownloadPopup(job.id);
    } catch {
      // Fail open: keep Chrome's normal download running if capture failed
    }
  });
}

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'capture-current-page') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.url || !/^https?:\/\//i.test(tab.url)) return;
  try {
    const job = await sendCaptureToLocalApp({
      url: tab.url,
      filename: tab.title ? `${tab.title}.mp4` : undefined,
      mode: 'colab',
      headers: { referer: tab.url },
      cookieUrl: tab.url,
    });
    notify('ColabIDM — Queued (Alt+Shift+D)', `Compressing & downloading "${job.filename}"`);
    await openOrFocusDownloadPopup(job.id);
  } catch (err) {
    notify(
      'ColabIDM — Could Not Queue',
      err.message.includes('fetch') ? 'Local app is offline. Run start-colab-idm.bat first.' : err.message,
    );
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'GET_TAB_MEDIA') {
    getTabMedia(msg.tabId).then((items) => sendResponse({ items }));
    return true;
  }

  if (msg?.type === 'OPEN_OR_FOCUS_UI') {
    openOrFocusDownloadPopup().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (msg?.type === 'CAPTURE_VIDEO') {
    sendCaptureToLocalApp(msg.payload)
      .then((job) => {
        notify('ColabIDM — Started', `Queued "${job.filename}"`);
        openOrFocusDownloadPopup(job.id);
        sendResponse({ ok: true, job });
      })
      .catch((err) => {
        sendResponse({ ok: false, error: err.message });
      });
    return true;
  }

  return false;
});
