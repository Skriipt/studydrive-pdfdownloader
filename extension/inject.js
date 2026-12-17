// MAIN world: observe only responses belonging to sdWindow.document's preview.
(function () {
  const utils = window.SDUtils;
  let documentId = '';
  let metadata = null;
  let version = 0;
  let routeVersion = 0;
  let buffer = null;
  let activeRead = null;
  let exporting = false;
  let state = 'waiting';
  let error = '';
  let errorCode = '';

  // Only our own diagnostics are safe to display or log. Reader errors can include signed URLs.
  class CaptureError extends Error {
    constructor(code, message) {
      super(message);
      this.code = code;
    }
  }

  function safeFailure(failure) {
    return failure instanceof CaptureError ? failure :
      new CaptureError('readFailed', 'Could not read the PDF preview. Reload the document to try again.');
  }

  function emitStatus() {
    window.dispatchEvent(new CustomEvent('sd-pdf-status', {
      detail: JSON.stringify({ ...metadata, documentId, state, error, errorCode, size: buffer?.byteLength || 0,
        received: activeRead?.received || 0, total: activeRead?.total || 0 })
    }));
  }

  function setStatus(nextState, message = '', code = '') {
    state = nextState;
    error = message;
    errorCode = message ? code || 'readFailed' : '';
    emitStatus();
  }

  function cancelActiveRead() {
    if (!activeRead) return;
    const { reader } = activeRead;
    activeRead = null;
    reader?.cancel().catch(() => console.warn('[SD] Could not cancel the old PDF capture.'));
  }

  function syncDocument() {
    const nextId = utils.getDocumentId(location.href);
    let next = null;
    try {
      if (nextId) next = utils.getDocumentMetadata(window.sdWindow?.document, location.href);
    } catch {
      // Unreadable page metadata invalidates the capture, but must never break the viewer.
    }
    if (nextId !== documentId || next?.sourceUrl !== metadata?.sourceUrl) {
      if (nextId !== documentId) routeVersion++;
      documentId = nextId;
      metadata = next;
      version++;
      buffer = null;
      cancelActiveRead();
      setStatus('waiting');
    } else if (next?.filename !== metadata?.filename) {
      // The title can arrive after the preview. Only the export name has changed.
      metadata = next;
      emitStatus();
    }
  }

  function requestUrl(input, xhrMethod) {
    try {
      if (xhrMethod !== undefined) {
        if (typeof xhrMethod !== 'string' || xhrMethod.toUpperCase() === 'HEAD') return '';
      } else if (input instanceof Request) {
        return input.url;
      }
      if (input instanceof URL) return input.href;
      if (typeof input !== 'string') return '';
      return new URL(input, window.document?.baseURI || location.href).href;
    } catch {
      return '';
    }
  }

  function requestContext(url) {
    syncDocument();
    return { url, routeVersion, version, sourceUrl: metadata?.sourceUrl || '' };
  }

  function matchesRequest(request) {
    syncDocument();
    return metadata && !buffer && request.routeVersion === routeVersion &&
      (!request.sourceUrl || request.version === version) &&
      utils.normalizeSourceUrl(request.url) === metadata.sourceUrl;
  }

  function requestFailed(request) {
    if (request && matchesRequest(request) && !activeRead) {
      console.warn('[SD] The PDF preview request did not complete.');
      setStatus('error', 'The PDF preview request did not complete. Reload the document to try again.', 'requestFailed');
    }
  }

  function beginCapture(request, status, headers) {
    if (!matchesRequest(request)) return null;
    if (status === 206 || headers('content-range') !== null) {
      if (!activeRead) setStatus('error', 'Only part of the PDF was loaded. A complete preview response is required.', 'partial');
      return null;
    }
    if (status !== 200) {
      if (!activeRead) setStatus('error', `The preview request failed (HTTP ${status}). Reload the document to try again.`, 'http');
      return null;
    }
    const total = Number(headers('content-length'));
    if (total > utils.MAX_PDF_BYTES) {
      if (!activeRead) setStatus('error', 'The PDF exceeds the 40 MiB download limit.', 'tooLarge');
      return null;
    }
    // A retry may succeed while an earlier response is still loading. Keep one reader,
    // and prevent the replaced reader's completion or failure from changing its state.
    cancelActiveRead();
    // Content-Length is only a progress hint; it may describe compressed bytes.
    activeRead = { reader: null, received: 0, reported: 0,
      total: Number.isSafeInteger(total) && total > 0 ? total : 0 };
    setStatus('loading');
    return activeRead;
  }

  function isCurrent(ticket) {
    syncDocument();
    return activeRead === ticket;
  }

  function rememberPdf(bytes, ticket) {
    if (!isCurrent(ticket)) return;
    if (bytes.byteLength > utils.MAX_PDF_BYTES) throw new CaptureError('tooLarge', 'The PDF exceeds the 40 MiB download limit.');
    if (!utils.isCompletePdf(bytes)) throw new CaptureError('incomplete', 'The preview did not contain a complete PDF. Reload the document to try again.');
    buffer = bytes;
    setStatus('ready');
  }

  function captureFailed(ticket, failure) {
    if (isCurrent(ticket)) {
      const { code, message } = safeFailure(failure);
      console.warn('[SD] PDF capture failed:', message);
      setStatus('error', message, code);
    }
  }

  function reportProgress(ticket, received) {
    ticket.received = received;
    // Bound event traffic: at most about 100 progress updates per capture.
    if (received - ticket.reported < Math.max(64 * 1024, ticket.total / 100)) return;
    ticket.reported = received;
    emitStatus();
  }

  async function readResponse(response, ticket) {
    try {
      const reader = response.body.getReader();
      ticket.reader = reader;
      const chunks = [];
      let size = 0;
      try {
        while (isCurrent(ticket)) {
          const { done, value } = await reader.read();
          if (!isCurrent(ticket)) return;
          if (done) break;
          size += value.byteLength;
          if (size > utils.MAX_PDF_BYTES) {
            // Do not await cancellation of a clone: the page may still be reading its branch.
            reader.cancel().catch(() => console.warn('[SD] Could not stop an oversized PDF capture.'));
            throw new CaptureError('tooLarge', 'The PDF exceeds the 40 MiB download limit.');
          }
          chunks.push(value);
          reportProgress(ticket, size);
        }
        if (!isCurrent(ticket)) return;
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        chunks.length = 0;
        rememberPdf(bytes.buffer, ticket);
      } finally {
        reader.releaseLock();
      }
    } catch (failure) {
      captureFailed(ticket, failure);
    } finally {
      if (activeRead === ticket) activeRead = null;
    }
  }

  const originalFetch = window.fetch;
  window.fetch = async function (...args) {
    const url = requestUrl(args[0]);
    if (!url) return originalFetch.apply(this, args);
    const request = requestContext(url);
    let response;
    try {
      response = await originalFetch.apply(this, args);
    } catch (failure) {
      requestFailed(request);
      throw failure;
    }
    let ticket;
    try {
      // HEAD has no body. Inspect the response without reading the viewer's fetch options again.
      if (response.status === 200 && response.body === null) return response;
      ticket = beginCapture(request, response.status, name => response.headers.get(name));
      if (ticket) void readResponse(response.clone(), ticket);
    } catch (failure) {
      if (ticket) captureFailed(ticket, failure);
      else console.warn('[SD] Could not inspect the PDF preview response.');
      if (activeRead === ticket) activeRead = null;
    }
    return response;
  };

  const requests = new WeakMap();
  const listening = new WeakSet();
  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    const result = originalOpen.call(this, method, url, ...rest);
    const href = requestUrl(url, method);
    if (href) requests.set(this, { url: href });
    else requests.delete(this);
    return result;
  };
  XMLHttpRequest.prototype.send = function (...args) {
    const request = requests.get(this);
    if (!request) return originalSend.apply(this, args);
    Object.assign(request, requestContext(request.url));
    if (!listening.has(this)) {
      listening.add(this);
      for (const event of ['error', 'abort', 'timeout']) {
        this.addEventListener(event, () => requestFailed(requests.get(this)));
      }
      // DONE precedes load, where the viewer may transfer its response to a worker.
      this.addEventListener('readystatechange', () => {
        if (this.readyState !== 4) return;
        const current = requests.get(this);
        if (!current) return;
        const ticket = beginCapture(current, this.status, name => this.getResponseHeader(name));
        if (!ticket) return;
        void (async () => {
          try {
            const data = this.response;
            if (!(data instanceof Blob || data instanceof ArrayBuffer)) throw new CaptureError('unsupported', 'The preview used an unsupported response format.');
            const size = data instanceof Blob ? data.size : data.byteLength;
            if (size > utils.MAX_PDF_BYTES) throw new CaptureError('tooLarge', 'The PDF exceeds the 40 MiB download limit.');
            // Own the bytes before the viewer mutates or transfers its response to a worker.
            const bytes = data instanceof Blob ? await data.arrayBuffer() : data.slice(0);
            rememberPdf(bytes, ticket);
          } catch (failure) {
            captureFailed(ticket, failure);
          } finally {
            if (activeRead === ticket) activeRead = null;
          }
        })();
      });
    }
    return originalSend.apply(this, args);
  };

  window.addEventListener('sd-export-pdf', async event => {
    const detail = utils.parseEventDetail(event.detail);
    if (!detail || typeof detail.requestId !== 'string' || detail.requestId.length > 80) return;
    syncDocument();
    const snapshot = metadata;
    let result;
    let ownsExport = false;
    try {
      if (!metadata || detail.documentId !== documentId || detail.sourceUrl !== metadata.sourceUrl) throw new CaptureError('changed', 'The document changed. Please try again.');
      if (!buffer) throw new CaptureError(errorCode || 'notReady', error || 'Wait for a complete PDF preview to load.');
      if (exporting) throw new CaptureError('busy', 'A PDF export is already in progress.');
      exporting = true;
      ownsExport = true;
      const size = buffer.byteLength;
      const base64 = await utils.arrayBufferToBase64(buffer);
      syncDocument();
      if (snapshot !== metadata) throw new CaptureError('changed', 'The document changed during export.');
      result = { documentId, sourceUrl: metadata.sourceUrl, filename: metadata.filename, base64, size };
    } catch (failure) {
      const { code, message } = safeFailure(failure);
      result = { error: message, errorCode: code };
    } finally {
      if (ownsExport) exporting = false;
    }
    window.dispatchEvent(new CustomEvent('sd-export-result', {
      detail: JSON.stringify({ ...result, requestId: detail.requestId })
    }));
  });

  for (const method of ['pushState', 'replaceState']) {
    const original = history[method];
    history[method] = function (...args) {
      const result = original.apply(this, args);
      syncDocument();
      return result;
    };
  }
  window.addEventListener('popstate', syncDocument);
  window.addEventListener('pageshow', syncDocument);
  window.addEventListener('sd-pdf-status-request', () => { syncDocument(); emitStatus(); });
  // StudyDrive can populate or replace sdWindow.document after the DOM has loaded.
  window.setInterval(syncDocument, 500);
  syncDocument();
})();
