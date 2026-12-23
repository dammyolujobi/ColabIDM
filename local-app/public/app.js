import { formatBytes, formatSpeed, formatEta, formatSavings } from './formatters.js';

const VIDEO_EXTS = ['.mp4', '.mkv', '.webm', '.mov', '.m4v', '.avi', '.flv', '.wmv', '.ts', '.m3u8', '.mpd'];
const AUDIO_EXTS = ['.wav', '.flac', '.mp3', '.m4a', '.aac', '.ogg', '.aiff', '.aif', '.wma', '.opus'];
const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.bmp', '.tiff', '.tif', '.webp'];
const MANIFEST_EXTS = ['.m3u8', '.mpd'];
const WEBPAGE_EXTS = ['.html', '.htm', '.php', '.asp', '.aspx', '.jsp', '.xhtml'];
const VIDEO_HOSTS = ['youtube.com', 'youtu.be', 'x.com', 'twitter.com', 'vimeo.com', 'twitch.tv', 'tiktok.com', 'dailymotion.com', 'instagram.com', 'facebook.com', 'fb.watch', 'bilibili.com', 'rumble.com', 'kick.com', 'v.redd.it'];

const isPopupMode = new URLSearchParams(window.location.search).get('view') === 'popup';

const state = {
  status: null,
  jobs: new Map(),
  filter: isPopupMode ? 'active' : 'all',
  expandedSegments: new Set(),
  userTouchedPreset: false,
};

if (isPopupMode) {
  document.body.classList.add('popup-mode');
  document.querySelectorAll('.tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.filter === 'active');
  });
}

const el = {
  colabStatusPill: document.getElementById('colabStatusPill'),
  colabStatusText: document.getElementById('colabStatusText'),
  wakeColabBtn: document.getElementById('wakeColabBtn'),
  retryAllFailedBtn: document.getElementById('retryAllFailedBtn'),
  dataSavedValue: document.getElementById('dataSavedValue'),
  jobList: document.getElementById('jobList'),
  toolbarMeta: document.getElementById('toolbarMeta'),
  colabModal: document.getElementById('colabModal'),
  colabForm: document.getElementById('colabForm'),
  connectionCodeInput: document.getElementById('connectionCodeInput'),
  colabModalError: document.getElementById('colabModalError'),
  colabConnectSubmit: document.getElementById('colabConnectSubmit'),
  addUrlModal: document.getElementById('addUrlModal'),
  addUrlForm: document.getElementById('addUrlForm'),
  urlInput: document.getElementById('urlInput'),
  filenameInput: document.getElementById('filenameInput'),
  directModeCard: document.getElementById('directModeCard'),
  directModeRadio: document.getElementById('directModeRadio'),
  directModeHint: document.getElementById('directModeHint'),
  colabOptionsBlock: document.getElementById('colabOptionsBlock'),
  presetSelect: document.getElementById('presetSelect'),
  customPresetFields: document.getElementById('customPresetFields'),
  customHeight: document.getElementById('customHeight'),
  customCodec: document.getElementById('customCodec'),
  customQuality: document.getElementById('customQuality'),
  customAudio: document.getElementById('customAudio'),
  customTargetMb: document.getElementById('customTargetMb'),
  driveCopyRow: document.getElementById('driveCopyRow'),
  saveToDriveCheck: document.getElementById('saveToDriveCheck'),
  driveCopyLabel: document.getElementById('driveCopyLabel'),
  addUrlError: document.getElementById('addUrlError'),
  settingsModal: document.getElementById('settingsModal'),
  settingsForm: document.getElementById('settingsForm'),
  settingDownloadDir: document.getElementById('settingDownloadDir'),
  settingDefaultPreset: document.getElementById('settingDefaultPreset'),
  settingDefaultFilePreset: document.getElementById('settingDefaultFilePreset'),
  settingNotebookUrl: document.getElementById('settingNotebookUrl'),
  settingConnections: document.getElementById('settingConnections'),
  connectionsVal: document.getElementById('connectionsVal'),
  settingsError: document.getElementById('settingsError'),
};

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getUrlExtension(pathname) {
  const base = pathname.split('/').pop() || '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

function classifyUrlKindClient(rawUrl) {
  try {
    const u = new URL(rawUrl.trim());
    const lowerPath = u.pathname.toLowerCase();
    if (lowerPath.endsWith('.tar.gz')) return 'archive';
    const ext = getUrlExtension(lowerPath);
    if (VIDEO_EXTS.includes(ext)) return 'video';
    if (ext === '.pdf') return 'pdf';
    if (AUDIO_EXTS.includes(ext)) return 'audio';
    if (IMAGE_EXTS.includes(ext)) return 'image';
    if (ext === '.zip' || ext === '.tgz') return 'archive';
    const host = u.hostname.toLowerCase();
    if (VIDEO_HOSTS.some((h) => host === h || host.endsWith(`.${h}`))) {
      if (!ext || WEBPAGE_EXTS.includes(ext)) return 'video';
    }
    return 'file';
  } catch {
    return 'video';
  }
}

function isUrlDirectEligible(rawUrl) {
  try {
    const u = new URL(rawUrl.trim());
    const ext = getUrlExtension(u.pathname);
    if (!ext || MANIFEST_EXTS.includes(ext) || WEBPAGE_EXTS.includes(ext)) return false;
    return /^\.[a-z0-9]{1,8}$/i.test(ext) && /[a-z]/i.test(ext);
  } catch {
    return false;
  }
}

async function api(method, path, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const res = await fetch(path, opts);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `HTTP ${res.status}`);
  }
  return data;
}

