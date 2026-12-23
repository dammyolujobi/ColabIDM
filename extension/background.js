import {
  classifyMediaCandidate,
  formatNetscapeCookies,
  mergeChromeCookies,
  parseTotalBytesFromHeaders,
  upsertTabMedia,
} from './lib/sniffer.js';

const LOCAL_APP_URL = 'http://127.0.0.1:8765';
const pendingHeaders = new Map();
const tabWriteChains = new Map();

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

  try {
    const job = await sendCaptureToLocalApp({
      url: targetUrl,
      filename: tab?.title ? `${tab.title}.mp4` : undefined,
      mode: 'colab',
      headers: { referer: tab?.url || '' },
      cookieUrl: tab?.url || targetUrl,
    });
    notify('ColabIDM — Queued', `Compressing & downloading "${job.filename}"`);
  } catch (err) {
    notify(
      'ColabIDM — Could Not Queue',
      err.message.includes('fetch') ? 'Local app is offline. Run start-colab-idm.bat first.' : err.message,
    );
  }
});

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

  if (msg?.type === 'CAPTURE_VIDEO') {
    sendCaptureToLocalApp(msg.payload)
      .then((job) => {
        notify('ColabIDM — Started', `Queued "${job.filename}"`);
        sendResponse({ ok: true, job });
      })
      .catch((err) => {
        sendResponse({ ok: false, error: err.message });
      });
    return true;
  }

  return false;
});
