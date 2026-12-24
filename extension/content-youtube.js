(() => {
  if (window.__colabidmYtHoverLoaded) return;
  window.__colabidmYtHoverLoaded = true;

  const VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;
  const YT_HOST_RE = /(^|\.)youtube\.com$/i;

  function parseYtVideo(href) {
    if (!href) return null;
    let parsed;
    try {
      parsed = new URL(href, window.location.origin);
    } catch {
      return null;
    }
    if (!YT_HOST_RE.test(parsed.hostname)) return null;

    if (parsed.pathname === '/watch') {
      const v = parsed.searchParams.get('v') || '';
      if (VIDEO_ID_RE.test(v)) {
        return { videoId: v, url: `https://www.youtube.com/watch?v=${v}` };
      }
    } else if (parsed.pathname.startsWith('/shorts/')) {
      const seg = parsed.pathname.slice('/shorts/'.length).split('/')[0] || '';
      if (VIDEO_ID_RE.test(seg)) {
        return { videoId: seg, url: `https://www.youtube.com/shorts/${seg}` };
      }
    }
    return null;
  }

  function extractTitleFromCard(anchorEl) {
    const card = anchorEl.closest(
      'ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer, ytd-playlist-video-renderer, ytd-reel-item-renderer, ytd-video-preview, yt-lockup-view-model, ytm-shorts-lockup-view-model-v2, ytm-shorts-lockup-view-model',
    );
    if (card) {
      const titleEl = card.querySelector(
        '#video-title, a#video-title-link, h3 a[title], h3 span, .yt-lockup-metadata-view-model-wiz__title, .shortsLockupViewModelHostMetadataTitle',
      );
      const txt = (titleEl?.getAttribute?.('title') || titleEl?.textContent || '').replace(/\s+/g, ' ').trim();
      if (txt) return txt;
    }
    const fallback = (anchorEl.getAttribute('title') || anchorEl.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
    return fallback;
  }

  function findThumbnailTarget(node) {
    if (!node || !(node instanceof Element)) return null;

    // 1. Direct anchor wrapping thumbnail or inside ytd-thumbnail / lockup / preview
    let anchor = node.closest('a[href*="/watch?v="], a[href*="/shorts/"]');
    if (!anchor) {
      const thumbContainer = node.closest('ytd-thumbnail, yt-thumbnail-view-model, ytd-video-preview');
      if (thumbContainer) {
        anchor = thumbContainer.querySelector('a[href*="/watch?v="], a[href*="/shorts/"]');
      }
    }
    if (!anchor) return null;

    const info = parseYtVideo(anchor.href);
    if (!info) return null;

    // Ensure we're hovering an actual thumbnail image/preview box, not a plain text title link
    const boxEl =
      anchor.closest('ytd-thumbnail, yt-thumbnail-view-model, ytd-video-preview') ||
      (anchor.querySelector('img, yt-image, video') ? anchor : null);
    if (!boxEl) return null;

    const rect = boxEl.getBoundingClientRect();
    if (rect.width < 120 || rect.height < 68) return null;

    return {
      boxEl,
      anchor,
      url: info.url,
      videoId: info.videoId,
      title: extractTitleFromCard(anchor),
    };
  }

  // Create single reusable floating graphite overlay
  const bar = document.createElement('div');
  bar.id = 'colabidm-yt-hover';
  bar.className = 'colabidm-yt-hover';
  bar.setAttribute('hidden', '');
  bar.innerHTML = `
    <button type="button" class="colabidm-yt-btn colabidm-yt-main" data-mode="video" title="Compress &amp; Download with ColabIDM">
      <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 4v11"></path>
        <path d="m7.5 10.5 4.5 4.5 4.5-4.5"></path>
        <path d="M5 19h14"></path>
      </svg>
      <span class="colabidm-yt-label">Download</span>
    </button>
    <button type="button" class="colabidm-yt-btn colabidm-yt-audio" data-mode="audio" title="Download Lecture Audio-Only (Opus 48k, ~97% smaller)">
      <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M9 18V5l12-2v13"></path>
        <circle cx="6" cy="18" r="3"></circle>
        <circle cx="18" cy="16" r="3"></circle>
      </svg>
    </button>
  `;
  document.documentElement.appendChild(bar);

  const labelEl = bar.querySelector('.colabidm-yt-label');
  let activeTarget = null;
  let hideTimer = null;
  let feedbackTimer = null;

  function positionBar(boxEl) {
    const rect = boxEl.getBoundingClientRect();
    if (rect.width < 120 || rect.height < 68 || rect.bottom < 0 || rect.top > window.innerHeight) {
      bar.setAttribute('hidden', '');
      return;
    }
    bar.style.top = `${Math.round(rect.top + 8)}px`;
    bar.style.left = `${Math.round(rect.left + 8)}px`;
    bar.removeAttribute('hidden');
  }

  function showForTarget(target) {
    clearTimeout(hideTimer);
    if (!activeTarget || activeTarget.videoId !== target.videoId) {
      clearTimeout(feedbackTimer);
      labelEl.textContent = 'Download';
      bar.classList.remove('is-ok', 'is-err');
    }
    activeTarget = target;
    positionBar(target.boxEl);
  }

  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (!bar.matches(':hover')) {
        bar.setAttribute('hidden', '');
        activeTarget = null;
      }
    }, 150);
  }

  document.addEventListener(
    'pointerover',
    (e) => {
      if (bar.contains(e.target)) {
        clearTimeout(hideTimer);
        return;
      }
      const target = findThumbnailTarget(e.target);
      if (target) {
        showForTarget(target);
      } else if (activeTarget && !activeTarget.boxEl.contains(e.target)) {
        scheduleHide();
      }
    },
    true,
  );

  bar.addEventListener('pointerenter', () => clearTimeout(hideTimer));
  bar.addEventListener('pointerleave', scheduleHide);

  window.addEventListener(
    'scroll',
    () => {
      if (activeTarget && !bar.hasAttribute('hidden')) {
        positionBar(activeTarget.boxEl);
      }
    },
    { passive: true, capture: true },
  );

  bar.addEventListener('click', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const btn = e.target.closest('button[data-mode]');
    if (!btn || !activeTarget) return;

    const isAudio = btn.dataset.mode === 'audio';
    const ext = isAudio ? '.opus' : '.mp4';
    const payload = {
      url: activeTarget.url,
      filename: activeTarget.title ? `${activeTarget.title}${ext}` : undefined,
      mode: 'colab',
      presetId: isAudio ? 'video_audio_48k' : undefined,
      headers: { referer: window.location.href },
      cookieUrl: window.location.href,
    };

    labelEl.textContent = 'Sending…';
    chrome.runtime.sendMessage({ type: 'CAPTURE_VIDEO', payload }, (resp) => {
      clearTimeout(feedbackTimer);
      if (chrome.runtime.lastError || !resp?.ok) {
        bar.classList.remove('is-ok');
        bar.classList.add('is-err');
        labelEl.textContent = resp?.error && !/fetch/i.test(resp.error) ? 'Error' : 'App Offline';
      } else {
        bar.classList.remove('is-err');
        bar.classList.add('is-ok');
        labelEl.textContent = isAudio ? 'Audio Queued' : 'Queued';
      }
      feedbackTimer = setTimeout(() => {
        labelEl.textContent = 'Download';
        bar.classList.remove('is-ok', 'is-err');
      }, 1800);
    });
  });
})();
