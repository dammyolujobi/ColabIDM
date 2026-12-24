export class ColabError extends Error {
  constructor(message, { statusCode = 502, code = 'COLAB_ERROR' } = {}) {
    super(message);
    this.name = 'ColabError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export class ColabClient {
  constructor({ timeoutMs = 15000 } = {}) {
    this.baseUrl = '';
    this.token = '';
    this.timeoutMs = timeoutMs;
  }

  configure(baseUrl, token) {
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.token = String(token || '').trim();
  }

  clear() {
    this.baseUrl = '';
    this.token = '';
  }

  isConfigured() {
    return Boolean(this.baseUrl && this.token);
  }

  getAuthHeaders() {
    return { Authorization: `Bearer ${this.token}` };
  }

  getDownloadUrl(jobId) {
    return `${this.baseUrl}/api/jobs/${encodeURIComponent(jobId)}/download`;
  }

  async _request(method, pathname, body = undefined, attempt = 0, timeoutOverrideMs = null) {
    if (!this.isConfigured()) {
      throw new ColabError('Colab is not connected. Paste a Connection Code first.', {
        statusCode: 503,
        code: 'NOT_CONFIGURED',
      });
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutOverrideMs || this.timeoutMs);

    try {
      const headers = {
        ...this.getAuthHeaders(),
        'ngrok-skip-browser-warning': '1',
      };
      let payload;
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        payload = JSON.stringify(body);
      }

      const res = await fetch(`${this.baseUrl}${pathname}`, {
        method,
        headers,
        body: payload,
        signal: controller.signal,
      });

      const text = await res.text();
      let data = null;
      if (text) {
        try {
          data = JSON.parse(text);
        } catch {
          data = { detail: text };
        }
      }

      if (res.status === 401 || res.status === 403) {
        throw new ColabError(
          data?.detail || 'Unauthorized: Colab rejected the Connection Code token.',
          { statusCode: 401, code: 'UNAUTHORIZED' },
        );
      }

      if (!res.ok) {
        const rawDetail = String(data?.detail || '');
        const isHtml = /^\s*(<!doctype|<html)/i.test(rawDetail);
        const cleanDetail = isHtml
          ? `Tunnel disconnected (HTTP ${res.status}) — check your Colab cell and paste the latest Connection Code.`
          : (rawDetail || `Colab returned HTTP ${res.status}`);
        throw new ColabError(
          cleanDetail,
          { statusCode: res.status >= 500 ? 502 : res.status, code: 'HTTP_ERROR' },
        );
      }

      return data;
    } catch (err) {
      if (err instanceof ColabError) throw err;
      if (err.name === 'AbortError') {
        throw new ColabError('Colab request timed out', { statusCode: 504, code: 'TIMEOUT' });
      }
      const causeCode = err.cause?.code || '';
      if (attempt === 0 && (causeCode === 'UND_ERR_SOCKET' || causeCode === 'ECONNRESET')) {
        clearTimeout(timer);
        await new Promise((r) => setTimeout(r, 400));
        return this._request(method, pathname, body, 1);
      }
      const causeMsg = err.cause?.message || err.message;
      if (causeCode === 'ENOTFOUND') {
        throw new ColabError(
          `DNS lookup failed (ENOTFOUND) for tunnel host — wait 10s for Cloudflare DNS or run "ipconfig /flushdns" if Windows cached an old lookup.`,
          { statusCode: 502, code: 'DNS_NOT_FOUND' },
        );
      }
      throw new ColabError(
        `Unable to reach Colab worker${causeCode ? ` (${causeCode})` : ''}: ${causeMsg}`,
        { statusCode: 502, code: 'UNREACHABLE' },
      );
    } finally {
      clearTimeout(timer);
    }
  }

  checkHealth() {
    return this._request('GET', '/api/health');
  }

  probeUrl(payload) {
    return this._request('POST', '/api/probe', payload, 0, 30000);
  }

  createJob(payload) {
    return this._request('POST', '/api/jobs', payload);
  }

  getJob(jobId) {
    return this._request('GET', `/api/jobs/${encodeURIComponent(jobId)}`);
  }

  cancelJob(jobId) {
    return this._request('POST', `/api/jobs/${encodeURIComponent(jobId)}/cancel`);
  }

  deleteJob(jobId) {
    return this._request('DELETE', `/api/jobs/${encodeURIComponent(jobId)}`);
  }
}