function renderStatus() {
  if (!state.status) return;
  const { colab, config } = state.status;
  el.dataSavedValue.textContent = formatBytes(config.totalBytesSaved || 0);

  if (colab.connected) {
    el.colabStatusPill.classList.remove('pill-offline');
    el.colabStatusPill.classList.add('pill-online');
    const gpuLabel = colab.gpu || 'CPU';
    const diskLabel = colab.free_disk_bytes ? ` • ${formatBytes(colab.free_disk_bytes)} free` : '';
    el.colabStatusText.textContent = `Connected • ${gpuLabel}${diskLabel}`;
  } else {
    el.colabStatusPill.classList.remove('pill-online');
    el.colabStatusPill.classList.add('pill-offline');
    el.colabStatusText.textContent = 'Colab Disconnected — Click to Connect';
  }

  if (config.colabNotebookUrl) {
    el.wakeColabBtn.hidden = false;
  } else {
    el.wakeColabBtn.hidden = true;
  }

  // Gate Google Drive checkbox on drive_mounted
  if (colab.connected && colab.drive_mounted) {
    el.saveToDriveCheck.disabled = false;
    el.driveCopyRow.classList.remove('disabled');
    el.driveCopyLabel.textContent = 'Also save copy to Google Drive';
  } else {
    el.saveToDriveCheck.checked = false;
    el.saveToDriveCheck.disabled = true;
    el.driveCopyRow.classList.add('disabled');
    el.driveCopyLabel.textContent = 'Also save copy to Google Drive (enable SAVE_TO_DRIVE in Colab)';
  }
}

function stageBadgeText(job) {
  switch (job.status) {
    case 'queued': return 'Queued on Colab';
    case 'fetching': return 'Colab Fetching';
    case 'compressing': {
      const labels = {
        pdf: 'Optimizing PDF',
        audio: 'Opus Compressing',
        image: 'WebP Optimizing',
        archive: 'Repacking Archive',
        file: 'Zstd Compressing',
      };
      return labels[job.jobType] || 'GPU Compressing';
    }
    case 'downloading': {
      const segs = job.segments?.length || state.status?.config?.connections || 1;
      return segs > 1 ? `Downloading (${segs}x)` : 'Downloading';
    }
    case 'unpacking': return 'Unpacking';
    case 'paused': return 'Paused';
    case 'completed': return 'Completed';
    case 'failed': return 'Failed';
    case 'cancelled': return 'Cancelled';
    default: return job.status;
  }
}

