/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/

/* Nano Banana 3 Playground — Gemini API client (owned by core).
 * Classic script. Exposes window.GP3.api.
 *
 * - Builds request bodies exactly per CONTRACT §1 (camelCase; never sends seed/temperature/topP/topK/candidateCount).
 * - Requests route through the same-origin server proxy (/api/gemini/v1beta and /api/gemini/interactions); no API key is sent from the browser.
 * - Unary + SSE streaming, with a response aggregator that merges streamed text and keeps every
 *   part (incl. thoughtSignature) unmodified for multi-turn passthrough.
 * - Classifies errors into actionable kinds for the UI.
 * - Transport is swappable so demo mode (GP3.mock) exercises the exact same code paths.
 */
(function () {
  const GP3 = (window.GP3 = window.GP3 || {});

  const PROXY_BASE = '/api/gemini/v1beta';
  const DIRECT_BASE = 'https://generativelanguage.googleapis.com/v1beta';
  const cfg = { baseUrl: PROXY_BASE, model: 'gemini-nano-banana-3', demo: false, aliases: {} };
  function configure(o) {
    if (!o) return;
    const next = Object.assign({}, o);
    delete next.key;
    const hasBaseUrl = Object.prototype.hasOwnProperty.call(next, 'baseUrl');
    const rawBase = typeof next.baseUrl === 'string' ? next.baseUrl.trim().replace(/\/+$/, '') : '';
    delete next.baseUrl;
    Object.assign(cfg, next);
    if (hasBaseUrl) {
      cfg.baseUrl = (rawBase === PROXY_BASE || rawBase === DIRECT_BASE) ? rawBase : PROXY_BASE;
    } else if (cfg.baseUrl !== PROXY_BASE && cfg.baseUrl !== DIRECT_BASE) {
      cfg.baseUrl = PROXY_BASE;
    }
  }
  // The UI, Get code and logs always use the public model ID. Before launch the public ID may not be
  // served to this key yet, so resolveModel() can map it to a fallback ID (supplied by the server, never hardcoded).
  function modelId(m) { let id = (m || cfg.model || '').trim().replace(/^models\//, ''); return cfg.aliases[id] || id; }
  function modelPath(m) { return 'models/' + modelId(m); }
  function publicModel(v) { for (const [pub, real] of Object.entries(cfg.aliases)) if (v && real && String(v).startsWith(real)) return pub + String(v).slice(real.length); return v; }

  // ------------------------------------------------------------------ errors
  class ApiError extends Error {
    constructor(o) { super(o.message || 'Request failed'); Object.assign(this, o); this.name = 'ApiError'; }
  }

  /** Map an HTTP status + Google error JSON to an actionable error. */
  function classify(status, json, textFallback) {
    const err = (Array.isArray(json) ? (json[0] && json[0].error) : json && json.error) || {};
    const message = err.message || textFallback || `HTTP ${status}`;
    const details = err.details || [];
    const info = details.find(d => (d['@type'] || '').includes('ErrorInfo')) || {};
    const bad = details.find(d => (d['@type'] || '').includes('BadRequest')) || {};
    const reason = info.reason || '';
    const o = { status, code: err.status || '', message, reason, raw: json, fieldViolations: bad.fieldViolations || [] };
    const unk = /Unknown name "([^"]+)"/.exec(message);
    const at = /at '([^']+)'/.exec(message);
    if (unk) o.field = unk[1];
    else if (at) o.field = at[1];
    if (reason === 'API_KEY_INVALID' || /API key not valid|API_KEY_INVALID/i.test(message)) o.kind = 'invalid_key';
    else if (reason === 'SERVICE_DISABLED' || /has not been used in project|is disabled/i.test(message)) o.kind = 'service_disabled';
    else if (status === 400 && unk) o.kind = 'unknown_field';
    else if (status === 400 || status === 413) o.kind = 'bad_request';
    else if (status === 401 && err.status === 'PERMISSION_DENIED') o.kind = 'no_access';
    else if (status === 401) o.kind = 'invalid_key';
    else if (status === 403) o.kind = 'no_access';
    else if (status === 404) o.kind = 'not_found';
    else if (status === 429) o.kind = 'quota';
    else if (status === 503 || err.status === 'UNAVAILABLE') o.kind = 'unavailable';
    else if (status >= 500) o.kind = 'server';
    else o.kind = 'unknown';
    return new ApiError(o);
  }
  function httpError(status, json) { return classify(status, json); }
  function networkError(e) {
    return new ApiError({ kind: 'network', status: 0, message: "Couldn't reach the API endpoint. Check your connection, VPN or base URL.", cause: String(e && e.message || e) });
  }
  function abortError() { return new ApiError({ kind: 'aborted', status: 0, message: 'Stopped' }); }

  // ------------------------------------------------------------------ request building
  /** generationConfig from run settings. `opts.background` → include preview imageConfig.background. */
  function generationConfig(s, opts = {}) {
    const gc = { responseModalities: s.modalities === 'IMAGE' ? ['IMAGE'] : ['TEXT', 'IMAGE'] };
    const ic = {};
    if (s.aspectRatio && s.aspectRatio !== 'auto') ic.aspectRatio = s.aspectRatio;
    if (s.imageSize) ic.imageSize = s.imageSize;
    if (opts.background && s.background && s.background !== 'AUTO') ic.background = s.background;
    if (Object.keys(ic).length) gc.imageConfig = ic;
    const thinkingLevel = ['MINIMAL', 'MEDIUM', 'HIGH'].includes(s.thinkingLevel) ? s.thinkingLevel : 'MEDIUM';
    gc.thinkingConfig = { thinkingLevel, includeThoughts: !!s.includeThoughts };
    return gc;
  }

  function toolsFromSettings(s) {
    const t = s.tools || {}; const tools = [];
    if (t.googleSearch || t.imageSearch) {
      if (t.googleSearch && !t.imageSearch) tools.push({ googleSearch: {} });
      else {
        const searchTypes = {};
        if (t.googleSearch) searchTypes.webSearch = {};
        if (t.imageSearch) searchTypes.imageSearch = {};
        tools.push({ googleSearch: { searchTypes } });
      }
    }
    // URL context and code execution aren't offered for this model, so they're never sent.
    return tools;
  }

  /**
   * Assemble a full request body.
   * @param {object} o { contents, settings, background:boolean(preview field), tools:boolean(default true),
   *                     generationConfig: override object, systemInstruction: boolean(default true) }
   */
  function buildBody(o) {
    const s = o.settings; const body = { contents: o.contents };
    if (o.systemInstruction !== false && s.systemInstruction && s.systemInstruction.trim()) body.systemInstruction = { parts: [{ text: s.systemInstruction.trim() }] };
    body.generationConfig = o.generationConfig || generationConfig(s, { background: !!o.background });
    if (o.tools !== false) {
      const tools = toolsFromSettings(s);
      if (tools.length) { body.tools = tools; body.toolConfig = { includeServerSideToolInvocations: true }; }
    }
    return body;
  }

  const MASK_ALLOWED_SIZES = ['512', '1K', '2K'];
  function clampMaskSize(sz) {
    return MASK_ALLOWED_SIZES.includes(sz) ? sz : '2K';
  }

  /**
   * Assemble a Gemini Interactions API hard-masking request body.
   * Sends base_image + lossless RGB white-on-black PNG mask with image_metadata annotations.
   */
  function buildInteractionBody({ prompt, base, mask, settings, aspectRatio, imageSize, model }) {
    const s = settings || {};
    const pubModel = String(model || s.model || cfg.model || '').trim().replace(/^models\//, '');
    const input = [
      {
        type: 'image',
        mime_type: base.mimeType,
        data: base.data,
        annotations: [{ type: 'image_metadata', reference_type: 'base_image' }],
      },
      {
        type: 'image',
        mime_type: 'image/png',
        data: mask.data,
        annotations: [{ type: 'image_metadata', reference_type: 'mask' }],
      },
      {
        type: 'text',
        text: String(prompt || '').trim() || 'Apply the requested edit inside the masked region.',
      },
    ];
    const body = {
      model: pubModel,
      input,
      response_modalities: s.modalities === 'IMAGE' ? ['image'] : ['image', 'text'],
    };
    if (s.systemInstruction && s.systemInstruction.trim()) {
      body.system_instruction = s.systemInstruction.trim();
    }
    const ic = {};
    ic.image_size = clampMaskSize(imageSize || s.imageSize || '2K');
    const gc = { image_config: ic };
    const tl = String(s.thinkingLevel || 'MEDIUM').toLowerCase();
    if (['minimal', 'medium', 'high'].includes(tl)) gc.thinking_level = tl;
    gc.thinking_summaries = s.includeThoughts === false ? 'none' : 'auto';
    body.generation_config = gc;
    return body;
  }

  /**
   * Parse a Gemini Interactions API (@google/genai ^2.4.0) response (`steps[].content[]` / `steps[].summary[]`)
   * into the playground's unified turn aggregate shape.
   */
  function parseInteraction(resp) {
    const parts = [];
    const steps = Array.isArray(resp && resp.steps) ? resp.steps : [];
    for (const step of steps) {
      if (!step || typeof step !== 'object') continue;
      if (step.type === 'thought') {
        const sig = typeof step.signature === 'string' ? step.signature : undefined;
        for (const item of (Array.isArray(step.summary) ? step.summary : [])) {
          if (!item || typeof item !== 'object') continue;
          if (item.type === 'text' && typeof item.text === 'string') {
            const p = { text: item.text, thought: true };
            if (sig) p.thoughtSignature = sig;
            parts.push(p);
          } else if (item.type === 'image' && typeof item.data === 'string' && item.data) {
            parts.push({ inlineData: { mimeType: item.mime_type || 'image/png', data: item.data }, thought: true });
          }
        }
      } else if (step.type === 'model_output') {
        for (const item of (Array.isArray(step.content) ? step.content : [])) {
          if (!item || typeof item !== 'object') continue;
          if (item.type === 'image' && typeof item.data === 'string' && item.data) {
            parts.push({ inlineData: { mimeType: item.mime_type || 'image/png', data: item.data } });
          } else if (item.type === 'text' && typeof item.text === 'string') {
            parts.push({ text: item.text });
          }
        }
      }
    }
    if (!parts.length && Array.isArray(resp && resp.parts) && resp.parts.length) {
      resp.parts.forEach((p) => parts.push(Object.assign({}, p)));
    }
    if (!parts.some((p) => !p.thought && p.inlineData) && resp && resp.output_image && resp.output_image.data) {
      parts.push({ inlineData: { mimeType: resp.output_image.mime_type || 'image/png', data: resp.output_image.data } });
    }
    if (!parts.some(p => !p.thought && typeof p.text === 'string') && resp && typeof resp.output_text === 'string' && resp.output_text) {
      parts.push({ text: resp.output_text });
    }

    let usageMetadata = (resp && resp.usageMetadata) || null;
    if (!usageMetadata && resp && resp.usage && typeof resp.usage === 'object') {
      const u = resp.usage;
      const outMod = Array.isArray(u.output_tokens_by_modality) ? u.output_tokens_by_modality : [];
      usageMetadata = {
        promptTokenCount: u.total_input_tokens ?? u.initial_input_tokens,
        candidatesTokenCount: u.total_output_tokens,
        thoughtsTokenCount: u.total_thought_tokens,
        totalTokenCount: u.total_tokens,
        candidatesTokensDetails: outMod.map(m => ({ modality: String(m.modality || '').toUpperCase(), tokenCount: m.tokens })),
      };
    }

    const status = String((resp && resp.status) || 'completed');
    return {
      parts,
      groundingMetadata: null,
      urlContextMetadata: null,
      usageMetadata,
      citationMetadata: null,
      modelVersion: publicModel((resp && resp.model) || ''),
      responseId: (resp && resp.id) || '',
      finishReason: (resp && resp.finishReason) || (status === 'completed' ? 'STOP' : status.toUpperCase()),
      finishMessage: '',
      safetyRatings: null,
      promptFeedback: null,
      interaction: { id: (resp && resp.id) || '', status, model: publicModel((resp && resp.model) || ''), steps, usage: (resp && resp.usage) || null },
      frames: 1,
    };
  }

  /** Prepare model content for history: keep every part (and thoughtSignature) unmodified, drop bare thought summaries. */
  function historyContent(parts) {
    const kept = (parts || []).filter(p => !(p.thought && !p.thoughtSignature));
    return kept.length ? { role: 'model', parts: kept } : null;
  }

  // ------------------------------------------------------------------ aggregation
  const TEXT_KEYS = new Set(['text', 'thought', 'thoughtSignature']);
  function isPlainText(p) { return typeof p.text === 'string' && Object.keys(p).every(k => TEXT_KEYS.has(k)); }

  function createAggregator() {
    const agg = { parts: [], groundingMetadata: null, urlContextMetadata: null, usageMetadata: null, citationMetadata: null,
      modelVersion: '', responseId: '', finishReason: '', finishMessage: '', safetyRatings: null, promptFeedback: null, frames: 0 };
    function pushPart(p) {
      const last = agg.parts[agg.parts.length - 1];
      if (last && isPlainText(p) && isPlainText(last) && !!last.thought === !!p.thought && !(last.thoughtSignature && p.thoughtSignature)) {
        last.text += p.text; if (p.thoughtSignature) last.thoughtSignature = p.thoughtSignature; return;
      }
      agg.parts.push(Object.assign({}, p));
    }
    function push(resp) {
      if (!resp || typeof resp !== 'object') return;
      agg.frames++;
      if (resp.promptFeedback) agg.promptFeedback = resp.promptFeedback;
      if (resp.usageMetadata) agg.usageMetadata = resp.usageMetadata;
      if (resp.modelVersion) agg.modelVersion = resp.modelVersion;
      if (resp.responseId) agg.responseId = resp.responseId;
      const c = resp.candidates && resp.candidates[0];
      if (!c) return;
      ((c.content && c.content.parts) || []).forEach(pushPart);
      if (c.groundingMetadata) agg.groundingMetadata = Object.assign(agg.groundingMetadata || {}, c.groundingMetadata);
      if (c.urlContextMetadata) agg.urlContextMetadata = c.urlContextMetadata;
      if (c.citationMetadata) agg.citationMetadata = c.citationMetadata;
      if (c.finishReason) agg.finishReason = c.finishReason;
      if (c.finishMessage) agg.finishMessage = c.finishMessage;
      if (c.safetyRatings) agg.safetyRatings = c.safetyRatings;
    }
    return { agg, push };
  }

  // ------------------------------------------------------------------ transports
  async function readError(res) {
    let text = ''; let json = null;
    try { text = await res.text(); json = JSON.parse(text); } catch (e) { /* not JSON */ }
    return classify(res.status, json, text && text.slice(0, 400));
  }

  function raceAbort(promise, signal, onAbort) {
    if (!signal) return promise;
    if (signal.aborted) {
      if (onAbort) try { onAbort(); } catch (e) { /* ignore */ }
      return Promise.reject(abortError());
    }
    return new Promise((resolve, reject) => {
      const abort = () => {
        if (onAbort) try { onAbort(); } catch (e) { /* ignore */ }
        reject(abortError());
      };
      signal.addEventListener('abort', abort, { once: true });
      promise.then(
        (v) => { signal.removeEventListener('abort', abort); resolve(v); },
        (e) => { signal.removeEventListener('abort', abort); reject(e); }
      );
    });
  }

  /** Real HTTP transport. Calls onFrame(GenerateContentResponse) per SSE frame (or once for unary). */
  async function httpTransport(body, { stream, signal, onFrame, model }) {
    const url = `${cfg.baseUrl}/${modelPath(model)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;
    let res;
    const headers = { 'Content-Type': 'application/json' };
    try {
      res = await raceAbort(fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal }), signal);
    } catch (e) { if (e instanceof ApiError) throw e; if (signal && signal.aborted) throw abortError(); throw networkError(e); }
    if (!res.ok) throw await readError(res);
    if (!stream) { const j = await raceAbort(res.json(), signal); onFrame(j); return; }
    if (!res.body || !res.body.getReader) { // very old browsers: parse whole SSE text
      parseSSE(await raceAbort(res.text(), signal), onFrame); return;
    }
    const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
    const cancelReader = () => { try { reader.cancel().catch(() => {}); } catch (e) { /* ignore */ } };
    try {
      for (;;) {
        const { value, done } = await raceAbort(reader.read(), signal, cancelReader);
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
          const block = buf.slice(0, idx); buf = buf.slice(idx).replace(/^\r?\n\r?\n/, '');
          handleSSEBlock(block, onFrame);
        }
      }
      if (buf.trim()) handleSSEBlock(buf, onFrame);
    } catch (e) {
      if (e instanceof ApiError) throw e;
      if (signal && signal.aborted) throw abortError();
      throw networkError(e);
    }
  }
  function handleSSEBlock(block, onFrame) {
    const data = block.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n');
    if (!data || data === '[DONE]') return;
    let j; try { j = JSON.parse(data); } catch (e) { return; }
    if (j && j.error) throw classify(j.error.code || 500, j);
    onFrame(j);
  }
  function parseSSE(text, onFrame) { text.split(/\r?\n\r?\n/).forEach(b => handleSSEBlock(b, onFrame)); }

  function transport() { return cfg.demo && GP3.mock ? GP3.mock.transport : httpTransport; }

  /**
   * Generate content. Returns the aggregated response:
   * { parts, groundingMetadata, urlContextMetadata, usageMetadata, modelVersion, finishReason, promptFeedback, latencyMs, ttfbMs }
   * onUpdate(agg) is called after each frame (streaming) for progressive rendering.
   */
  async function generate(body, { stream = true, signal, onUpdate, model } = {}) {
    const { agg, push } = createAggregator();
    const t0 = performance.now(); let ttfb = 0;
    if (GP3.api.onRequest) try { GP3.api.onRequest(body, { stream, model: model || cfg.model }); } catch (e) { /* dev hook */ }
    await transport()(body, {
      stream, signal, model,
      onFrame: (resp) => { if (!ttfb) ttfb = performance.now() - t0; push(resp); if (onUpdate) onUpdate(agg); },
    });
    if (signal && signal.aborted) throw abortError();
    agg.latencyMs = Math.round(performance.now() - t0); agg.ttfbMs = Math.round(ttfb);
    return agg;
  }

  /**
   * Call the server-side Gemini Interactions API proxy (/api/gemini/interactions) for native hard-masking.
   * All @google/genai GoogleGenAI instantiations stay strictly server-side.
   */
  async function interact(body, { signal, onUpdate, model } = {}) {
    const t0 = performance.now();
    const pubModel = model || (body && body.model) || cfg.model;
    if (GP3.api.onRequest) try { GP3.api.onRequest(body, { stream: false, model: pubModel, api: 'interactions' }); } catch (e) { /* dev hook */ }

    let resp;
    if (cfg.demo && GP3.mock && typeof GP3.mock.interact === 'function') {
      resp = await GP3.mock.interact(body, { signal, model: pubModel });
    } else {
      const isDirect = cfg.baseUrl === DIRECT_BASE;
      const wireBody = Object.assign({}, body, { model: modelId(pubModel) }, isDirect ? { store: false } : null);
      const url = isDirect ? `${DIRECT_BASE}/interactions` : '/api/gemini/interactions';
      const headers = isDirect
        ? { 'Content-Type': 'application/json', 'Api-Revision': '2026-05-20' }
        : { 'Content-Type': 'application/json' };
      let res;
      try {
        res = await raceAbort(fetch(url, { method: 'POST', headers, body: JSON.stringify(wireBody), signal }), signal);
      } catch (e) {
        if (e instanceof ApiError) throw e;
        if (signal && signal.aborted) throw abortError();
        throw networkError(e);
      }
      if (!res.ok) throw await readError(res);
      resp = await raceAbort(res.json(), signal);
    }

    if (signal && signal.aborted) throw abortError();
    const agg = parseInteraction(resp);
    agg.latencyMs = Math.round(performance.now() - t0);
    agg.ttfbMs = agg.latencyMs;
    if (onUpdate) onUpdate(agg);
    return agg;
  }

  // ------------------------------------------------------------------ model metadata
  async function getJSON(path, signal) {
    let res;
    try { res = await raceAbort(fetch(`${cfg.baseUrl}/${path}`, { signal }), signal); }
    catch (e) { if (e instanceof ApiError) throw e; if (signal && signal.aborted) throw abortError(); throw networkError(e); }
    if (!res.ok) throw await readError(res);
    return raceAbort(res.json(), signal);
  }

  /** Validate key + model access: GET models/{model}. Resolves model info or throws ApiError. */
  async function validate({ model, signal } = {}) {
    if (cfg.demo && GP3.mock) return GP3.mock.validate(model || cfg.model);
    return getJSON(modelPath(model), signal);
  }
  /** Validate the public model ID; if this key can't see it yet, validate and alias the fallback ID instead. */
  async function resolveModel(publicId, fallback, { signal } = {}) {
    const pub = String(publicId || cfg.model).replace(/^models\//, ''); delete cfg.aliases[pub];
    try { return await validate({ model: pub, signal }); }
    catch (e) {
      const fb = String(fallback || '').trim().replace(/^models\//, '');
      if (!fb || fb === pub || !['not_found', 'no_access'].includes(e.kind)) throw e;
      let info; try { info = await validate({ model: fb, signal }); } catch (e2) { throw e; }
      cfg.aliases[pub] = fb; return info;
    }
  }
  function isImageModel(m) { return /image|nano-banana|imagen/i.test(m.id + ' ' + m.displayName) && (m.methods.length === 0 || m.methods.includes('generateContent')); }

  GP3.api = { cfg, configure, ApiError, classify, httpError, networkError, abortError, generationConfig, toolsFromSettings, buildBody,
    MASK_ALLOWED_SIZES, clampMaskSize, buildInteractionBody, parseInteraction,
    historyContent, createAggregator, generate, interact, validate, resolveModel, isImageModel, modelId, modelPath, publicModel, onRequest: null };
})();

