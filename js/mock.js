/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/

/* Nano Banana 3 Playground — demo-mode transport (owned by core).
 * Classic script. Exposes window.GP3.mock.
 *
 * Plugs into GP3.api as a transport with the same signature as the HTTP transport, so every UI path
 * (streaming, thoughts, images, code execution, grounding, URL context, errors, preview-field fallback)
 * runs exactly as it does against the real API. Images come from ./assets and are re-rendered to the
 * requested aspect ratio / size tier so dims chips are truthful.
 *
 * Magic words (in the prompt) to exercise error paths: demo:403  demo:429  demo:400  demo:500  demo:network  demo:safety  demo:unknown
 */
(function () {
  const GP3 = (window.GP3 = window.GP3 || {});
  const A = 'assets/';
  const cache = new Map();

  const LAYER_LAYOUT = [ // positions on the 896×1200 "Slow Mornings" poster canvas (person-free to avoid recitation)
    { name: 'Background', src: 'slow_clean_plate.jpg', x: 0, y: 0, w: 896, h: 1200 },
    { name: 'Sun', src: 'slow_sun.png', x: 268, y: 300, w: 360, h: 360 },
    { name: 'Mug', src: 'slow_mug.png', x: 173, y: 640, w: 550, h: 419 },
    { name: 'Headline text', src: 'slow_headline.png', x: 108, y: 96, w: 680, h: 192 },
    { name: 'Tagline', src: 'slow_tagline.png', x: 140, y: 1112, w: 616, h: 27 },
  ];

  // ------------------------------------------------------------ helpers
  function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) return reject(GP3.api.abortError());
      const t = setTimeout(resolve, ms);
      if (signal) signal.addEventListener('abort', () => { clearTimeout(t); reject(GP3.api.abortError()); }, { once: true });
    });
  }
  function jitter(ms) { return Math.round(ms * (0.8 + Math.random() * 0.4)); }
  function sig() { let s = ''; const c = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'; for (let i = 0; i < 184; i++) s += c[(Math.random() * 64) | 0]; return 'Ci' + s + '=='; }

  let assetDataP = null;
  function ensureAssetData() {
    if (GP3.assetData) return Promise.resolve();
    if (!assetDataP) assetDataP = new Promise((res) => { const sc = document.createElement('script'); sc.src = 'js/assets-data.js'; sc.onload = sc.onerror = () => res(); document.head.appendChild(sc); });
    return assetDataP;
  }
  async function asset(name) {
    if (cache.has(name)) return cache.get(name);
    const p = (async () => {
      try {
        const r = await fetch(A + name); if (!r.ok) throw new Error('fetch');
        return await GP3.img.fileToDataURL(await r.blob());
      } catch (e) {
        // Sandboxed host (opaque origin): same-server images are cross-origin → use the embedded bundle.
        await ensureAssetData();
        if (GP3.assetData && GP3.assetData[name]) return GP3.assetData[name];
        // file:// without fetch access → draw through a canvas
        const im = await GP3.img.loadImage(A + name); const c = GP3.img.canvasOf(im.naturalWidth, im.naturalHeight);
        c.getContext('2d').drawImage(im, 0, 0); return c.toDataURL(/\.png$/.test(name) ? 'image/png' : 'image/jpeg', 0.92);
      }
    })();
    cache.set(name, p); return p;
  }

  /** Cover-crop `src` to the aspect ratio and render at the size-tier dims. */
  async function render(src, { aspect, tier, alpha = false, filter = '' }) {
    const im = await GP3.img.loadImage(src); const W = im.naturalWidth, H = im.naturalHeight;
    const ar = aspect && aspect !== 'auto' ? aspect : GP3.img.closestAspectRatio(W, H);
    const t = tier === '8K' ? '4K' : (tier || '1K');
    let { w, h } = GP3.img.outputDims(ar, t);
    if (!aspect || aspect === 'auto') { const s = Math.sqrt((w * h) / (W * H)); w = Math.round(W * s / 16) * 16; h = Math.round(H * s / 16) * 16; }
    const c = GP3.img.canvasOf(w, h); const x = c.getContext('2d');
    x.imageSmoothingQuality = 'high'; if (filter) x.filter = filter;
    const r = Math.max(w / W, h / H); const dw = W * r, dh = H * r;
    if (alpha) { const r2 = Math.min(w / W, h / H) * 0.92; const aw = W * r2, ah = H * r2; x.drawImage(im, (w - aw) / 2, (h - ah) / 2, aw, ah); }
    else x.drawImage(im, (w - dw) / 2, (h - dh) / 2, dw, dh);
    const mime = alpha ? 'image/png' : 'image/jpeg';
    return GP3.img.splitDataURL(c.toDataURL(mime, 0.9));
  }

  async function layerPart(L) {
    const im = await GP3.img.loadImage(await asset(L.src)); const c = GP3.img.canvasOf(896, 1200); const x = c.getContext('2d');
    x.drawImage(im, L.x, L.y, L.w, L.h);
    return GP3.img.splitDataURL(c.toDataURL(L.name === 'Background' ? 'image/jpeg' : 'image/png', 0.9));
  }

  // SVG_LAYERING demo: one self-contained SVG (raster layers as data: <image>s, text as vector) + flattened PNG.
  function b64Text(s) { const u8 = new TextEncoder().encode(s); let bin = ''; for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(bin); }
  async function svgLayersDemo() {
    const img = async (L) => `<image href="${await asset(L.src)}" x="${L.x}" y="${L.y}" width="${L.w}" height="${L.h}" preserveAspectRatio="none"/>`;
    const [bg, sun, mug] = LAYER_LAYOUT;
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 896 1200" width="896" height="1200">' +
      '<style>@import url(\'https://fonts.googleapis.com/css2?family=Lora:wght@700&amp;family=Lato:wght@400&amp;display=swap\');' +
      '.hl{font-family:Lora,Georgia,serif;font-weight:700;font-size:92px;letter-spacing:14px;fill:#3b2016}' +
      '.tg{font-family:Lato,Arial,sans-serif;font-size:20px;letter-spacing:4px;fill:#4a3328}</style>' +
      `<g id="background">${await img(bg)}</g>` +
      `<g id="sun">${await img(sun)}</g>` +
      `<g id="mug">${await img(mug)}</g>` +
      '<g id="headline"><text class="hl" x="448" y="165" text-anchor="middle">SLOW</text><text class="hl" x="448" y="262" text-anchor="middle">MORNINGS</text></g>' +
      '<g id="tagline"><text class="tg" x="448" y="1133" text-anchor="middle">HAND-THROWN STONEWARE · SPRING 2027</text></g>' +
      '</svg>';
    const forRender = GP3.layers && GP3.layers.inlineFonts ? await GP3.layers.inlineFonts(svg) : svg; // fonts load like the server render
    const im = await GP3.img.loadImage('data:image/svg+xml;base64,' + b64Text(forRender));
    const c = GP3.img.canvasOf(896, 1200); c.getContext('2d').drawImage(im, 0, 0, 896, 1200);
    return { svg: { mimeType: 'image/svg+xml', data: b64Text(svg) }, png: GP3.img.splitDataURL(c.toDataURL('image/png')) };
  }

  function lastUser(body) { const cs = body.contents || []; for (let i = cs.length - 1; i >= 0; i--) if (cs[i].role !== 'model') return cs[i]; return { parts: [] }; }
  function lastModelImage(body) {
    const cs = body.contents || [];
    for (let i = cs.length - 1; i >= 0; i--) if (cs[i].role === 'model') { const p = (cs[i].parts || []).filter(p => p.inlineData).pop(); if (p) return p.inlineData; }
    return null;
  }
  function err(status, statusText, message, reason) {
    const details = reason ? [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'googleapis.com' }] : [];
    return GP3.api.httpError(status, { error: { code: status, message, status: statusText, details } });
  }
  function words(s) { return Math.max(1, Math.round(s.split(/\s+/).length * 1.3)); }

  // ------------------------------------------------------------ scenario planning
  async function plan(body) {
    const u = lastUser(body); const parts = u.parts || [];
    const text = parts.filter(p => typeof p.text === 'string').map(p => p.text).join('\n');
    const imgs = parts.filter(p => p.inlineData).map(p => p.inlineData);
    const gc = body.generationConfig || {}; const ic = gc.imageConfig || {};
    const tools = body.tools || []; const has = k => tools.some(t => t[k]);
    const search = tools.find(t => t.googleSearch); const imageSearch = !!(search && search.googleSearch.searchTypes && search.googleSearch.searchTypes.imageSearch);
    const webSearch = !!(search && (!search.googleSearch.searchTypes || search.googleSearch.searchTypes.webSearch));
    const t = text.toLowerCase();
    const aspect = ic.aspectRatio || 'auto'; const tier = ic.imageSize || '1K';
    const imageOnly = (gc.responseModalities || []).length === 1;

    // Error paths
    if (/demo:network/.test(t)) return { error: GP3.api.networkError(new Error('Failed to fetch')) };
    if (/demo:403/.test(t)) return { error: err(403, 'PERMISSION_DENIED', 'Your project does not have access to model ' + GP3.api.cfg.model + '. Please request access.') };
    if (/demo:429/.test(t)) return { error: err(429, 'RESOURCE_EXHAUSTED', 'Resource has been exhausted (e.g. check quota). Quota exceeded for image generation requests per minute.') };
    if (/demo:400/.test(t)) return { error: err(400, 'INVALID_ARGUMENT', "Invalid value at 'generation_config.thinking_config.thinking_level' (type.googleapis.com/google.ai.generativelanguage.v1beta.ThinkingConfig.ThinkingLevel), \"ULTRA\"") };
    if (/demo:500/.test(t)) return { error: err(500, 'INTERNAL', 'An internal error has occurred. Please retry or report in https://developers.generativeai.google/guide/troubleshooting') };
    // Preview fields aren't live in the API yet — mirror the real 400 so the fallback path is exercised.
    if (ic.background) return { error: err(400, 'INVALID_ARGUMENT', 'Invalid JSON payload received. Unknown name "background" at \'generation_config.image_config\': Cannot find field.') };
    if (ic.task === 'SVG_LAYERING' && GP3.mock.svgError) return { error: err(400, 'INVALID_ARGUMENT', 'image_config.task SVG_LAYERING is not supported for model ' + GP3.api.cfg.model + '.') };
    if (ic.task === 'SVG_LAYERING') {
      const P0 = { thoughts: [], out: [], meta: {}, delay: 2.4 };
      P0.thoughts.push('**Planning the layers**\n\nA flat backdrop with the arch, the sun disc, the mug, the two-line serif headline and the tagline. Text stays as editable vector type.');
      P0.thoughts.push('**Building the SVG**\n\nEach raster element becomes its own image layer at its original position; the headline and tagline are set as SVG text.');
      const r = await svgLayersDemo();
      P0.out.push({ text: 'Here is the poster as an editable SVG with 5 layers: background, sun, mug, headline and tagline.' });
      P0.out.push({ img: r.svg, noSig: true });
      P0.out.push({ img: r.png });
      return P0;
    }
    if (ic.task && ic.task !== 'UPSCALE') return { error: err(400, 'INVALID_ARGUMENT', 'Invalid JSON payload received. Unknown name "task" at \'generation_config.image_config\': Cannot find field.') };
    if (tier === '8K') return { error: err(400, 'INVALID_ARGUMENT', "Invalid value at 'generation_config.image_config.image_size': 8K is not supported for this model.") };

    const P = { thoughts: [], out: [], meta: {}, delay: 1.0 };
    const think = (title, body2) => P.thoughts.push(`**${title}**\n\n${body2}`);

    if (/demo:safety/.test(t)) {
      think('Reviewing the request', 'Checking the prompt against image safety policies before composing.');
      P.finishReason = 'IMAGE_SAFETY'; P.finishMessage = 'Unable to show the generated image. The image was filtered out because it violated Google\'s Generative AI Prohibited Use policy.'; return P;
    }
    if ((/upscale this image/.test(t) || ic.task === 'UPSCALE') && imgs[0]) {
      P.delay = tier === '4K' ? 1.8 : 1.2; P.imageOnly = true;
      const alpha = await GP3.img.hasAlpha(GP3.img.b64ToDataURL(imgs[0].mimeType, imgs[0].data));
      P.out.push({ img: await render(GP3.img.b64ToDataURL(imgs[0].mimeType, imgs[0].data), { aspect, tier, alpha: false, filter: 'contrast(1.03) saturate(1.04)' }), alphaKeep: alpha });
      return P;
    }
    if (/\blayer:|decompos|into layers|separate layers/.test(t) && imgs[0]) {
      think('Identifying layers', 'I can see a headline, a tagline, a sun disc, the walking subject, and the desert backdrop. I\'ll reconstruct the background behind the subject as a clean plate.');
      think('Separating elements', 'Each element goes on its own transparent canvas at the original size and position so the stack recomposes exactly.');
      for (const L of LAYER_LAYOUT) { P.out.push({ text: `Layer: ${L.name}\n` }); P.out.push({ img: await layerPart(L) }); }
      P.out.push({ text: 'Split into 5 layers: Background (clean plate), Sun, Subject, Headline text and Tagline.' });
      P.delay = 2.2; return P;
    }
    if (imgs.length >= 2 && /annotat|mask|marked|numbered/.test(t)) {
      think('Reading the markup', 'Using the annotated guide to locate the marked region while keeping the rest of the room consistent.');
      think('Planning the edit', 'Matching the window light direction and the warm oak tones so the new element sits naturally in the room.');
      const base = imgs[0]; const src = GP3.img.b64ToDataURL(base.mimeType, base.data); const d = await GP3.img.size(src);
      const res = await GP3.img.resizeTo(await asset('maskv1_result.png'), d.w, d.h, 'image/jpeg', 0.9);
      P.out.push({ img: GP3.img.splitDataURL(res) });
      P.out.push({ text: 'Done — I changed only the marked area and kept the rest of the room as it was.' });
      return P;
    }
    if (/transparent background|alpha channel/.test(t)) {
      const person = /\b(person|portrait|woman|man|model wearing)\b/.test(t);
      think('Isolating the subject', 'Rendering the subject alone with clean, anti-aliased edges and no backdrop or cast shadow, so it drops onto any color.');
      P.out.push({ img: await render(await asset(person ? 'poster_subject_cutout.png' : 'mug_cutout.png'), { aspect, tier, alpha: true }) });
      P.out.push({ text: 'Here\'s the subject on a fully transparent background, ready to place on any page color.' });
      return P;
    }
    if (has('codeExecution')) {
      think('Planning the layout', 'The figures need to be exact, so I\'ll compute them with code instead of estimating bar heights, then typeset the headline, values and legend.');
      P.out.push({ code: { language: 'PYTHON', code: 'regions = ["NA", "EMEA", "APAC", "LATAM"]\nrevenue = [4.2, 3.1, 2.6, 0.9]  # $M\ntotal = sum(revenue)\nshare = [round(100 * v / total) for v in revenue]\nprint(f"total=${total:.1f}M share={share}")' } });
      P.out.push({ result: { outcome: 'OUTCOME_OK', output: 'total=$10.8M share=[39, 29, 24, 8]\n' } });
      P.out.push({ code: { language: 'PYTHON', code: 'heights = [round(560 * v / max(revenue)) for v in revenue]\nprint(heights)' } });
      P.out.push({ result: { outcome: 'OUTCOME_OK', output: '[560, 413, 347, 120]\n' } });
      P.out.push({ img: await render(await asset('codeexec_final.png'), { aspect: aspect === 'auto' ? '16:9' : aspect, tier }) });
      P.out.push({ text: 'Bars are drawn to scale from the computed values, and every number on the chart matches the data.' });
      if (webSearch || imageSearch) P.meta.grounding = grounding(t, imageSearch, webSearch);
      P.delay = 2.4; return P;
    }
    if (webSearch || imageSearch) {
      think('Searching for current information', 'Looking up the latest facts so the infographic reflects today\'s data rather than my training cutoff.');
      think('Composing the infographic', 'Using a clean editorial grid with one hero number and three supporting stats.');
      P.meta.grounding = grounding(t, imageSearch, webSearch);
      P.out.push({ img: await render(await asset('codeexec_final.png'), { aspect: aspect === 'auto' ? '16:9' : aspect, tier }) });
      P.out.push({ text: 'Built from the search results linked below. Sources are listed so you can verify every figure.' });
      P.delay = 1.6; return P;
    }
    if (has('urlContext')) {
      const urls = (text.match(/https?:\/\/[^\s)"']+/g) || ['https://store.google.com/']).slice(0, 3);
      think('Reading the page', `Pulling the product name, tagline and brand colors from ${urls[0]}.`);
      think('Designing the banner', 'Wide format, product on the right, headline set large on the left with generous negative space.');
      P.meta.url = { urlMetadata: urls.map(u2 => ({ retrievedUrl: u2, urlRetrievalStatus: 'URL_RETRIEVAL_STATUS_SUCCESS' })) };
      P.out.push({ img: await render(await asset('hero_product.jpg'), { aspect: aspect === 'auto' ? '21:9' : aspect, tier }) });
      P.out.push({ text: 'Launch banner based on the page content — headline, palette and product cues are taken from the URL.' });
      return P;
    }
    if (imgs.length >= 2) {
      think('Combining references', `Using ${imgs.length} reference images: the subject from one, the scene and light from another.`);
      think('Matching light and scale', 'Warm low sun from the right; I\'ll ground the subject with a soft contact shadow and match the haze.');
      P.out.push({ img: await render(await asset('slow_composite.jpg'), { aspect, tier }) });
      P.out.push({ text: 'Composited the references into one scene with matched lighting, perspective and color.' });
      P.delay = 1.4; return P;
    }
    if (imgs.length === 1 || lastModelImage(body)) {
      const src = imgs[0] || lastModelImage(body);
      think('Keeping what matters', 'Preserving identity, composition and framing; changing only what the instruction asks for.');
      P.out.push({ img: await render(GP3.img.b64ToDataURL(src.mimeType, src.data), { aspect, tier, filter: 'saturate(1.18) contrast(1.04) sepia(.12)' }) });
      P.out.push({ text: 'Updated the image while keeping the subject and composition consistent with the previous version.' });
      return P;
    }
    // Text → image
    const pick = /portrait|person|woman|headshot|character|face/.test(t) ? 'portrait_editorial.jpg'
      : /cafe|café|coffee|barista|bakery/.test(t) ? 'cafe_interior.jpg'
      : /living room|interior|sofa|room/.test(t) ? 'living_room.jpg'
      : /desert|dune|poster|solstice|sunset|morning|mug poster/.test(t) ? 'slow_composite.jpg'
      : /infographic|chart|diagram/.test(t) ? 'codeexec_final.png' : 'hero_product.jpg';
    think('Composing the shot', 'Setting the camera at eye level with a slightly long lens; the subject sits on the right third with room for copy.');
    think('Light and material', 'Late-afternoon sun raking across the surface so texture reads clearly; soft fill keeps the shadows open.');
    P.out.push({ img: await render(await asset(pick), { aspect, tier }) });
    if (/typograph|headline|text|hex|#[0-9a-f]{6}/.test(t)) P.out.push({ text: 'Typeset the headline exactly as written and matched the requested hex colors.' });
    else P.out.push({ text: 'Here\'s the image. Tell me what to change — lighting, framing, or the surface.' });
    void imageOnly; return P;
  }

  function grounding(t, imageSearch, webSearch) {
    const q = t.replace(/\s+/g, ' ').slice(0, 64).trim();
    const g = {
      webSearchQueries: webSearch ? [q.includes('weather') ? 'tokyo weather today' : q, 'latest figures ' + (q.split(' ').slice(0, 3).join(' '))] : [],
      groundingChunks: [
        { web: { uri: 'https://www.jma.go.jp/bosai/forecast/', title: 'jma.go.jp' } },
        { web: { uri: 'https://weather.com/weather/today/l/Tokyo', title: 'weather.com' } },
        { web: { uri: 'https://www.timeanddate.com/weather/japan/tokyo', title: 'timeanddate.com' } },
      ],
      groundingSupports: [{ segment: { startIndex: 0, endIndex: 40, text: 'Built from the search results linked below.' }, groundingChunkIndices: [0, 1] }],
      searchEntryPoint: { renderedContent: '<style>.c{display:flex;gap:6px;flex-wrap:wrap;font:13px Inter,Arial,sans-serif}.c a{border:1px solid #444;border-radius:999px;padding:4px 10px;color:#ddd;text-decoration:none;background:#222}@media (prefers-color-scheme: light){.c a{color:#222;background:#f4f5f5;border-color:#ddd}}</style><div class="c"><a href="https://www.google.com/search?q=tokyo+weather+today" target="_blank">tokyo weather today</a><a href="https://www.google.com/search?q=tokyo+forecast+this+week" target="_blank">tokyo forecast this week</a></div>' },
    };
    if (imageSearch) g.imageSearchQueries = ['tokyo skyline photo', 'shibuya crossing rain'];
    return g;
  }

  // ------------------------------------------------------------ transport
  async function transport(body, { stream, signal, onFrame, model }) {
    const P = await plan(body);
    await sleep(jitter(stream ? 350 : 500), signal);
    if (GP3.mock.hold && !stream) await sleep(1e9, signal);
    if (P.error) { if (P.error.kind === 'network') await sleep(400, signal); throw P.error; }
    const modelVersion = (model || GP3.api.cfg.model) + '-demo';
    const responseId = 'demo-' + Math.random().toString(36).slice(2, 10);
    const promptTokens = 0 | (JSON.stringify(body.contents).length > 20000 ? 560 * (body.contents.reduce((n, c) => n + (c.parts || []).filter(p => p.inlineData).length, 0)) + 40 : 48);
    const imgCount = P.out.filter(o => o.img && !o.noSig).length;
    const thoughtsTokens = P.thoughts.length ? P.thoughts.reduce((n, s) => n + words(s), 0) + 180 : 0;
    const textTokens = P.out.filter(o => o.text).reduce((n, o) => n + words(o.text), 0);
    const usage = { promptTokenCount: promptTokens, candidatesTokenCount: imgCount * 1120 + textTokens, thoughtsTokenCount: thoughtsTokens,
      totalTokenCount: promptTokens + imgCount * 1120 + textTokens + thoughtsTokens,
      candidatesTokensDetails: [{ modality: 'IMAGE', tokenCount: imgCount * 1120 }, { modality: 'TEXT', tokenCount: textTokens }].filter(d => d.tokenCount) };
    const includeThoughts = !!(body.generationConfig && body.generationConfig.thinkingConfig && body.generationConfig.thinkingConfig.includeThoughts);
    const imageOnly = (body.generationConfig.responseModalities || []).length === 1;

    // Build the full list of parts in emission order.
    const parts = []; let signed = false;
    if (includeThoughts) P.thoughts.forEach((th, i) => parts.push({ text: (i ? '\n\n' : '') + th, thought: true }));
    for (const o of P.out) {
      if (o.text) { if (!imageOnly || /^Layer:/.test(o.text)) parts.push({ text: o.text }); }
      else if (o.code) parts.push({ executableCode: o.code });
      else if (o.result) parts.push({ codeExecutionResult: o.result });
      else if (o.img) { const p = { inlineData: { mimeType: o.img.mimeType, data: o.img.data } }; if (!signed && !o.noSig) { p.thoughtSignature = sig(); signed = true; } parts.push(p); }
    }
    if (/demo:unknown/.test(JSON.stringify(lastUser(body)).toLowerCase())) parts.push({ futurePartType: { kind: 'preview', note: 'A part type this playground does not know yet' } });
    const cand = (ps, last) => {
      const c = { content: { role: 'model', parts: ps }, index: 0 };
      if (last) {
        c.finishReason = P.finishReason || 'STOP'; if (P.finishMessage) c.finishMessage = P.finishMessage;
        if (P.meta.grounding) c.groundingMetadata = P.meta.grounding;
        if (P.meta.url) c.urlContextMetadata = P.meta.url;
      }
      return c;
    };
    const frame = (ps, last) => { const f = { candidates: [cand(ps, last)], modelVersion, responseId }; if (last) f.usageMetadata = usage; return f; };

    if (!stream) {
      await sleep(jitter(1600 * P.delay), signal);
      onFrame(frame(parts, true)); return;
    }
    // Streaming: thoughts in chunks, code steps, then image whole, then text chunks.
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]; const last = i === parts.length - 1;
      if (p.thought) {
        const chunks = p.text.split(/(?<=\.\s)/);
        for (let j = 0; j < chunks.length; j++) { await sleep(jitter(260 * P.delay), signal); onFrame(frame([{ text: chunks[j], thought: true }], false)); }
      } else if (p.inlineData) {
        if (GP3.mock.hold) await sleep(1e9, signal); // dev: freeze mid-stream for screenshots (?hold=1)
        await sleep(jitter(900 * P.delay), signal); onFrame(frame([p], last));
      } else if (typeof p.text === 'string' && !/^Layer:/.test(p.text)) {
        const chunks = p.text.match(/.{1,28}(\s|$)/g) || [p.text];
        for (let j = 0; j < chunks.length; j++) { await sleep(jitter(70), signal); onFrame(frame([{ text: chunks[j] }], last && j === chunks.length - 1)); }
      } else { await sleep(jitter(p.executableCode ? 500 : 300) * P.delay, signal); onFrame(frame([p], last)); }
    }
    if (!parts.length) { await sleep(500, signal); onFrame(frame([], true)); }
    else if (P.finishReason) onFrame(frame([], true));
  }

  async function interact(body, { signal, model } = {}) {
    const items = Array.isArray(body && body.input) ? body.input : [];
    const text = items.filter(it => it && it.type === 'text' && typeof it.text === 'string').map(it => it.text).join('\n').toLowerCase();
    await sleep(jitter(380), signal);
    if (/demo:network/.test(text)) throw GP3.api.networkError(new Error('Failed to fetch'));
    if (/demo:403/.test(text)) throw err(403, 'PERMISSION_DENIED', 'Your project does not have access to model ' + (model || GP3.api.cfg.model) + '.');
    if (/demo:429/.test(text)) throw err(429, 'RESOURCE_EXHAUSTED', 'Quota exceeded for image editing requests per minute.');
    if (/demo:400/.test(text)) throw err(400, 'INVALID_ARGUMENT', 'Invalid Interactions API argument.');
    if (/demo:500/.test(text)) throw err(500, 'INTERNAL', 'An internal error has occurred.');

    const hasMeta = (it, ref) => it && it.type === 'image' && Array.isArray(it.annotations) &&
      it.annotations.some(a => a && a.type === 'image_metadata' && a.reference_type === ref);
    const baseItem = items.find(it => hasMeta(it, 'base_image'));
    const maskItem = items.find(it => hasMeta(it, 'mask'));
    if (!baseItem || !baseItem.data || !baseItem.mime_type) throw err(400, 'INVALID_ARGUMENT', 'Mask edit requires a base_image input with image_metadata annotation.');
    if (!maskItem || !maskItem.data || maskItem.mime_type !== 'image/png') throw err(400, 'INVALID_ARGUMENT', 'Mask edit requires a lossless image/png mask with image_metadata annotation.');

    const gc = (body && body.generation_config) || {};
    const ic = gc.image_config || {};
    if (ic.image_size && !['512', '1K', '2K'].includes(ic.image_size)) {
      throw err(400, 'INVALID_ARGUMENT', `Output size ${ic.image_size} is not supported in Strict Mask mode (max 2K).`);
    }
    if (ic.task === 'SVG_LAYERING') {
      throw err(400, 'INVALID_ARGUMENT', 'SVG layering is not supported in Strict Mask mode.');
    }

    await sleep(jitter(1100), signal);

    // Simulate the server model returning a hard-masked image at the exact base dimensions.
    const baseSrc = GP3.img.b64ToDataURL(baseItem.mime_type, baseItem.data);
    const maskSrc = GP3.img.b64ToDataURL(maskItem.mime_type, maskItem.data);
    const [baseIm, maskIm, demoIm] = await Promise.all([
      GP3.img.loadImage(baseSrc),
      GP3.img.loadImage(maskSrc),
      GP3.img.loadImage(await asset('maskv1_result.png')),
    ]);
    const W = baseIm.naturalWidth, H = baseIm.naturalHeight;
    const outC = GP3.img.canvasOf(W, H), ox = outC.getContext('2d');
    ox.drawImage(baseIm, 0, 0, W, H);
    const patchC = GP3.img.canvasOf(W, H), px = patchC.getContext('2d', { willReadFrequently: true });
    px.drawImage(demoIm, 0, 0, W, H);
    const maskC = GP3.img.canvasOf(W, H), mx = maskC.getContext('2d', { willReadFrequently: true });
    mx.drawImage(maskIm, 0, 0, W, H);
    const pData = px.getImageData(0, 0, W, H);
    const mData = mx.getImageData(0, 0, W, H).data;
    for (let i = 0; i < mData.length; i += 4) pData.data[i + 3] = mData[i] > 127 ? 255 : 0;
    px.putImageData(pData, 0, 0);
    ox.drawImage(patchC, 0, 0, W, H);
    const outImg = GP3.img.splitDataURL(outC.toDataURL('image/png'));

    const includeThoughts = gc.thinking_summaries !== 'none';
    const mods = Array.isArray(body && body.response_modalities) ? body.response_modalities.map(x => String(x).toLowerCase()) : ['image', 'text'];
    const imageOnly = mods.length === 1 && mods[0] === 'image';
    const steps = [];
    if (includeThoughts) {
      steps.push({
        type: 'thought',
        summary: [{ type: 'text', text: '**Applying native hard mask**\n\nEditing only the editable white region of the binary mask while leaving every locked pixel outside the mask untouched.' }],
      });
    }
    const content = [{ type: 'image', mime_type: outImg.mimeType, data: outImg.data }];
    if (!imageOnly) content.push({ type: 'text', text: 'Done — edited only the masked region using native Interactions API hard-masking.' });
    steps.push({ type: 'model_output', content });

    const thoughtTokens = includeThoughts ? 180 : 0;
    const textTokens = imageOnly ? 0 : 20;
    return {
      id: 'int-demo-' + Math.random().toString(36).slice(2, 10),
      status: 'completed',
      model: (model || body.model || GP3.api.cfg.model) + '-demo',
      steps,
      usage: {
        total_input_tokens: 1120,
        total_output_tokens: 1120 + textTokens,
        total_thought_tokens: thoughtTokens,
        total_tokens: 2240 + textTokens + thoughtTokens,
        output_tokens_by_modality: [
          { modality: 'image', tokens: 1120 },
          ...(textTokens ? [{ modality: 'text', tokens: textTokens }] : []),
        ],
      },
    };
  }

  async function validate(model) {
    await sleep(jitter(550));
    const m = (model || GP3.api.cfg.model).replace(/^models\//, '');
    return { name: 'models/' + m, displayName: m === 'gemini-nano-banana-3' ? 'Nano Banana 3' : m, version: 'demo', supportedGenerationMethods: ['generateContent', 'streamGenerateContent'] };
  }
  async function listModels() {
    await sleep(200);
    return GP3.store.MODEL_PRESETS.map(p => ({ id: p.id, displayName: p.name, description: p.note, methods: ['generateContent'] }));
  }

  GP3.mock = { transport, interact, validate, listModels, asset };
})();