function renderJobs() {
  const all = Array.from(state.jobs.values()).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const filtered = all.filter((j) => {
    if (state.filter === 'active') {
      return ['queued', 'fetching', 'compressing', 'downloading', 'unpacking', 'paused'].includes(j.status);
    }
    if (state.filter === 'completed') {
      return j.status === 'completed';
    }
    return true;
  });

  el.toolbarMeta.textContent = `${filtered.length} download${filtered.length === 1 ? '' : 's'}`;
  const failedCount = all.filter((j) => j.status === 'failed').length;
  if (failedCount > 0) {
    el.retryAllFailedBtn.hidden = false;
    el.retryAllFailedBtn.textContent = `Retry All Failed (${failedCount})`;
  } else {
    el.retryAllFailedBtn.hidden = true;
  }

  if (filtered.length === 0) {
    el.jobList.innerHTML = `
      <div class="empty-state">
        <h3>Ready to shrink &amp; download videos or any file</h3>
        <p>Connect your Google Colab worker once, then grab videos or any file (.iso, .csv, .pdf, .exe, .tar) from any website using the Chrome/Edge extension or <strong>+ Add URL</strong>.</p>
        <div class="steps-grid">
          <div class="step-box">
            <strong>1. Start Colab Worker</strong>
            <span>Open <code>colab_worker.ipynb</code> on a T4/L4 GPU and click Run All.</span>
          </div>
          <div class="step-box">
            <strong>2. Paste Connection Code</strong>
            <span>Click the Colab pill in the top bar and paste the printed code.</span>
          </div>
          <div class="step-box">
            <strong>3. Grab Any Video</strong>
            <span>Click the ColabIDM browser icon on any site or paste a URL here.</span>
          </div>
        </div>
      </div>
    `;
    return;
  }

  const existingCards = new Map();
  el.jobList.querySelectorAll('article.job-card[data-job-id]').forEach((node) => {
    existingCards.set(node.dataset.jobId, node);
  });
  const emptyNode = el.jobList.querySelector('.empty-state');
  if (emptyNode) emptyNode.remove();

  const visibleIds = new Set(filtered.map((j) => j.id));
  for (const [id, node] of existingCards.entries()) {
    if (!visibleIds.has(id)) {
      node.remove();
      existingCards.delete(id);
    }
  }

  filtered.forEach((job, index) => {
    const pct = Math.max(0, Math.min(100, Number(job.stageProgress) || 0));
    const savingsText = formatSavings(job.originalBytes, job.outputBytes);
    const sizeText = job.originalBytes && job.outputBytes
      ? `${formatBytes(job.originalBytes)} → ${formatBytes(job.outputBytes)}`
      : job.outputBytes
        ? formatBytes(job.outputBytes)
        : job.originalBytes
          ? `Source: ${formatBytes(job.originalBytes)}`
          : '';

    let speedPart = '';
    if (job.status === 'downloading') {
      speedPart = `${formatSpeed(job.speedBps)} • ETA ${formatEta(job.etaSeconds)}`;
    } else if (job.status === 'unpacking') {
      speedPart = job.speedText || 'Unpacking Zstd...';
    } else if (job.status === 'fetching' || job.status === 'compressing') {
      speedPart = job.speedText ? `${job.speedText} • ETA ${formatEta(job.etaSeconds)}` : `${pct}%`;
    } else if (job.status === 'completed') {
      speedPart = job.outputBytes ? formatBytes(job.outputBytes) : 'Done';
    }

    const segs = Array.isArray(job.segments) ? job.segments : [];
    const showSegToggle = segs.length > 1;
    const isSegExpanded = state.expandedSegments.has(job.id);
    const sig = `${job.status}|${Boolean(job.statePath)}|${Boolean(job.filePath)}|${job.error || ''}|${showSegToggle ? segs.length : 0}|${isSegExpanded}|${job.drivePath || ''}|${job.filename}`;

    let card = existingCards.get(job.id);
    if (card && card.dataset.sig === sig) {
      // Patch live progress/stats in-place so buttons are never destroyed mid-click
      const fill = card.querySelector('.progress-fill');
      if (fill) fill.style.width = `${pct}%`;
      const stats = card.querySelector('.progress-stats');
      if (stats) stats.textContent = `${pct}%${speedPart ? ` • ${speedPart}` : ''}`;
      const sizeEl = card.querySelector('.job-size');
      if (sizeEl) {
        sizeEl.textContent = sizeText;
        sizeEl.hidden = !sizeText;
      }
      const savingsEl = card.querySelector('.savings-chip');
      if (savingsEl) {
        savingsEl.textContent = savingsText;
        savingsEl.hidden = !savingsText;
      }
      if (showSegToggle && isSegExpanded) {
        const fills = card.querySelectorAll('.seg-fill');
        segs.forEach((s, i) => {
          if (!fills[i]) return;
          const total = Math.max(1, s.end - s.start + 1);
          const done = Math.max(0, Math.min(total, s.current - s.start));
          fills[i].style.width = `${Math.round((done / total) * 100)}%`;
        });
      }
    } else {
      const segBarsHtml = showSegToggle && isSegExpanded
        ? `<div class="segments-grid">${segs.map((s) => {
            const total = Math.max(1, s.end - s.start + 1);
            const done = Math.max(0, Math.min(total, s.current - s.start));
            const sp = Math.round((done / total) * 100);
            return `<div class="seg-track" title="Chunk ${s.index + 1}: ${sp}%"><div class="seg-fill" style="width:${sp}%"></div></div>`;
          }).join('')}</div>`
        : '';

      const actions = [];
      if (job.status === 'downloading') {
        actions.push(`<button class="btn btn-ghost btn-sm" data-action="pause" data-id="${escapeHtml(job.id)}">Pause</button>`);
      }
      if ((job.status === 'paused' || job.status === 'failed') && job.statePath) {
        actions.push(`<button class="btn btn-primary btn-sm" data-action="resume" data-id="${escapeHtml(job.id)}">Resume</button>`);
      }
      if (['queued', 'fetching', 'compressing', 'downloading'].includes(job.status)) {
        actions.push(`<button class="btn btn-danger btn-sm" data-action="cancel" data-id="${escapeHtml(job.id)}">Cancel</button>`);
      }
      if (job.status === 'failed' || job.status === 'cancelled') {
        actions.push(`<button class="btn btn-primary btn-sm" data-action="retry" data-id="${escapeHtml(job.id)}">Retry</button>`);
      }
      if (job.status === 'completed' && job.filePath) {
        actions.push(`<button class="btn btn-primary btn-sm" data-action="open-folder" data-id="${escapeHtml(job.id)}">Open Folder</button>`);
      }
      if (showSegToggle) {
        actions.push(`<button class="btn btn-ghost btn-sm" data-action="toggle-segs" data-id="${escapeHtml(job.id)}">${isSegExpanded ? 'Hide Chunks' : `Chunks (${segs.length})`}</button>`);
      }
      if (['completed', 'failed', 'cancelled', 'paused'].includes(job.status)) {
        actions.push(`<button class="btn btn-ghost btn-sm" data-action="delete" data-id="${escapeHtml(job.id)}">Remove</button>`);
      }

      const presetLabel = job.mode === 'direct' ? 'Direct' : (job.preset?.label || 'Colab');
      const driveBadge = job.drivePath ? `<span class="badge">Drive Copy</span>` : '';

      const wrapper = document.createElement('div');
      wrapper.innerHTML = `
        <article class="job-card" data-job-id="${escapeHtml(job.id)}" data-sig="${escapeHtml(sig)}">
          <div class="job-top">
            <div class="job-title-wrap">
              <div class="job-filename" title="${escapeHtml(job.filename)}">${escapeHtml(job.filename)}</div>
              <div class="job-meta">
                <span class="badge badge-${escapeHtml(job.status)}">${escapeHtml(stageBadgeText(job))}</span>
                <span>${escapeHtml(job.domain || '')}</span>
                <span class="badge">${escapeHtml(presetLabel)}</span>
                ${driveBadge}
                <span class="job-size"${sizeText ? '' : ' hidden'}>${escapeHtml(sizeText)}</span>
                <span class="savings-chip"${savingsText ? '' : ' hidden'}>${escapeHtml(savingsText)}</span>
              </div>
            </div>
            <div class="job-actions">${actions.join('')}</div>
          </div>

          <div class="progress-row">
            <div class="progress-track">
              <div class="progress-fill stage-${escapeHtml(job.status)}" style="width:${pct}%"></div>
            </div>
            <div class="progress-stats">${pct}%${speedPart ? ` • ${escapeHtml(speedPart)}` : ''}</div>
          </div>

          ${segBarsHtml}
          ${job.error ? `<div class="job-error">${escapeHtml(job.error)}</div>` : ''}
        </article>
      `;
      const newCard = wrapper.firstElementChild;
      if (card) {
        card.replaceWith(newCard);
      } else {
        el.jobList.appendChild(newCard);
      }
      card = newCard;
      existingCards.set(job.id, card);
    }

    const currentAtIdx = el.jobList.children[index];
    if (currentAtIdx !== card) {
      el.jobList.insertBefore(card, currentAtIdx || null);
    }
  });
}

function updateDirectModeAvailability() {
  const raw = el.urlInput.value.trim();
  const eligible = !raw || isUrlDirectEligible(raw);
  if (eligible) {
    el.directModeRadio.disabled = false;
    el.directModeCard.classList.remove('disabled');
    el.directModeHint.textContent = 'Fast multi-stream for direct files (.mp4, .iso, .zip, .pdf)';
  } else {
    el.directModeRadio.disabled = true;
    el.directModeCard.classList.add('disabled');
    el.directModeHint.textContent = 'Streams & webpages must use Colab';
    const colabRadio = el.addUrlForm.querySelector('input[name="mode"][value="colab"]');
    if (colabRadio) colabRadio.checked = true;
    el.colabOptionsBlock.hidden = false;
  }

  if (raw && !state.userTouchedPreset) {
    const kind = classifyUrlKindClient(raw);
    const cfg = state.status?.config;
    const autoMap = {
      video: cfg?.defaultPreset || '1080p_balanced',
      pdf: 'pdf_ebook',
      audio: 'audio_opus_64k',
      image: 'image_webp_80',
      archive: 'archive_zstd_repack',
      file: cfg?.defaultFilePreset || 'zstd_balanced',
    };
    el.presetSelect.value = autoMap[kind] || (cfg?.defaultFilePreset || 'zstd_balanced');
    el.customPresetFields.hidden = el.presetSelect.value !== 'custom';
  }
}

// Event bindings
document.querySelectorAll('[data-close]').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.getElementById(btn.dataset.close)?.close();
  });
});

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.remove('active'));
    tab.classList.add('active');
    state.filter = tab.dataset.filter;
    renderJobs();
  });
});

el.colabStatusPill.addEventListener('click', () => {
  el.colabModalError.hidden = true;
  el.connectionCodeInput.value = state.status?.config?.connectionCode || '';
  el.colabModal.showModal();
});

el.colabForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  el.colabModalError.hidden = true;
  el.colabConnectSubmit.disabled = true;
  el.colabConnectSubmit.textContent = 'Connecting...';
  try {
    const data = await api('POST', '/api/colab/connect', {
      connectionCode: el.connectionCodeInput.value.trim(),
    });
    state.status = data;
    renderStatus();
    el.colabModal.close();
  } catch (err) {
    el.colabModalError.textContent = err.message;
    el.colabModalError.hidden = false;
  } finally {
    el.colabConnectSubmit.disabled = false;
    el.colabConnectSubmit.textContent = 'Connect';
  }
});

document.getElementById('openAddBtn').addEventListener('click', () => {
  el.addUrlError.hidden = true;
  el.addUrlForm.reset();
  state.userTouchedPreset = false;
  if (state.status?.config?.defaultPreset) {
    el.presetSelect.value = state.status.config.defaultPreset;
  }
  el.customPresetFields.hidden = el.presetSelect.value !== 'custom';
  el.colabOptionsBlock.hidden = false;
  renderStatus();
  updateDirectModeAvailability();
  el.addUrlModal.showModal();
});

el.urlInput.addEventListener('input', updateDirectModeAvailability);

el.addUrlForm.querySelectorAll('input[name="mode"]').forEach((r) => {
  r.addEventListener('change', () => {
    const mode = el.addUrlForm.querySelector('input[name="mode"]:checked')?.value;
    el.colabOptionsBlock.hidden = mode === 'direct';
  });
});

el.presetSelect.addEventListener('change', () => {
  state.userTouchedPreset = true;
  el.customPresetFields.hidden = el.presetSelect.value !== 'custom';
});

el.addUrlForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  el.addUrlError.hidden = true;
  const mode = el.addUrlForm.querySelector('input[name="mode"]:checked')?.value || 'colab';
  const payload = {
    url: el.urlInput.value.trim(),
    filename: el.filenameInput.value.trim() || undefined,
    mode,
    presetId: el.presetSelect.value,
    saveToDrive: el.saveToDriveCheck.checked,
  };
  if (mode === 'colab' && el.presetSelect.value === 'custom') {
    payload.customPreset = {
      max_height: Number(el.customHeight.value),
      codec: el.customCodec.value,
      quality: Number(el.customQuality.value),
      audio_bitrate: el.customAudio.value,
      target_mb: el.customTargetMb.value ? Number(el.customTargetMb.value) : null,
    };
  }
  try {
    const { job } = await api('POST', '/api/capture', payload);
    state.jobs.set(job.id, job);
    renderJobs();
    el.addUrlModal.close();
  } catch (err) {
    el.addUrlError.textContent = err.message;
    el.addUrlError.hidden = false;
  }
});

el.wakeColabBtn.addEventListener('click', () => {
  const url = state.status?.config?.colabNotebookUrl || 'https://colab.research.google.com';
  window.open(url, '_blank', 'noopener');
});

el.retryAllFailedBtn.addEventListener('click', async () => {
  try {
    await api('POST', '/api/jobs/retry-failed');
  } catch (err) {
    alert(err.message);
  }
});

document.getElementById('openSettingsBtn').addEventListener('click', () => {
  el.settingsError.hidden = true;
  const cfg = state.status?.config;
  if (cfg) {
    el.settingDownloadDir.value = cfg.downloadDir || '';
    el.settingDefaultPreset.value = cfg.defaultPreset || '1080p_balanced';
    el.settingDefaultFilePreset.value = cfg.defaultFilePreset || 'zstd_balanced';
    el.settingNotebookUrl.value = cfg.colabNotebookUrl || '';
    el.settingConnections.value = String(cfg.connections || 8);
    el.connectionsVal.textContent = String(cfg.connections || 8);
  }
  el.settingsModal.showModal();
});

el.settingConnections.addEventListener('input', () => {
  el.connectionsVal.textContent = el.settingConnections.value;
});

el.settingsForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  el.settingsError.hidden = true;
  try {
    const data = await api('PUT', '/api/settings', {
      downloadDir: el.settingDownloadDir.value.trim(),
      defaultPreset: el.settingDefaultPreset.value,
      defaultFilePreset: el.settingDefaultFilePreset.value,
      colabNotebookUrl: el.settingNotebookUrl.value.trim(),
      connections: Number(el.settingConnections.value),
    });
    state.status = data;
    renderStatus();
    el.settingsModal.close();
  } catch (err) {
    el.settingsError.textContent = err.message;
    el.settingsError.hidden = false;
  }
});

el.jobList.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-action]');
  if (!btn) return;
  const { action, id } = btn.dataset;
  if (action === 'toggle-segs') {
    if (state.expandedSegments.has(id)) state.expandedSegments.delete(id);
    else state.expandedSegments.add(id);
    renderJobs();
    return;
  }
  try {
    if (action === 'delete') {
      await api('DELETE', `/api/jobs/${encodeURIComponent(id)}`);
      state.jobs.delete(id);
      renderJobs();
    } else {
      await api('POST', `/api/jobs/${encodeURIComponent(id)}/${action}`);
    }
  } catch (err) {
    alert(err.message);
  }
});

async function bootstrap() {
  const [statusData, jobsData] = await Promise.all([
    api('GET', '/api/status?refresh=1'),
    api('GET', '/api/jobs'),
  ]);
  state.status = statusData;
  for (const job of jobsData.jobs || []) {
    state.jobs.set(job.id, job);
  }
  renderStatus();
  renderJobs();

  const sse = new EventSource('/api/events');
  sse.addEventListener('status', (ev) => {
    state.status = JSON.parse(ev.data);
    renderStatus();
  });
  sse.addEventListener('job_update', (ev) => {
    const job = JSON.parse(ev.data);
    state.jobs.set(job.id, job);
    renderJobs();
  });
  sse.addEventListener('job_deleted', (ev) => {
    const { id } = JSON.parse(ev.data);
    state.jobs.delete(id);
    renderJobs();
  });
}

bootstrap().catch((err) => {
  console.error('Failed to initialize ColabIDM UI:', err);
});
