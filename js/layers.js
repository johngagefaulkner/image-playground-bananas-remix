/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/

/* Nano Banana 3 Playground — layer decomposition (owned by the layers builder).
 * Classic script. Exposes window.GP3.layers = { buildPrompt, parse, open }.
 * Depends on GP3.img (js/img.js). Styles: css/layers.css (kit.css tokens only).
 *
 *   GP3.layers.buildPrompt({count:'auto'|3|4|6}) -> string
 *   GP3.layers.parse(parts) -> [{name, src, mimeType}]            // background first
 *   GP3.layers.open({layers, name, width, height, onUseInPrompt, onClose}) -> {close()}
 *   GP3.layers.buildSvgPrompt({count}) -> string                  // for imageConfig.task = SVG_LAYERING
 *   GP3.layers.svgFromParts(parts) -> svg markup | null
 *   GP3.layers.parseSvg(svg, {width, height}) -> Promise<[{name, src, mimeType}]>  // background first
 */
(function () {
  'use strict';
  const GP3 = (window.GP3 = window.GP3 || {});

  // ======================================================================
  // Prompt
  // ======================================================================
  function buildPrompt(opts) {
    const count = (opts && opts.count) || 'auto';
    const n = count === 'auto' ? 0 : Math.max(2, Math.min(8, parseInt(count, 10) || 4));
    const countRule = n
      ? `Return exactly ${n} images in total: the background plate plus the ${n - 1} most important foreground ` +
        `element${n - 1 === 1 ? '' : 's'}. If there are more elements than that, group related ones (for example a headline ` +
        'and its subline) into one layer. If there are fewer, split the largest element into meaningful parts instead of inventing new content.'
      : 'Choose the number of layers yourself: return between 3 and 6 images in total (the background plate plus 2 to 5 ' +
        'foreground layers). Give every element a designer would want to move on its own its own layer, and keep tiny ' +
        'related details with their parent element instead of making near-empty layers.';
    return [
      'Split the attached image into separate, stackable layers, like the layered source file a designer would hand off.',
      '',
      'Output format (follow exactly):',
      '- One image per layer, ordered back to front.',
      '- Directly before each image, write a single line of text: `Layer: <short name>` (1 to 3 words, for example ' +
        '`Layer: Background`, `Layer: Woman`, `Layer: Headline text`). Write nothing else: no introduction, no explanations, no summary.',
      '',
      'First image, the background plate:',
      '- The full scene with every foreground element removed (people, objects, text and typography, logos), and the areas ' +
        'behind them filled in plausibly so the plate looks complete and natural on its own.',
      '- Keep lighting, perspective, color and texture identical to the original. Fully opaque.',
      '',
      'Each following image, one foreground element:',
      '- Exactly one distinct element (a person, an object, a block of text or typography, a logo) on a fully transparent ' +
        'background (PNG with alpha channel). No backdrop, no checkerboard pattern, no white or colored fill, no added shadow or glow.',
      '- The same canvas size as the original image, with the element at exactly the same position, scale and rotation as in ' +
        'the original, so stacking all layers in order reproduces the original image.',
      '- Reproduce the element faithfully, including exact text spelling, typeface, color and fine edges such as hair. ' +
        'If part of it was hidden behind another element, you may complete the hidden part.',
      '',
      countRule,
      '',
      'Do not add, remove, restyle or reinterpret anything else.',
    ].join('\n');
  }

  // ======================================================================
  // Parse
  // ======================================================================
  function flattenParts(x) {
    if (!x) return [];
    if (Array.isArray(x)) {
      const out = [];
      for (const p of x) {
        if (p && !p.text && !p.inlineData && !p.inline_data && (p.candidates || p.content || Array.isArray(p.parts))) out.push(...flattenParts(p));
        else if (p) out.push(p);
      }
      return out;
    }
    if (x.candidates) return flattenParts(((x.candidates[0] || {}).content || {}).parts || []);
    if (x.content) return flattenParts(x.content.parts || []);
    if (Array.isArray(x.parts)) return x.parts;
    return [];
  }

  function cleanName(raw) {
    let s = String(raw || '')
      .replace(/(\*\*|__|`)/g, '')
      .replace(/^[\s"'“”‘’*_]+|[\s"'“”‘’*_]+$/g, '');
    s = s.split(/\s[-–—|]\s/)[0];                       // "Sun — transparent PNG" -> "Sun"
    const noParen = s.replace(/\s*[([][^)\]]*[)\]]\s*$/, '').trim();
    if (noParen) s = noParen;                            // "Background (clean plate)" -> "Background"
    s = s.replace(/[\s.,;:!]+$/, '').replace(/\s+/g, ' ').trim();
    if (s.length > 40) s = s.slice(0, 40).replace(/\s+\S*$/, '') || s.slice(0, 40);
    if (!s || /^(image|png|transparent)$/i.test(s)) return '';
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  /** All `Layer: X` names in a block of text, in order. Tolerates markdown, numbering, merged lines. */
  function extractNames(text) {
    const names = [];
    const t = String(text || '').replace(/([^\n])[ \t]*(?=(?:\*\*|__)?\s*Layer\s*(?:#?\d*\s*[:：]|#?\d+\s*\())/gi, '$1\n');
    for (const line of t.split(/\r?\n/)) {
      let s = line.trim().replace(/^(?:#{1,6}\s*|>\s*|[-*•+]\s+|\d+[.)]\s+)+/, '').replace(/(\*\*|__|`)/g, '').trim();
      const m = /^layer\b\s*(?:#?\d+|[ivx]+(?=\s*[:：(\-–—.]))?\s*(?:[:：\-–—.]|(?=\())\s*(.+)$/i.exec(s);
      if (!m) continue;
      let v = m[1].trim();
      if (v.startsWith('(')) v = v.replace(/^\(\s*|\s*\)\s*:?$/g, '');
      const name = cleanName(v);
      if (name) names.push(name);
    }
    return names;
  }

  const BG_RE = /background|clean plate|plate|backdrop|scene|environment|bg\b/i;

  /**
   * parts: candidates[0].content.parts (or a whole GenerateContentResponse, or an array of streamed chunks).
   * Returns [{name, src, mimeType}] with the background first.
   */
  function parse(parts) {
    const list = flattenParts(parts).filter((p) => p && p.thought !== true);
    // Group into (text run, image run) segments so streamed text fragments are concatenated.
    const items = [];
    let textBuf = '', pendingNames = [], imgRun = [];
    const flushImages = () => {
      if (!imgRun.length) return;
      // More names than images: a plan list that ends by repeating a label → use the tail; otherwise the head.
      const n = imgRun.length;
      let names = pendingNames.slice();
      if (names.length > n) {
        const tail = names.slice(-n);
        names = names.slice(0, -n).some((x) => x.toLowerCase() === tail[0].toLowerCase()) ? tail : names.slice(0, n);
      }
      imgRun.forEach((im, i) => items.push({ name: names[i] || '', ...im }));
      imgRun = []; pendingNames = [];
    };
    for (const p of list) {
      const inline = p.inlineData || p.inline_data;
      if (typeof p.text === 'string') {
        if (imgRun.length) flushImages();
        textBuf += p.text;
        continue;
      }
      if (inline && inline.data) {
        if (textBuf) { pendingNames = pendingNames.concat(extractNames(textBuf)); textBuf = ''; }
        const mimeType = inline.mimeType || inline.mime_type || 'image/png';
        if (!/^image\//.test(mimeType)) continue;
        imgRun.push({ src: `data:${mimeType};base64,${inline.data}`, mimeType });
      }
    }
    flushImages();

    // Background first: if the first item isn't background-ish but a later one is, move it to the front.
    if (items.length > 1 && !BG_RE.test(items[0].name)) {
      const bi = items.findIndex((it, i) => i > 0 && BG_RE.test(it.name));
      if (bi > 0 && items[0].name) items.unshift(items.splice(bi, 1)[0]);
    }
    // Fallback names + de-duplication.
    const seen = {};
    return items.map((it, i) => {
      let name = it.name || (i === 0 ? 'Background' : `Layer ${i + 1}`);
      const k = name.toLowerCase();
      if (seen[k]) { seen[k]++; name = `${name} ${seen[k]}`; } else seen[k] = 1;
      return { name, src: it.src, mimeType: it.mimeType };
    });
  }

  // ======================================================================
  // SVG layers (imageConfig.task = "SVG_LAYERING")
  //   The API returns one image/svg+xml part with every layer inside it (raster layers as
  //   <image href="data:..."> elements, text as vector) followed by a flattened PNG.
  //   parseSvg() splits that SVG into editor layers: one per top-level drawable element.
  // ======================================================================
  function buildSvgPrompt(opts) {
    const count = (opts && opts.count) || 'auto';
    const n = count === 'auto' ? 0 : Math.max(2, Math.min(8, parseInt(count, 10) || 4));
    return [
      'Split the attached image into separate, editable SVG layers, like the layered source file a designer would hand off.',
      'Use a background layer plus one layer for each distinct element (people, objects, logos), and keep text as editable vector text.',
      n ? `Use exactly ${n} layers in total, including the background.` : 'Choose the number of layers yourself (usually 3 to 6).',
      'Give every layer a short descriptive id. Keep every element at the same position, scale and look as in the original.',
      'Do not add, remove, restyle or reinterpret anything.',
    ].join('\n');
  }

  /** First non-thought image/svg+xml part in a response, decoded to text (or null). */
  function svgFromParts(parts) {
    const p = flattenParts(parts).find((x) => x && x.thought !== true && (x.inlineData || x.inline_data) &&
      /^image\/svg\+xml/i.test((x.inlineData || x.inline_data).mimeType || (x.inlineData || x.inline_data).mime_type || ''));
    if (!p) return null;
    return decodeB64Text((p.inlineData || p.inline_data).data);
  }
  function decodeB64Text(b64) {
    const bin = atob(String(b64 || '').replace(/\s+/g, ''));
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return new TextDecoder('utf-8').decode(u8);
  }
  function encodeB64Text(s) {
    const u8 = new TextEncoder().encode(s); let bin = '';
    for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const XLINK_NS = 'http://www.w3.org/1999/xlink';
  const XMLNS_NS = 'http://www.w3.org/2000/xmlns/';
  const DRAWABLE = /^(g|image|rect|path|text|circle|ellipse|polygon|polyline|line|svg|switch|use)$/;
  const GROUPISH = /^(g|svg|switch)$/;
  const MAX_SVG_LAYERS = 16;

  const ALLOWED_SVG_TAGS = new Set([
    'svg', 'g', 'defs', 'title', 'desc', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
    'text', 'tspan', 'textpath', 'image', 'use', 'symbol', 'marker', 'style', 'clippath', 'mask',
    'lineargradient', 'radialgradient', 'stop', 'pattern', 'filter', 'fegaussianblur', 'feoffset',
    'fecolormatrix', 'fecomposite', 'feblend', 'feflood', 'femerge', 'femergenode', 'fedropshadow',
    'feimage', 'fedisplacementmap', 'fecomponenttransfer', 'fefuncr', 'fefuncg', 'fefuncb', 'fefunca',
    'femorphology', 'feturbulence', 'feconvolvematrix', 'fediffuselighting', 'fespecularlighting',
    'fedistantlight', 'fepointlight', 'fespotlight', 'fetile', 'switch',
  ]);
  const ALLOWED_SVG_ATTRS = new Set([
    'version', 'viewbox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'cx', 'cy', 'r', 'rx', 'ry',
    'd', 'points', 'transform', 'transform-origin', 'preserveaspectratio', 'id', 'class', 'data-name',
    'data-layer', 'aria-label', 'label', 'lang', 'fill', 'fill-opacity', 'fill-rule', 'stroke',
    'stroke-width', 'stroke-opacity', 'stroke-linecap', 'stroke-linejoin', 'stroke-dasharray',
    'stroke-dashoffset', 'stroke-miterlimit', 'opacity', 'display', 'visibility', 'color', 'stop-color',
    'stop-opacity', 'offset', 'gradientunits', 'gradienttransform', 'spreadmethod', 'fx', 'fy', 'fr',
    'patternunits', 'patterncontentunits', 'patterntransform', 'clip-path', 'clip-rule', 'clippathunits',
    'mask', 'maskunits', 'maskcontentunits', 'mask-type', 'masktype', 'filter', 'filterunits',
    'primitiveunits', 'stddeviation', 'dx', 'dy', 'in', 'in2', 'result', 'mode', 'operator', 'k1', 'k2',
    'k3', 'k4', 'type', 'values', 'flood-color', 'flood-opacity', 'scale', 'xchannelselector',
    'ychannelselector', 'edgemode', 'radius', 'tablevalues', 'slope', 'intercept', 'amplitude', 'exponent',
    'basefrequency', 'numoctaves', 'seed', 'stitchtiles', 'order', 'kernelmatrix', 'divisor', 'bias',
    'targetx', 'targety', 'kernelunitlength', 'preservealpha', 'surfacescale', 'diffuseconstant',
    'specularconstant', 'specularexponent', 'azimuth', 'elevation', 'z', 'pointsatx', 'pointsaty',
    'pointsatz', 'limitingconeangle', 'lighting-color', 'font-family', 'font-size', 'font-weight',
    'font-style', 'font-variant', 'font-stretch', 'letter-spacing', 'word-spacing', 'text-anchor',
    'text-decoration', 'dominant-baseline', 'alignment-baseline', 'baseline-shift', 'space', 'direction',
    'unicode-bidi', 'writing-mode', 'textlength', 'lengthadjust', 'startoffset', 'method', 'spacing',
    'side', 'refx', 'refy', 'markerwidth', 'markerheight', 'markerunits', 'orient', 'marker-start',
    'marker-mid', 'marker-end', 'mix-blend-mode', 'isolation', 'shape-rendering', 'image-rendering',
    'text-rendering', 'color-interpolation-filters', 'vector-effect', 'paint-order', 'pointer-events',
    'overflow', 'href',
  ]);
  const URL_REF_ATTRS = new Set(['fill', 'stroke', 'clip-path', 'mask', 'filter', 'marker-start', 'marker-mid', 'marker-end']);
  const RASTER_HREF_TAGS = new Set(['image', 'feimage']);
  const LOCAL_ID_HREF_TAGS = new Set(['use', 'feimage', 'textpath', 'lineargradient', 'radialgradient', 'pattern']);
  const RASTER_DATA_URI_RE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=\s]+$/i;
  const FONT_DATA_URI_RE = /^data:font\/(?:woff2|woff|ttf|otf);base64,[A-Za-z0-9+/=\s]+$/i;
  const LOCAL_ID_REF_RE = /^#[A-Za-z_][\w.-]*$/;
  const DOMPURIFY_SVG_URI_RE = /^(?:(?:#[A-Za-z_][\w.-]*|data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=\s]+)|(?:[^a-zA-Z]|[a-zA-Z][a-zA-Z0-9+.-]*(?:[^a-zA-Z0-9+.:-]|$))[\s\S]*)$/i;
  const DOMPURIFY_SVG_CONFIG = {
    PARSER_MEDIA_TYPE: 'image/svg+xml',
    USE_PROFILES: { svg: true, svgFilters: true },
    ADD_TAGS: ['use'],
    ADD_ATTR: ['xlink:href'],
    FORBID_TAGS: ['script', 'foreignObject', 'a', 'animate', 'animateTransform', 'animateMotion', 'set', 'iframe', 'object', 'embed'],
    ALLOWED_URI_REGEXP: DOMPURIFY_SVG_URI_RE,
    RETURN_DOM: true,
  };
  const LOCAL_URL_REF_RE = /^url\(\s*#[A-Za-z_][\w.-]*\s*\)$/;
  const MAX_SVG_USE_REFS = 64;
  const MAX_SVG_USE_DEPTH = 4;
  const MAX_SVG_USE_EXPANSIONS = 128;

  function tagNameOf(el) {
    return String((el && (el.localName || el.tagName)) || '').toLowerCase();
  }

  function isHiddenEl(el) {
    return el.getAttribute('display') === 'none' || el.getAttribute('visibility') === 'hidden';
  }
  function drawableKids(el) { return Array.from(el.children).filter((c) => DRAWABLE.test(tagNameOf(c)) && !isHiddenEl(c)); }

  function svgLayerName(els) {
    for (const el of els) {
      const t = Array.from(el.children).find((c) => tagNameOf(c) === 'title');
      const raw = (t && t.textContent) || el.getAttribute('inkscape:label') || el.getAttribute('data-name') ||
        el.getAttribute('data-layer') || el.getAttribute('aria-label') || el.getAttribute('id') || '';
      const nice = cleanName(String(raw).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_\-]+/g, ' ')
        .replace(/^\s*layer\s*\d*\s*[:.\-]?\s*/i, '').replace(/\s+\d+$/, ''));
      if (nice) return nice;
    }
    const el = els[0];
    const txt = (tagNameOf(el) === 'text' || !el.querySelector('image')) ? (el.textContent || '').replace(/\s+/g, ' ').trim() : '';
    if (txt) return cleanName(txt.length > 24 ? txt.slice(0, 24).replace(/\s+\S*$/, '') : txt) || 'Text';
    if (tagNameOf(el) === 'image' || el.querySelector('image')) return 'Image';
    return 'Shape';
  }

  /** No-op retained for backwards compatibility; inlineFontsForRaster() and loadScopedGoogleFont() handle strictly allowlisted Google Fonts URLs. */
  async function inlineFonts(svgText) {
    return String(svgText || '');
  }

  function removeAttrSafely(node, attr) {
    try {
      if (attr.namespaceURI && attr.localName) node.removeAttributeNS(attr.namespaceURI, attr.localName);
    } catch (_) { /* ignore */ }
    try { node.removeAttribute(attr.name); } catch (_) { /* ignore */ }
  }

  function decodeOneCssEscape(s, pos) {
    const n = s.length;
    if (pos + 1 >= n) return { ch: '', next: n };
    const c1 = s[pos + 1];
    if (c1 === '\r') {
      return { ch: '', next: pos + 2 < n && s[pos + 2] === '\n' ? pos + 3 : pos + 2 };
    }
    if (c1 === '\n' || c1 === '\f') {
      return { ch: '', next: pos + 2 };
    }
    if (/[0-9a-fA-F]/.test(c1)) {
      let j = pos + 1;
      while (j < n && j < pos + 7 && /[0-9a-fA-F]/.test(s[j])) j++;
      const hex = s.slice(pos + 1, j);
      if (j < n) {
        if (s[j] === '\r' && j + 1 < n && s[j + 1] === '\n') j += 2;
        else if (s[j] === ' ' || s[j] === '\t' || s[j] === '\n' || s[j] === '\r' || s[j] === '\f') j++;
      }
      const cp = parseInt(hex, 16);
      if (!cp || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        return { ch: '', next: j };
      }
      try { return { ch: String.fromCodePoint(cp), next: j }; } catch (_) { return { ch: '', next: j }; }
    }
    return { ch: c1, next: pos + 2 };
  }

  function encodeCanonicalCssStringChar(ch, activeQuote) {
    if (!ch || ch === '\0') return '';
    if (ch === activeQuote) return activeQuote === '"' ? '\\22 ' : '\\27 ';
    if (ch === '\\') return '\\5c ';
    if (ch === '\n') return '\\a ';
    if (ch === '\r') return '\\d ';
    if (ch === '\f') return '\\c ';
    const code = ch.charCodeAt(0);
    if ((code >= 0x01 && code <= 0x1f) || code === 0x7f) {
      return '\\' + code.toString(16) + ' ';
    }
    return ch;
  }

  function normalizeCssPass(str) {
    const s = String(str || '');
    const n = s.length;
    let out = '';
    let i = 0;
    let quote = null;
    while (i < n) {
      const ch = s[i];
      if (ch === '\0') { i++; continue; }
      if (quote) {
        if (ch === '\n' || ch === '\r' || ch === '\f') return null;
        if (ch === quote) {
          quote = null;
          out += ch;
          i++;
          continue;
        }
        if (ch === '\\') {
          const dec = decodeOneCssEscape(s, i);
          out += encodeCanonicalCssStringChar(dec.ch, quote);
          i = dec.next;
          continue;
        }
        out += encodeCanonicalCssStringChar(ch, quote);
        i++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        out += ch;
        i++;
        continue;
      }
      if (ch === '/' && i + 1 < n && s[i + 1] === '*') {
        const end = s.indexOf('*/', i + 2);
        out += ' ';
        i = end >= 0 ? end + 2 : n;
        continue;
      }
      if (ch === '\\') {
        const dec = decodeOneCssEscape(s, i);
        if (dec.ch && dec.ch !== '\\') out += dec.ch;
        i = dec.next;
        continue;
      }
      out += ch;
      i++;
    }
    if (quote) return null;
    return out;
  }

  function validateGoogleFontUrl(raw, allowGstatic) {
    const s = String(raw || '').trim();
    if (!s || /[\s'"()<>\\{}\x00-\x1f\x7f]/.test(s)) return null;
    if (/(?:\.\.|%2e|%5c)/i.test(s)) return null;
    let u;
    try { u = new URL(s); } catch (_) { return null; }
    if (u.protocol !== 'https:') return null;
    if (u.username || u.password || u.port) return null;
    const host = u.hostname.toLowerCase();
    if (u.pathname.includes('..') || u.pathname.includes(';')) return null;
    if (host === 'fonts.googleapis.com') {
      if (!/^\/css2?$/.test(u.pathname)) return null;
    } else if (allowGstatic && host === 'fonts.gstatic.com') {
      if (!/^\/s\/[A-Za-z0-9._\/-]+\.(?:woff2|woff|ttf|otf)$/i.test(u.pathname)) return null;
    } else {
      return null;
    }
    const href = u.href;
    if (!href || /[\s'"()<>\\{}\x00-\x1f\x7f]/.test(href)) return null;
    return href;
  }

  function extractCssImports(css, allowGoogleFonts, keptImports, seenImports) {
    let out = '';
    let i = 0;
    const n = css.length;
    let quote = null;
    while (i < n) {
      const ch = css[i];
      if (quote) {
        if (ch === '\\' && i + 1 < n) { out += ch + css[i + 1]; i += 2; continue; }
        out += ch;
        if (ch === quote || ch === '\n' || ch === '\r' || ch === '\f') quote = null;
        i++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        out += ch;
        i++;
        continue;
      }
      if (ch === '@' && (i === 0 || !/[a-zA-Z0-9_-]/.test(css[i - 1])) && /^@import(?=\s|['"]|url\s*\(|[^a-zA-Z0-9_-]|$)/i.test(css.slice(i))) {
        let j = i + 7;
        let q = null;
        let depth = 0;
        let end = -1;
        let stopBeforeBrace = false;
        while (j < n) {
          const c = css[j];
          if (q) {
            if (c === '\\' && j + 1 < n) { j += 2; continue; }
            if (c === q || c === '\n' || c === '\r' || c === '\f') q = null;
            j++;
            continue;
          }
          if (c === "'" || c === '"') { q = c; j++; continue; }
          if (c === '(') { depth++; j++; continue; }
          if (c === ')') { if (depth > 0) depth--; j++; continue; }
          if (depth === 0 && c === ';') { end = j; break; }
          if (depth === 0 && (c === '{' || c === '}')) { end = j; stopBeforeBrace = true; break; }
          j++;
        }
        if (q || depth > 0) return null;
        const body = css.slice(i + 7, end >= 0 ? end : n).trim();
        if (allowGoogleFonts && !stopBeforeBrace) {
          const m = /^url\(\s*(?:'([^']*)'|"([^"]*)"|([^\s'")]*))\s*\)$/i.exec(body) || /^(?:'([^']*)'|"([^"]*)")$/.exec(body);
          if (m) {
            const safe = validateGoogleFontUrl(m[1] ?? m[2] ?? m[3], false);
            if (safe && !seenImports.has(safe) && keptImports.length < 16) {
              seenImports.add(safe);
              keptImports.push(`@import url('${safe}');`);
            }
          }
        }
        i = end >= 0 ? (stopBeforeBrace ? end : end + 1) : n;
        continue;
      }
      out += ch;
      i++;
    }
    return out;
  }

  function stripUnsafeCssFunctions(css) {
    let out = '';
    let i = 0;
    const n = css.length;
    let quote = null;
    const fnRe = /^(?:expression|(?:-webkit-)?image-set|image|src|-moz-image-rect)\s*\(/i;
    while (i < n) {
      const ch = css[i];
      if (quote) {
        if (ch === '\\' && i + 1 < n) { out += ch + css[i + 1]; i += 2; continue; }
        out += ch;
        if (ch === quote || ch === '\n' || ch === '\r' || ch === '\f') quote = null;
        i++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        out += ch;
        i++;
        continue;
      }
      if (i === 0 || !/[a-zA-Z0-9_-]/.test(css[i - 1])) {
        const m = fnRe.exec(css.slice(i));
        if (m) {
          let j = i + m[0].length;
          let depth = 1;
          let q = null;
          while (j < n && depth > 0) {
            const c = css[j];
            if (q) {
              if (c === '\\' && j + 1 < n) { j += 2; continue; }
              if (c === q || c === '\n' || c === '\r' || c === '\f') q = null;
            } else if (c === "'" || c === '"') {
              q = c;
            } else if (c === '(') {
              depth++;
            } else if (c === ')') {
              depth--;
            }
            j++;
          }
          if (q || depth !== 0) return null;
          i = j;
          continue;
        }
      }
      out += ch;
      i++;
    }
    return out;
  }

  function rewriteCssUrls(css, allowGstaticUrls, allowFontDataUri) {
    let out = '';
    let i = 0;
    const n = css.length;
    let quote = null;
    const urlRe = /^url\s*\(/i;
    while (i < n) {
      const ch = css[i];
      if (quote) {
        if (ch === '\\' && i + 1 < n) { out += ch + css[i + 1]; i += 2; continue; }
        out += ch;
        if (ch === quote || ch === '\n' || ch === '\r' || ch === '\f') quote = null;
        i++;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        out += ch;
        i++;
        continue;
      }
      if (i === 0 || !/[a-zA-Z0-9_-]/.test(css[i - 1])) {
        const m = urlRe.exec(css.slice(i));
        if (m) {
          let j = i + m[0].length;
          let depth = 1;
          let q = null;
          while (j < n && depth > 0) {
            const c = css[j];
            if (q) {
              if (c === '\\' && j + 1 < n) { j += 2; continue; }
              if (c === q || c === '\n' || c === '\r' || c === '\f') q = null;
            } else if (c === "'" || c === '"') {
              q = c;
            } else if (c === '(') {
              depth++;
            } else if (c === ')') {
              depth--;
            }
            j++;
          }
          if (q || depth !== 0) return null;
          let inner = css.slice(i + m[0].length, j - 1).trim();
          if ((inner.startsWith("'") && inner.endsWith("'")) || (inner.startsWith('"') && inner.endsWith('"'))) {
            inner = inner.slice(1, -1).trim();
          }
          if (LOCAL_ID_REF_RE.test(inner)) {
            out += `url(${inner})`;
          } else if (RASTER_DATA_URI_RE.test(inner)) {
            out += `url('${inner.replace(/\s+/g, '')}')`;
          } else if (allowFontDataUri && FONT_DATA_URI_RE.test(inner)) {
            out += `url('${inner.replace(/\s+/g, '')}')`;
          } else if (allowGstaticUrls) {
            const safe = validateGoogleFontUrl(inner, true);
            out += (safe && safe.startsWith('https://fonts.gstatic.com/')) ? `url('${safe}')` : 'none';
          } else {
            out += 'none';
          }
          i = j;
          continue;
        }
      }
      out += ch;
      i++;
    }
    return out;
  }

  function sanitizeSvgCss(css, allowGoogleFonts, allowImports, allowFontDataUri) {
    let cur = String(css || '');
    if (!cur.trim()) return '';
    const keepImports = allowImports !== undefined ? !!allowImports : !!allowGoogleFonts;
    const keepFontData = allowFontDataUri !== undefined ? !!allowFontDataUri : !!allowGoogleFonts;
    const keptImports = [];
    const seenImports = new Set();
    for (let pass = 0; pass < 8; pass++) {
      const prev = cur;
      cur = normalizeCssPass(cur);
      if (cur === null) return '';
      cur = cur.replace(/<\/\s*style/gi, '');
      cur = extractCssImports(cur, keepImports, keptImports, seenImports);
      if (cur === null) return '';
      cur = cur.replace(/(^|[;{])\s*(?:-ms-behavior|behavior|-moz-binding)\s*:[^;{}]*(?:;)?/gi, '$1');
      cur = stripUnsafeCssFunctions(cur);
      if (cur === null) return '';
      cur = rewriteCssUrls(cur, !!allowGoogleFonts, keepFontData);
      if (cur === null) return '';
      if (cur === prev) {
        const body = cur.trim();
        const prefix = keepImports && keptImports.length ? keptImports.join('\n') : '';
        if (!prefix) return body;
        return body ? prefix + '\n' + body : prefix;
      }
    }
    return '';
  }

  /**
   * Strict XML allowlist sanitizer for SVG DOM trees.
   * Rejects script, foreignObject, a, animate*, set, iframe, object, embed,
   * any non-SVG namespace element, and any on* localName or prefixed attribute.
   * Restricts href / xlink:href strictly to base64 raster data URIs on <image>/<feImage>
   * and validated local #id refs on allowlisted reference elements, and sanitizes <style>/style CSS.
   */
  function sanitizeSvgTree(el) {
    if (!el || el.nodeType !== 1) return;
    const walk = (node, isRoot) => {
      const nodeLocal = String(node.localName || node.tagName || '').toLowerCase();
      if (nodeLocal === 'style') {
        let cssText = '';
        for (const child of Array.from(node.childNodes)) {
          if (child.nodeType === 3 || child.nodeType === 4) cssText += child.nodeValue || '';
          child.remove();
        }
        const safeCss = sanitizeSvgCss(cssText, true);
        if (!safeCss) {
          node.remove();
          return;
        }
        node.appendChild(node.ownerDocument.createTextNode(safeCss));
      } else {
        for (const child of Array.from(node.childNodes)) {
          if (child.nodeType === 1) {
            const local = String(child.localName || child.tagName || '').toLowerCase();
            const ns = child.namespaceURI;
            if (!ALLOWED_SVG_TAGS.has(local) || (ns && ns !== SVG_NS)) {
              child.remove();
              continue;
            }
            walk(child, false);
          } else if (child.nodeType === 7 || child.nodeType === 8) {
            // Strip processing instructions and comments.
            child.remove();
          }
        }
      }
      if (!node.attributes) return;
      for (const attr of Array.from(node.attributes)) {
        const rawName = String(attr.name || '');
        const attrLocal = String(attr.localName || rawName.split(':').pop() || '').toLowerCase();
        const attrNs = attr.namespaceURI || null;
        const val = String(attr.value || '');

        // Handle xmlns declarations explicitly.
        if (attrNs === XMLNS_NS || rawName === 'xmlns' || rawName.startsWith('xmlns:')) {
          const okXmlns = (rawName === 'xmlns' && val === SVG_NS) || (rawName === 'xmlns:xlink' && val === XLINK_NS);
          if (!isRoot || !okXmlns) removeAttrSafely(node, attr);
          continue;
        }
        // Reject any event handler (including prefixed forms like xml:onload).
        if (/^on/i.test(attrLocal) || /^on/i.test(rawName)) {
          removeAttrSafely(node, attr);
          continue;
        }
        // Sanitize inline style attributes (disallow @import and external URLs).
        if (attrLocal === 'style') {
          if (attrNs) {
            removeAttrSafely(node, attr);
            continue;
          }
          const safeStyle = sanitizeSvgCss(val, false);
          if (!safeStyle) removeAttrSafely(node, attr);
          else if (safeStyle !== val) node.setAttribute(rawName, safeStyle);
          continue;
        }
        // Restrict href / xlink:href / *:href strictly to base64 PNG/JPEG/WebP data URIs on
        // <image>/<feImage> or local #id fragment references on allowlisted elements.
        if (attrLocal === 'href' || /^xlink:href$/i.test(rawName)) {
          const trimmed = val.trim();
          const okHref = (RASTER_HREF_TAGS.has(nodeLocal) && RASTER_DATA_URI_RE.test(trimmed)) ||
            (LOCAL_ID_HREF_TAGS.has(nodeLocal) && LOCAL_ID_REF_RE.test(trimmed));
          if (!okHref) {
            removeAttrSafely(node, attr);
          } else if (trimmed !== val) {
            if (attrNs) node.setAttributeNS(attrNs, rawName, trimmed);
            else node.setAttribute(rawName, trimmed);
          }
          continue;
        }
        if (!ALLOWED_SVG_ATTRS.has(attrLocal)) {
          removeAttrSafely(node, attr);
          continue;
        }
        // Reject external, CSS-escaped, or scriptable functional references inside presentation attributes.
        if (URL_REF_ATTRS.has(attrLocal)) {
          if (attrNs) {
            removeAttrSafely(node, attr);
            continue;
          }
          let normVal = val;
          let converged = false;
          for (let pass = 0; pass < 4; pass++) {
            const next = normalizeCssPass(normVal);
            if (next === null) { normVal = null; break; }
            if (next === normVal) { converged = true; break; }
            normVal = next;
          }
          if (normVal === null || !converged || normVal.includes('\\')) {
            removeAttrSafely(node, attr);
            continue;
          }
          const trimmedNorm = normVal.trim();
          if (/(?:url|expression|(?:-webkit-)?image-set|image|src|-moz-image-rect)\s*\(/i.test(trimmedNorm)) {
            if (!LOCAL_URL_REF_RE.test(trimmedNorm)) {
              removeAttrSafely(node, attr);
              continue;
            }
          }
          if (trimmedNorm !== val) node.setAttribute(rawName, trimmedNorm);
        }
      }
    };
    walk(el, true);

    const idMap = new Map();
    const useEls = [];
    const feImageEls = [];
    const collectNodes = (node) => {
      if (!node || node.nodeType !== 1) return;
      const id = node.getAttribute('id');
      if (id && !idMap.has(id)) idMap.set(id, node);
      const local = String(node.localName || node.tagName || '').toLowerCase();
      if (local === 'use') useEls.push(node);
      else if (local === 'feimage') feImageEls.push(node);
      for (const child of Array.from(node.children || [])) collectNodes(child);
    };
    collectNodes(el);

    const isAncestorOrSelf = (anc, node) => {
      for (let cur = node; cur; cur = cur.parentNode) {
        if (cur === anc) return true;
      }
      return false;
    };
    const getUseHref = (u) => {
      const h1 = u.getAttribute('href');
      const h2 = u.getAttribute('xlink:href') || (u.getAttributeNS ? u.getAttributeNS(XLINK_NS, 'href') : null);
      if (h1 && h2 && h1 !== h2) return '';
      return h1 || h2 || '';
    };
    const collectDescendantUses = (node, out) => {
      for (const child of Array.from(node.children || [])) {
        if (child.nodeType !== 1) continue;
        const local = String(child.localName || child.tagName || '').toLowerCase();
        if (local === 'use') out.push(child);
        collectDescendantUses(child, out);
      }
    };

    let keptUseCount = 0;
    let totalExpansions = 0;
    for (const useEl of useEls) {
      if (!isAncestorOrSelf(el, useEl)) continue;
      if (keptUseCount >= MAX_SVG_USE_REFS) {
        useEl.remove();
        continue;
      }
      let localExpansions = 0;
      const validateUseChain = (curUse, depth, activeTargets, chainUses) => {
        if (depth > MAX_SVG_USE_DEPTH) return false;
        localExpansions++;
        if (localExpansions > MAX_SVG_USE_EXPANSIONS || totalExpansions + localExpansions > MAX_SVG_USE_EXPANSIONS) {
          return false;
        }
        const ref = getUseHref(curUse);
        if (!LOCAL_ID_REF_RE.test(ref)) return false;
        const target = idMap.get(ref.slice(1));
        if (!target || !isAncestorOrSelf(el, target)) return false;
        if (isAncestorOrSelf(target, curUse)) return false;
        if (activeTargets.has(target) || chainUses.some((cu) => isAncestorOrSelf(target, cu))) return false;

        const nextTargets = new Set(activeTargets);
        nextTargets.add(target);
        const nextChainUses = chainUses.concat(curUse);
        const nestedUses = [];
        if (String(target.localName || target.tagName || '').toLowerCase() === 'use') {
          nestedUses.push(target);
        }
        collectDescendantUses(target, nestedUses);
        for (const nested of nestedUses) {
          if (!validateUseChain(nested, depth + 1, nextTargets, nextChainUses)) return false;
        }
        return true;
      };

      if (!validateUseChain(useEl, 1, new Set(), [])) {
        useEl.remove();
      } else {
        keptUseCount++;
        totalExpansions += localExpansions;
      }
    }

    for (const feImg of feImageEls) {
      if (!isAncestorOrSelf(el, feImg)) continue;
      const h1 = feImg.getAttribute('href');
      const h2 = feImg.getAttribute('xlink:href') || (feImg.getAttributeNS ? feImg.getAttributeNS(XLINK_NS, 'href') : null);
      if (h1 && h2 && h1 !== h2) {
        feImg.remove();
        continue;
      }
      const ref = h1 || h2 || '';
      if (ref.startsWith('#')) {
        const target = LOCAL_ID_REF_RE.test(ref) ? idMap.get(ref.slice(1)) : null;
        if (!target || !isAncestorOrSelf(el, target) || isAncestorOrSelf(target, feImg)) {
          feImg.remove();
        }
      }
    }
  }

  /**
   * Parse and sanitize raw SVG markup: runs DOMPurify (XML mode preserving camelCase SVG names)
   * unconditionally when available, then parses via DOMParser and enforces sanitizeSvgTree() as
   * defense-in-depth. Returns safe serialized SVG XML, or '' if the input is not a valid SVG document.
   */
  function sanitizeSvgMarkup(svgText) {
    let raw = String(svgText || '').trim();
    if (!raw) return '';
    // Strip XML declarations / DOCTYPE / entity definitions before parsing to prevent entity tricks.
    raw = raw.replace(/^\s*(?:<\?xml[\s\S]*?\?>\s*)?/i, '').replace(/<!DOCTYPE[\s\S]*?>/gi, '');
    const parser = new DOMParser();
    if (typeof window !== 'undefined' && window.DOMPurify && typeof window.DOMPurify.sanitize === 'function') {
      try {
        const purified = window.DOMPurify.sanitize(raw, DOMPURIFY_SVG_CONFIG);
        const svgEl = purified && tagNameOf(purified) === 'svg'
          ? purified
          : (purified && typeof purified.querySelector === 'function' ? purified.querySelector('svg') : null);
        if (!svgEl) return '';
        raw = new XMLSerializer().serializeToString(svgEl);
      } catch (e) {
        console.warn('[layers] DOMPurify SVG sanitization failed', e);
        return '';
      }
    }
    const doc = parser.parseFromString(raw, 'image/svg+xml');
    const root = doc.documentElement;
    if (!root || root.localName !== 'svg' || doc.getElementsByTagName('parsererror').length) return '';
    sanitizeSvgTree(root);
    if (!root.getAttribute('xmlns')) root.setAttribute('xmlns', SVG_NS);
    return new XMLSerializer().serializeToString(root);
  }

  const CURATED_FONTS = [
    { name: 'Inter', spec: 'Inter:wght@400;500;600;700' },
    { name: 'Roboto', spec: 'Roboto:wght@400;500;700' },
    { name: 'Montserrat', spec: 'Montserrat:wght@400;500;600;700;800' },
    { name: 'Poppins', spec: 'Poppins:wght@400;500;600;700' },
    { name: 'Playfair Display', spec: 'Playfair+Display:ital,wght@0,400;0,600;0,700;1,400' },
    { name: 'Bitter', spec: 'Bitter:wght@400;500;600;700' },
    { name: 'Merriweather', spec: 'Merriweather:wght@400;700' },
    { name: 'Lora', spec: 'Lora:ital,wght@0,400;0,600;0,700;1,400' },
    { name: 'Oswald', spec: 'Oswald:wght@400;500;600;700' },
    { name: 'Bebas Neue', spec: 'Bebas+Neue' },
    { name: 'Anton', spec: 'Anton' },
    { name: 'Space Grotesk', spec: 'Space+Grotesk:wght@400;500;600;700' },
    { name: 'Syne', spec: 'Syne:wght@400;600;700;800' },
    { name: 'DM Sans', spec: 'DM+Sans:wght@400;500;700' },
    { name: 'Plus Jakarta Sans', spec: 'Plus+Jakarta+Sans:wght@400;500;600;700' },
    { name: 'Outfit', spec: 'Outfit:wght@400;500;600;700' },
    { name: 'Abril Fatface', spec: 'Abril+Fatface' },
    { name: 'Cinzel', spec: 'Cinzel:wght@400;600;700' },
    { name: 'Pacifico', spec: 'Pacifico' },
    { name: 'Caveat', spec: 'Caveat:wght@400;600;700' },
    { name: 'JetBrains Mono', spec: 'JetBrains+Mono:wght@400;500;700' },
  ];

  const MAX_INLINE_FONTS = 16;
  const MAX_FONT_BYTES = 2 * 1024 * 1024;
  const MAX_FONT_CSS_BYTES = 256 * 1024;
  const MAX_CSS_CACHE_ENTRIES = 32;
  const MAX_BINARY_CACHE_ENTRIES = 64;
  const FONT_FETCH_TIMEOUT_MS = 4000;
  const fontCssCache = new Map();
  const fontBinaryCache = new Map();
  const registeredFontFaces = new Set();
  const shadowLoadedFontUrls = typeof WeakMap === 'function' ? new WeakMap() : null;

  function cacheSetFifo(map, maxEntries, k, v) {
    if (!map.has(k) && map.size >= maxEntries) {
      const firstKey = map.keys().next().value;
      if (firstKey !== undefined) map.delete(firstKey);
    }
    map.set(k, v);
  }

  function googleFontCssUrlForFamily(family) {
    const clean = String(family || '').replace(/^['"]+|['"]+$/g, '').trim();
    if (!clean) return null;
    const found = CURATED_FONTS.find((f) => f.name.toLowerCase() === clean.toLowerCase());
    let spec = found ? found.spec : null;
    if (!spec) {
      if (!/^[A-Za-z0-9 _-]+$/.test(clean)) return null;
      spec = clean.replace(/\s+/g, '+');
    }
    return validateGoogleFontUrl(`https://fonts.googleapis.com/css2?family=${spec}&display=swap`, false);
  }

  function parseSafeGoogleFontFaces(cssText) {
    const rawBlocks = String(cssText || '').match(/@font-face\s*\{[^}]*\}/gi) || [];
    const safeBlocks = [];
    const faceDefs = [];
    for (const block of rawBlocks) {
      const braceStart = block.indexOf('{');
      const braceEnd = block.lastIndexOf('}');
      if (braceStart < 0 || braceEnd <= braceStart) continue;
      const body = block.slice(braceStart + 1, braceEnd);
      const decls = body.split(';');
      let family = '';
      let style = '';
      let weight = '';
      let display = '';
      let unicodeRange = '';
      const srcEntries = [];
      for (const decl of decls) {
        const colon = decl.indexOf(':');
        if (colon < 0) continue;
        const prop = decl.slice(0, colon).trim().toLowerCase();
        const val = decl.slice(colon + 1).trim();
        if (!val) continue;
        if (prop === 'font-family') {
          const fam = val.replace(/^['"]+|['"]+$/g, '').trim();
          if (/^[A-Za-z0-9 _-]+$/.test(fam)) family = fam;
        } else if (prop === 'font-style') {
          if (/^(?:normal|italic|oblique(?:\s+-?\d+(?:\.\d+)?deg)?)$/i.test(val)) style = val;
        } else if (prop === 'font-weight') {
          if (/^(?:normal|bold|[1-9]00(?:\s+[1-9]00)?|\d+(?:\.\d+)?(?:\s+\d+(?:\.\d+)?)?)$/i.test(val)) weight = val;
        } else if (prop === 'font-display') {
          if (/^(?:auto|block|swap|fallback|optional)$/i.test(val)) display = val;
        } else if (prop === 'unicode-range') {
          if (/^[U+0-9A-Fa-f?,\-\s]+$/.test(val)) unicodeRange = val;
        } else if (prop === 'src') {
          const srcPartRe = /url\(\s*(?:'([^']*)'|"([^"]*)"|([^)'"\s]+))\s*\)(?:\s*format\(\s*(?:'([^']*)'|"([^"]*)"|([^)'"\s]+))\s*\))?/gi;
          let sm;
          while ((sm = srcPartRe.exec(val)) !== null) {
            const rawFontUrl = (sm[1] || sm[2] || sm[3] || '').trim();
            const safeFontUrl = validateGoogleFontUrl(rawFontUrl, true);
            if (!safeFontUrl) continue;
            const rawFmt = (sm[4] || sm[5] || sm[6] || '').trim().toLowerCase();
            const safeFmt = /^(?:woff2|woff|truetype|opentype)$/.test(rawFmt) ? rawFmt : '';
            srcEntries.push(safeFmt ? `url('${safeFontUrl}') format('${safeFmt}')` : `url('${safeFontUrl}')`);
          }
        }
      }
      if (!family || !srcEntries.length) continue;
      const srcStr = srcEntries.join(', ');
      const lines = [`  font-family: '${family}';`];
      if (style) lines.push(`  font-style: ${style};`);
      if (weight) lines.push(`  font-weight: ${weight};`);
      if (display) lines.push(`  font-display: ${display};`);
      lines.push(`  src: ${srcStr};`);
      if (unicodeRange) lines.push(`  unicode-range: ${unicodeRange};`);
      safeBlocks.push(`@font-face {\n${lines.join('\n')}\n}`);
      const descriptors = {};
      if (weight) descriptors.weight = weight;
      if (style) descriptors.style = style;
      if (unicodeRange) descriptors.unicodeRange = unicodeRange;
      if (display) descriptors.display = display;
      faceDefs.push({ family, src: srcStr, descriptors });
    }
    return { safeCss: sanitizeSvgCss(safeBlocks.join('\n'), true), faceDefs };
  }

  async function loadScopedGoogleFont(url, shadowRoot) {
    const safeUrl = validateGoogleFontUrl(url, false);
    if (!safeUrl || typeof fetch !== 'function') return null;
    try {
      let cssText = fontCssCache.get(safeUrl);
      if (cssText == null) {
        const res = await fetchWithTimeout(safeUrl, FONT_FETCH_TIMEOUT_MS);
        if (!res || !res.ok) return null;
        const cssCl = parseInt(res.headers && res.headers.get ? res.headers.get('content-length') || '0' : '0', 10);
        if (cssCl > MAX_FONT_CSS_BYTES) return null;
        cssText = await res.text();
        if (!cssText || cssText.length > MAX_FONT_CSS_BYTES) return null;
        cacheSetFifo(fontCssCache, MAX_CSS_CACHE_ENTRIES, safeUrl, cssText);
      }
      const { safeCss, faceDefs } = parseSafeGoogleFontFaces(cssText);
      if (!safeCss || !faceDefs.length) return null;
      if (shadowRoot) {
        let seenUrls = shadowLoadedFontUrls ? shadowLoadedFontUrls.get(shadowRoot) : null;
        if (!seenUrls && shadowLoadedFontUrls) {
          seenUrls = new Set();
          shadowLoadedFontUrls.set(shadowRoot, seenUrls);
        }
        if (!seenUrls || !seenUrls.has(safeUrl)) {
          if (seenUrls) seenUrls.add(safeUrl);
          let styleEl = shadowRoot.querySelector('style[data-gp3-font-faces]');
          if (!styleEl) {
            styleEl = document.createElement('style');
            styleEl.setAttribute('data-gp3-font-faces', '1');
            shadowRoot.appendChild(styleEl);
          }
          styleEl.textContent = styleEl.textContent ? `${styleEl.textContent}\n${safeCss}` : safeCss;
        }
      }
      if (typeof FontFace === 'function' && typeof document !== 'undefined' && document.fonts && typeof document.fonts.add === 'function') {
        for (const def of faceDefs) {
          const key = `${def.family}|${def.descriptors.weight || ''}|${def.descriptors.style || ''}|${def.descriptors.unicodeRange || ''}|${def.src}`;
          if (registeredFontFaces.has(key)) continue;
          registeredFontFaces.add(key);
          try {
            const face = new FontFace(`"${def.family}"`, def.src, def.descriptors);
            document.fonts.add(face);
          } catch (_) { /* ignore malformed descriptor */ }
        }
      }
      return safeUrl;
    } catch (e) {
      console.warn('[layers] could not load scoped Google Font stylesheet', e);
      return null;
    }
  }

  function waitForFontsWithTimeout(fontPromises, timeoutMs) {
    const list = Array.isArray(fontPromises) ? fontPromises.filter(Boolean) : [];
    const allP = Promise.allSettled(list).then(() => new Promise((res) => {
      const waitReady = () => {
        if (typeof document !== 'undefined' && document.fonts && document.fonts.ready) {
          document.fonts.ready.then(res, res);
        } else {
          res();
        }
      };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(waitReady);
      else setTimeout(waitReady, 0);
    }));
    const timerP = new Promise((res) => setTimeout(res, timeoutMs || 1500));
    return Promise.race([allP, timerP]);
  }

  function extractGoogleFontImports(css) {
    const kept = [], seen = new Set();
    const rest = extractCssImports(String(css || ''), true, kept, seen);
    return { imports: Array.from(seen), rest: rest == null ? '' : rest };
  }

  function ensureSvgFontImport(svgRoot, url) {
    const safeUrl = validateGoogleFontUrl(url, false);
    if (!safeUrl || !svgRoot) return;
    let styleEl = svgRoot.querySelector('style');
    if (!styleEl) {
      let defs = svgRoot.querySelector('defs');
      if (!defs) {
        defs = (svgRoot.ownerDocument || document).createElementNS(SVG_NS, 'defs');
        svgRoot.insertBefore(defs, svgRoot.firstChild);
      }
      styleEl = (svgRoot.ownerDocument || document).createElementNS(SVG_NS, 'style');
      defs.insertBefore(styleEl, defs.firstChild);
    }
    const cur = styleEl.textContent || '';
    if (cur.includes(safeUrl)) return;
    styleEl.textContent = sanitizeSvgCss(`@import url('${safeUrl}');\n${cur}`, true);
  }

  async function fetchWithTimeout(url, timeoutMs) {
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
    try {
      return await fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: ctrl ? ctrl.signal : undefined });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function arrayBufferToB64(buf) {
    const u8 = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < u8.length; i += 0x8000) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  /**
   * Rasterization-only helper: resolves validated Google Fonts @import rules into base64 @font-face
   * data URIs so SVG-in-<img> canvas rendering renders custom web fonts identically to the live board.
   */
  async function inlineFontsForRaster(svgText) {
    const base = sanitizeSvgMarkup(svgText);
    if (!base) return '';
    if (typeof fetch !== 'function') return base;
    try {
      const doc = new DOMParser().parseFromString(base, 'image/svg+xml');
      const root = doc.documentElement;
      if (!root || root.localName !== 'svg' || doc.getElementsByTagName('parsererror').length) return base;
      const styleEls = Array.from(root.querySelectorAll('style'));
      if (!styleEls.length) return base;
      let fetchedFontCount = 0;
      let inlinedFontCount = 0;
      let fetchedSheets = 0;
      for (const styleEl of styleEls) {
        const rawCss = styleEl.textContent || '';
        const { imports, rest } = extractGoogleFontImports(rawCss);
        if (!imports.length) continue;
        const inlinedBlocks = [];
        for (let importIdx = 0; importIdx < imports.length; importIdx++) {
          const cssUrl = imports[importIdx];
          const safeCssUrl = validateGoogleFontUrl(cssUrl, false);
          if (!safeCssUrl) continue;
          let cssText = fontCssCache.get(safeCssUrl);
          if (cssText == null) {
            if (fetchedSheets >= MAX_INLINE_FONTS) continue;
            fetchedSheets++;
            try {
              const res = await fetchWithTimeout(safeCssUrl, FONT_FETCH_TIMEOUT_MS);
              if (!res || !res.ok) continue;
              const cssCl = parseInt(res.headers && res.headers.get ? res.headers.get('content-length') || '0' : '0', 10);
              if (cssCl > MAX_FONT_CSS_BYTES) continue;
              cssText = await res.text();
              if (!cssText || cssText.length > MAX_FONT_CSS_BYTES) continue;
              cacheSetFifo(fontCssCache, MAX_CSS_CACHE_ENTRIES, safeCssUrl, cssText);
            } catch (e) {
              console.warn('[layers] could not fetch Google Font stylesheet for rasterization', e);
              continue;
            }
          }
          const blockRe = /(?:\s*\/\*[^*]*\*+(?:[^/*][^*]*\*+)*\/\s*)?@font-face\s*\{[^}]*\}/gi;
          const blocks = cssText.match(blockRe);
          const orderedChunks = blocks && blocks.length
            ? blocks.slice().sort((a, b) => {
                const aLatin = /\/\*\s*latin(?:-ext)?\s*\*\/|unicode-range\s*:[^;]*U\+0000-00FF/i.test(a) ? 0 : 1;
                const bLatin = /\/\*\s*latin(?:-ext)?\s*\*\/|unicode-range\s*:[^;]*U\+0000-00FF/i.test(b) ? 0 : 1;
                return aLatin - bLatin;
              })
            : [cssText];
          const urlMatches = [];
          const seenFontUrls = new Set();
          for (const chunk of orderedChunks) {
            const urlRe = /url\(\s*(?:'([^']*)'|"([^"]*)"|([^)'"\s]+))\s*\)/gi;
            let m;
            while ((m = urlRe.exec(chunk)) !== null) {
              const rawFontUrl = (m[1] || m[2] || m[3] || '').trim();
              const safeFontUrl = validateGoogleFontUrl(rawFontUrl, true);
              if (safeFontUrl && !seenFontUrls.has(safeFontUrl)) {
                seenFontUrls.add(safeFontUrl);
                urlMatches.push({ full: m[0], url: safeFontUrl });
              }
            }
          }
          const remainingSheets = imports.length - importIdx;
          const remainingBudget = Math.max(0, MAX_INLINE_FONTS - fetchedFontCount);
          const sheetFetchBudget = remainingSheets > 1
            ? Math.min(remainingBudget, Math.max(4, Math.floor(remainingBudget / remainingSheets)))
            : remainingBudget;
          let sheetFetched = 0;
          let replacedCss = cssText;
          for (const item of urlMatches) {
            if (inlinedFontCount >= MAX_BINARY_CACHE_ENTRIES) break;
            let dataUri = fontBinaryCache.get(item.url);
            if (!dataUri) {
              if (sheetFetched >= sheetFetchBudget || fetchedFontCount >= MAX_INLINE_FONTS) continue;
              try {
                const fRes = await fetchWithTimeout(item.url, FONT_FETCH_TIMEOUT_MS);
                if (!fRes || !fRes.ok) continue;
                const cl = parseInt(fRes.headers && fRes.headers.get ? fRes.headers.get('content-length') || '0' : '0', 10);
                if (cl > MAX_FONT_BYTES) continue;
                const buf = await fRes.arrayBuffer();
                if (!buf || buf.byteLength > MAX_FONT_BYTES) continue;
                const extMatch = /\.(woff2|woff|ttf|otf)(?:[?#]|$)/i.exec(item.url);
                const fmt = extMatch ? extMatch[1].toLowerCase() : 'woff2';
                dataUri = `data:font/${fmt};base64,${arrayBufferToB64(buf)}`;
                cacheSetFifo(fontBinaryCache, MAX_BINARY_CACHE_ENTRIES, item.url, dataUri);
                fetchedFontCount++;
                sheetFetched++;
              } catch (e) {
                console.warn('[layers] could not inline Google Font binary for rasterization', e);
                continue;
              }
            }
            if (dataUri && FONT_DATA_URI_RE.test(dataUri)) {
              inlinedFontCount++;
              replacedCss = replacedCss.split(item.full).join(`url('${dataUri}')`);
            }
          }
          inlinedBlocks.push(replacedCss);
        }
        if (inlinedBlocks.length) {
          styleEl.textContent = sanitizeSvgCss(inlinedBlocks.join('\n') + '\n' + rest, true);
        }
      }
      sanitizeSvgTree(root);
      return new XMLSerializer().serializeToString(root);
    } catch (e) {
      console.warn('[layers] font inlining skipped', e);
      return base;
    }
  }

  /**
   * Shared helper to unwrap single wrapper groups (<g>/<svg>/<switch>) and bucket top-level drawable
   * children into at most MAX_SVG_LAYERS groups so parseSvg() and Live-SVG mounting stay 1:1.
   */
  function findSvgLayerGroups(root, opts) {
    const includeHidden = !!(opts && opts.includeHidden);
    const kidsOf = (el) => Array.from(el.children).filter((c) => DRAWABLE.test(tagNameOf(c)) && (includeHidden || !isHiddenEl(c)));
    let container = root;
    for (;;) {
      const k = kidsOf(container);
      if (k.length === 1 && GROUPISH.test(tagNameOf(k[0])) && !isHiddenEl(k[0]) && kidsOf(k[0]).length >= 1) container = k[0];
      else break;
    }
    const kids = kidsOf(container);
    const groups = [];
    if (kids.length) {
      const per = Math.ceil(kids.length / MAX_SVG_LAYERS);
      for (let i = 0; i < kids.length; i += per) groups.push(kids.slice(i, i + per));
    }
    return { container, kids, groups };
  }

  /**
   * Split an SVG (string) into editor layers. Each top-level drawable element (after unwrapping single
   * wrapper groups) becomes one layer, rasterized at the full canvas size so it stacks exactly.
   * Returns [{name, src, mimeType, svgGroupIndex}] back to front (background first). opts: {width, height}.
   */
  async function parseSvg(svgText, opts) {
    opts = opts || {};
    const sanitized = sanitizeSvgMarkup(svgText);
    if (!sanitized) throw new Error('The SVG could not be parsed');
    const doc = new DOMParser().parseFromString(sanitized, 'image/svg+xml');
    const root = doc.documentElement;
    if (!root || root.localName !== 'svg' || doc.getElementsByTagName('parsererror').length) throw new Error('The SVG could not be parsed');
    sanitizeSvgTree(root);

    const num = (v) => { const f = parseFloat(v); return isFinite(f) && f > 0 && !/%$/.test(String(v).trim()) ? f : 0; };
    const vb = String(root.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
    const hasVB = vb.length === 4 && vb.every(isFinite) && vb[2] > 0 && vb[3] > 0;
    const vw = hasVB ? vb[2] : num(root.getAttribute('width')), vh = hasVB ? vb[3] : num(root.getAttribute('height'));
    let W = Math.round(+opts.width || 0), H = Math.round(+opts.height || 0);
    if (!W || !H) { W = Math.round(vw || 1024); H = Math.round(vh || (vw ? vw : 1024)); }
    const s = Math.min(1, 4096 / Math.max(W, H)); W = Math.round(W * s); H = Math.round(H * s);
    if (!hasVB && vw && vh) root.setAttribute('viewBox', `0 0 ${vw} ${vh}`);
    root.setAttribute('width', String(W)); root.setAttribute('height', String(H));
    if (!root.getAttribute('xmlns')) root.setAttribute('xmlns', SVG_NS);

    const { container, kids, groups } = findSvgLayerGroups(root, { includeHidden: true });
    if (!kids.length || groups.every((g) => g.every(isHiddenEl))) throw new Error('The SVG has no drawable layers');

    container.setAttribute('data-gp3-c', '1');
    kids.forEach((el, i) => el.setAttribute('data-gp3-l', String(i)));

    const ser = new XMLSerializer();
    const out = [];
    for (let gi = 0; gi < groups.length; gi++) {
      if (groups[gi].every(isHiddenEl)) continue;
      const keep = new Set(groups[gi].map((el) => el.getAttribute('data-gp3-l')));
      const clone = root.cloneNode(true);
      const c = clone.getAttribute('data-gp3-c') ? clone : clone.querySelector('[data-gp3-c]');
      Array.from(c.children).forEach((el) => { const id = el.getAttribute('data-gp3-l'); if (id != null && !keep.has(id)) el.remove(); });
      clone.removeAttribute('data-gp3-c');
      clone.querySelectorAll('[data-gp3-c],[data-gp3-l]').forEach((el) => { el.removeAttribute('data-gp3-c'); el.removeAttribute('data-gp3-l'); });
      sanitizeSvgTree(clone);
      const markup = ser.serializeToString(clone);
      const svgURL = 'data:image/svg+xml;base64,' + encodeB64Text(markup);
      let src = svgURL, mimeType = 'image/svg+xml', empty = false;
      try {
        const im = await GP3.img.loadImage(svgURL);
        const cv = canvasOf(W, H); const cx = cv.getContext('2d');
        cx.drawImage(im, 0, 0, W, H);
        empty = gi > 0 && !alphaBBox(cv, W, H);
        src = cv.toDataURL('image/png'); mimeType = 'image/png';
      } catch (e) { console.warn('[layers] could not rasterize an SVG layer; keeping it as SVG', e); }
      if (empty) continue;
      out.push({ name: svgLayerName(groups[gi]), src, mimeType, svgGroupIndex: gi });
    }
    container.removeAttribute('data-gp3-c');
    kids.forEach((el) => el.removeAttribute('data-gp3-l'));

    const seen = {};
    return out.map((it, i) => {
      let name = it.name || (i === 0 ? 'Background' : `Layer ${i + 1}`);
      const k = name.toLowerCase();
      if (seen[k]) { seen[k]++; name = `${name} ${seen[k]}`; } else seen[k] = 1;
      return { name, src: it.src, mimeType: it.mimeType, svgGroupIndex: it.svgGroupIndex };
    });
  }

  /**
   * Build a ZIP archive from an edited layered SVG string, containing layers.svg, font-inlined
   * rasterized composite.png, per-layer rasterized PNGs reflecting edited visibility/order/transforms/text,
   * and layers.json manifest.
   */
  async function zipEditedSvg(svgMarkup, opts) {
    opts = opts || {};
    const safeSvg = sanitizeSvgMarkup(svgMarkup);
    if (!safeSvg) throw new Error('The SVG could not be parsed');
    const inlinedSvg = await inlineFontsForRaster(safeSvg);
    const doc = new DOMParser().parseFromString(inlinedSvg, 'image/svg+xml');
    const root = doc.documentElement;
    if (!root || tagNameOf(root) !== 'svg' || doc.getElementsByTagName('parsererror').length) {
      throw new Error('The SVG could not be parsed');
    }
    sanitizeSvgTree(root);

    const num = (v) => { const f = parseFloat(v); return isFinite(f) && f > 0 && !/%$/.test(String(v).trim()) ? f : 0; };
    const vb = String(root.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
    const hasVB = vb.length === 4 && vb.every(isFinite) && vb[2] > 0 && vb[3] > 0;
    const vw = hasVB ? vb[2] : num(root.getAttribute('width')), vh = hasVB ? vb[3] : num(root.getAttribute('height'));
    let W = Math.round(+opts.width || 0), H = Math.round(+opts.height || 0);
    if (!W || !H) { W = Math.round(vw || 1024); H = Math.round(vh || (vw ? vw : 1024)); }
    const s = Math.min(1, 4096 / Math.max(W, H)); W = Math.round(W * s); H = Math.round(H * s);
    if (!hasVB && vw && vh) root.setAttribute('viewBox', `0 0 ${vw} ${vh}`);
    root.setAttribute('width', String(W)); root.setAttribute('height', String(H));
    if (!root.getAttribute('xmlns')) root.setAttribute('xmlns', SVG_NS);

    const ser = new XMLSerializer();
    const files = [];
    const fileName = opts.name || 'layers.svg';
    const manifest = { width: W, height: H, source: fileName, layers: [] };

    const rasterizeSvgRoot = async (svgEl) => {
      const url = 'data:image/svg+xml;base64,' + encodeB64Text(ser.serializeToString(svgEl));
      const im = await GP3.img.loadImage(url);
      const cv = canvasOf(W, H), cx = cv.getContext('2d');
      cx.imageSmoothingEnabled = true; cx.imageSmoothingQuality = 'high';
      cx.drawImage(im, 0, 0, W, H);
      return toBlob(cv);
    };

    files.push({ name: 'composite.png', data: await rasterizeSvgRoot(root) });
    files.push({ name: 'layers.svg', data: new Blob([safeSvg], { type: 'image/svg+xml' }) });

    const { container, kids, groups } = findSvgLayerGroups(root, { includeHidden: true });
    container.setAttribute('data-gp3-c', '1');
    kids.forEach((el, i) => el.setAttribute('data-gp3-l', String(i)));

    const stateOrder = opts.svgState && Array.isArray(opts.svgState.layerOrder) && opts.svgState.layerOrder.length
      ? opts.svgState.layerOrder.slice().reverse() // back -> front
      : null;

    const exportItems = [];
    if (stateOrder && groups.length >= stateOrder.length) {
      const offset = groups.length - stateOrder.length;
      for (let i = 0; i < stateOrder.length; i++) {
        exportItems.push({ grp: groups[offset + i], meta: stateOrder[i] });
      }
    } else {
      for (let gi = 0; gi < groups.length; gi++) {
        if (groups[gi].every(isHiddenEl)) continue;
        exportItems.push({ grp: groups[gi], meta: null });
      }
    }

    const seenNames = {};
    for (let i = 0; i < exportItems.length; i++) {
      const { grp, meta } = exportItems[i];
      const keep = new Set(grp.map((el) => el.getAttribute('data-gp3-l')));
      const clone = root.cloneNode(true);
      const c = clone.getAttribute('data-gp3-c') ? clone : clone.querySelector('[data-gp3-c]');
      if (c) {
        Array.from(c.children).forEach((el) => {
          const id = el.getAttribute('data-gp3-l');
          if (id != null && !keep.has(id)) el.remove();
          else if (id != null && keep.has(id) && el.getAttribute('display') === 'none') el.removeAttribute('display');
        });
      }
      clone.removeAttribute('data-gp3-c');
      clone.querySelectorAll('[data-gp3-c],[data-gp3-l]').forEach((el) => {
        el.removeAttribute('data-gp3-c');
        el.removeAttribute('data-gp3-l');
      });
      sanitizeSvgTree(clone);

      let layerName = (meta && meta.name) || svgLayerName(grp) || (i === 0 ? 'Background' : `Layer ${i + 1}`);
      const lk = layerName.toLowerCase();
      if (seenNames[lk]) { seenNames[lk]++; layerName = `${layerName} ${seenNames[lk]}`; } else seenNames[lk] = 1;
      const fname = `${String(i + 1).padStart(2, '0')}_${slug(layerName)}.png`;
      try {
        files.push({ name: fname, data: await rasterizeSvgRoot(clone) });
      } catch (e) {
        console.warn('[layers] could not rasterize edited SVG layer for zip', e);
        files.push({ name: fname, data: await toBlob(canvasOf(W, H)) });
      }
      manifest.layers.push({
        file: fname,
        name: layerName,
        kind: (meta && meta.kind) || guessKind(layerName, i === 0),
        x: meta && isFinite(meta.x) ? Math.round(meta.x) : 0,
        y: meta && isFinite(meta.y) ? Math.round(meta.y) : 0,
        width: meta && isFinite(meta.w) ? Math.round(meta.w) : W,
        height: meta && isFinite(meta.h) ? Math.round(meta.h) : H,
        opacity: meta && isFinite(meta.opacity) ? meta.opacity / 100 : 1,
        visible: meta && typeof meta.visible === 'boolean' ? meta.visible : !grp.every(isHiddenEl),
      });
    }
    container.removeAttribute('data-gp3-c');
    kids.forEach((el) => el.removeAttribute('data-gp3-l'));

    files.push({ name: 'layers.json', data: new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' }) });
    return { blob: await GP3.img.makeZip(files), files: files.map((f) => f.name) };
  }

  // ======================================================================
  // Pixel helpers
  // ======================================================================
  const canvasOf = (w, h) => { const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h)); return c; };
  const ctx2d = (c) => c.getContext('2d', { willReadFrequently: true });
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const slug = (s) => String(s || 'layer').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40) || 'layer';
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const toBlobURL = (c) => new Promise((res) => c.toBlob((b) => res(b ? URL.createObjectURL(b) : c.toDataURL('image/png')), 'image/png'));
  const toBlob = (c, mime, q) => new Promise((res) => c.toBlob(res, mime || 'image/png', q));

  /** Alpha bounding box in source px (null if fully transparent). Analysed on a ≤1024px proxy. */
  function alphaBBox(drawable, sw, sh) {
    const s = Math.min(1, 1024 / Math.max(sw, sh));
    const w = Math.max(1, Math.round(sw * s)), h = Math.max(1, Math.round(sh * s));
    const c = canvasOf(w, h), x = ctx2d(c);
    x.drawImage(drawable, 0, 0, w, h);
    const d = x.getImageData(0, 0, w, h).data;
    let x0 = w, y0 = h, x1 = -1, y1 = -1;
    for (let y = 0; y < h; y++) {
      const row = y * w * 4;
      for (let xx = 0; xx < w; xx++) {
        if (d[row + xx * 4 + 3] > 8) { if (xx < x0) x0 = xx; if (xx > x1) x1 = xx; if (y < y0) y0 = y; if (y > y1) y1 = y; }
      }
    }
    if (x1 < 0) return null;
    const pad = 2;
    const X0 = clamp(Math.floor((x0 - pad) / s), 0, sw), Y0 = clamp(Math.floor((y0 - pad) / s), 0, sh);
    const X1 = clamp(Math.ceil((x1 + 1 + pad) / s), 0, sw), Y1 = clamp(Math.ceil((y1 + 1 + pad) / s), 0, sh);
    return { x: X0, y: Y0, w: Math.max(1, X1 - X0), h: Math.max(1, Y1 - Y0) };
  }

  /** Coarse alpha grid for pixel-accurate hit testing. */
  function buildMask(cv, opaque) {
    const c = Math.max(1, Math.min(128, cv.width)), r = Math.max(1, Math.min(128, Math.round(c * cv.height / cv.width)));
    const d = new Uint8Array(c * r);
    if (opaque) { d.fill(1); return { c, r, d }; }
    try {
      const m = canvasOf(c, r), x = ctx2d(m); x.drawImage(cv, 0, 0, c, r);
      const px = x.getImageData(0, 0, c, r).data;
      for (let i = 0; i < c * r; i++) d[i] = px[i * 4 + 3] > 24 ? 1 : 0;
    } catch (_) { d.fill(1); }
    return { c, r, d };
  }

  /** Dominant border color (per-channel median of border samples). */
  function borderKey(cv) {
    const w = cv.width, h = cv.height;
    const x = ctx2d(cv); const d = x.getImageData(0, 0, w, h).data;
    const rs = [], gs = [], bs = [];
    const take = (px, py) => { const i = (py * w + px) * 4; if (d[i + 3] < 128) return; rs.push(d[i]); gs.push(d[i + 1]); bs.push(d[i + 2]); };
    const step = Math.max(1, Math.floor((w + h) / 400));
    for (let px = 0; px < w; px += step) { take(px, 0); take(px, h - 1); }
    for (let py = 0; py < h; py += step) { take(0, py); take(w - 1, py); }
    if (!rs.length) return null;
    const med = (a) => a.sort((p, q) => p - q)[a.length >> 1];
    const k = [med(rs), med(gs), med(bs)];
    const lum = 0.299 * k[0] + 0.587 * k[1] + 0.114 * k[2];
    const sat = Math.max(...k) - Math.min(...k);
    return { rgb: k, light: lum > 205 && sat < 40 };
  }

  /**
   * Client-side background knockout for layers that came back opaque. Finds the dominant border color, grows a
   * "soft" region from the edges (and from large enclosed pools of near-exact key color, e.g. the gap between legs),
   * then converts that region to alpha with color-to-alpha math: flat background → transparent, ground shadows →
   * translucent dark, anti-aliased edges → de-fringed partial alpha. Returns a new canvas, or null if nothing removable.
   */
  function knockout(srcCv) {
    const w = srcCv.width, h = srcCv.height;
    const c = canvasOf(w, h), x = ctx2d(c);
    x.drawImage(srcCv, 0, 0);
    const key = borderKey(c);
    if (!key) return null;
    const k = key.rgb;
    const img = x.getImageData(0, 0, w, h), d = img.data;
    const N = w * h, HARD = 30, SOFT = 78, POOL = 18;
    const dist = (i) => { const o = i * 4, dr = d[o] - k[0], dg = d[o + 1] - k[1], db = d[o + 2] - k[2]; return Math.sqrt(dr * dr * 0.9 + dg * dg * 1.2 + db * db * 0.9); };
    const R = new Uint8Array(N);              // 1 = in soft background region
    const q = new Int32Array(N);
    const grow = (seeds) => {               // flood through pixels within SOFT of the key
      let qh = 0, qt = 0;
      for (const i of seeds) { if (!R[i]) { R[i] = 1; q[qt++] = i; } }
      const visit = (j) => { if (!R[j] && (d[j * 4 + 3] < 16 || dist(j) < SOFT)) { R[j] = 1; q[qt++] = j; } };
      while (qh < qt) {
        const i = q[qh++], px = i % w;
        if (px > 0) visit(i - 1);
        if (px < w - 1) visit(i + 1);
        if (i >= w) visit(i - w);
        if (i < N - w) visit(i + w);
      }
      return qt;
    };
    const border = [];
    const ok = (i) => d[i * 4 + 3] < 16 || dist(i) < SOFT;
    for (let px = 0; px < w; px++) { if (ok(px)) border.push(px); const j = (h - 1) * w + px; if (ok(j)) border.push(j); }
    for (let py = 0; py < h; py++) { const a = py * w, b = a + w - 1; if (ok(a)) border.push(a); if (ok(b)) border.push(b); }
    let removed = grow(border);
    // Enclosed pools of near-exact key color (≥0.15% of the layer) — e.g. background visible between limbs.
    const seen = new Uint8Array(N), minPool = Math.max(64, N * 0.0015);
    for (let s = 0; s < N; s++) {
      if (R[s] || seen[s] || dist(s) >= POOL) continue;
      let qh = 0, qt = 0; q[qt++] = s; seen[s] = 1;
      while (qh < qt) {
        const i = q[qh++], px = i % w;
        const nb = [px > 0 ? i - 1 : -1, px < w - 1 ? i + 1 : -1, i >= w ? i - w : -1, i < N - w ? i + w : -1];
        for (const j of nb) if (j >= 0 && !seen[j] && !R[j] && dist(j) < POOL) { seen[j] = 1; q[qt++] = j; }
      }
      if (qt >= minPool) { const pool = Array.from(q.subarray(0, qt)); removed += grow(pool); }
    }
    if (removed < N * 0.005) return null;
    // Color-to-alpha inside the region.
    for (let i = 0; i < N; i++) {
      if (!R[i]) continue;
      const o = i * 4;
      if (dist(i) < HARD) { d[o + 3] = 0; continue; }
      let a = 0;
      for (let ch = 0; ch < 3; ch++) {
        const p = d[o + ch], kc = k[ch];
        const v = p > kc ? (p - kc) / Math.max(1, 255 - kc) : (kc - p) / Math.max(1, kc);
        if (v > a) a = v;
      }
      a = clamp(a, 0, 1);
      if (a < 0.02) { d[o + 3] = 0; continue; }
      for (let ch = 0; ch < 3; ch++) d[o + ch] = clamp((d[o + ch] - k[ch] * (1 - a)) / a, 0, 255);
      d[o + 3] = Math.round(d[o + 3] * a);
    }
    x.putImageData(img, 0, 0);
    return c;
  }

  function guessKind(name, isBg) {
    if (isBg) return 'Clean plate';
    const n = String(name || '').toLowerCase();
    if (/logo|brand|wordmark|emblem|badge|monogram/.test(n)) return 'Logo';
    if (/text|headline|title|tagline|caption|copy|type|typograph|word|heading|subtitle|label|slogan|quote|letter|masthead/.test(n)) return 'Text';
    if (/person|people|subject|model|man\b|woman|girl|boy|child|kid|portrait|figure|face|couple|crowd|human|dancer|runner|chef|player/.test(n)) return 'Cutout';
    return 'Object';
  }

  // ======================================================================
  // Editor
  // ======================================================================
  const TEMPLATE = `
<div class="dialog le-dialog" role="dialog" aria-modal="true" aria-label="Layer editor" tabindex="-1">
  <div class="le-head">
    <div class="le-ttl"><span class="icon">layers</span><span>Layer editor</span><span class="le-file"></span><span class="badge neutral le-edited" hidden>Edited</span></div>
    <div class="le-hr">
      <button class="btn-icon le-kbd-btn" aria-label="Keyboard shortcuts" title="Keyboard shortcuts"><span class="icon sm">keyboard</span></button>
      <button class="btn-icon le-close" aria-label="Close" title="Close (Esc)"><span class="icon sm">close</span></button>
    </div>
    <div class="menu le-keys" hidden>
      <div class="hdr">Keyboard shortcuts</div>
      <div class="le-key"><span>Move tool</span><span><kbd>V</kbd></span></div>
      <div class="le-key"><span>Pan</span><span><kbd>Space</kbd> + drag</span></div>
      <div class="le-key"><span>Nudge</span><span><kbd>←</kbd><kbd>↑</kbd><kbd>→</kbd><kbd>↓</kbd> · <kbd>Shift</kbd> ×10</span></div>
      <div class="le-key"><span>Hide / show layer</span><span><kbd>H</kbd></span></div>
      <div class="le-key"><span>Backward / forward</span><span><kbd>[</kbd><kbd>]</kbd></span></div>
      <div class="le-key"><span>Rename layer</span><span><kbd>F2</kbd></span></div>
      <div class="le-key"><span>Undo</span><span><kbd>Ctrl</kbd><kbd>Z</kbd></span></div>
      <div class="le-key"><span>Redo</span><span><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>Z</kbd></span></div>
      <div class="le-key"><span>Zoom</span><span><kbd>+</kbd><kbd>−</kbd> · <kbd>0</kbd> fit</span></div>
      <div class="le-key"><span>Free move (no snap)</span><span>hold <kbd>Alt</kbd></span></div>
      <div class="le-key"><span>Deselect / close</span><span><kbd>Esc</kbd></span></div>
    </div>
  </div>
  <div class="le-body">
    <div class="le-canvas">
      <div class="le-stage">
        <div class="le-wrap">
          <div class="le-board checkerboard"></div>
          <div class="le-overlay">
            <div class="le-guide v"></div><div class="le-guide hz"></div>
            <div class="le-hover"></div>
            <div class="le-sel"><span class="le-tag le-sel-name"></span>
              <span class="h nw" data-h="nw"></span><span class="h ne" data-h="ne"></span><span class="h sw" data-h="sw"></span><span class="h se" data-h="se"></span>
              <span class="le-tag le-sel-dims"></span></div>
          </div>
          <div class="le-loading"><div class="le-shimmer"></div><div class="le-loading-txt"><span class="icon sm le-spin">progress_activity</span>Preparing layers</div></div>
        </div>
      </div>
      <div class="draw-controls le-tools" role="toolbar" aria-label="Canvas tools">
        <div class="group">
          <button class="active" data-t="move" title="Move (V)" aria-label="Move tool"><span class="icon">arrow_selector_tool</span></button>
          <button data-t="pan" title="Pan (hold Space)" aria-label="Pan tool"><span class="icon">pan_tool</span></button>
        </div>
        <div class="separator"></div>
        <div class="group">
          <button data-t="zout" title="Zoom out (−)" aria-label="Zoom out"><span class="icon">remove</span></button>
          <button class="le-zoom" data-t="fit" title="Zoom to fit (0)">100%</button>
          <button data-t="zin" title="Zoom in (+)" aria-label="Zoom in"><span class="icon">add</span></button>
        </div>
        <div class="separator"></div>
        <div class="group">
          <button data-t="undo" title="Undo (Ctrl+Z)" aria-label="Undo" disabled><span class="icon">undo</span></button>
          <button data-t="redo" title="Redo (Ctrl+Shift+Z)" aria-label="Redo" disabled><span class="icon">redo</span></button>
        </div>
        <div class="separator"></div>
        <div class="group">
          <button data-t="reset" title="Reset to model output" disabled><span class="icon">restart_alt</span>Reset</button>
        </div>
      </div>
    </div>
    <aside class="le-panel" aria-label="Layers">
      <div class="le-panel-hd">
        <span class="le-ph-ttl">Layers <span class="badge neutral le-count">0</span></span>
        <button class="btn-icon le-showall" title="Show all layers" aria-label="Show all layers"><span class="icon sm">visibility</span></button>
      </div>
      <div class="le-scroll">
        <div class="le-list" role="listbox" aria-label="Layers, top to bottom"><div class="le-drop"></div></div>
        <div class="le-div"></div>
        <div class="le-props"></div>
      </div>
    </aside>
  </div>
  <div class="le-foot">
    <div class="le-note"><span class="icon">info</span>Moving, hiding and reordering runs locally — no extra tokens</div>
    <div class="le-fr">
      <button class="btn outline" data-act="zip"><span class="icon">folder_zip</span><span class="le-long">Download layers (.zip)</span><span class="le-short">ZIP</span></button>
      <button class="btn outline" data-act="svg" hidden><span class="icon">data_object</span><span class="le-long">Download SVG</span><span class="le-short">SVG</span></button>
      <button class="btn outline" data-act="png"><span class="icon">download</span><span class="le-long">Export </span>PNG</button>
      <button class="btn primary" data-act="use"><span class="icon">add_photo_alternate</span>Use in prompt</button>
    </div>
  </div>
  <div class="le-toast" role="status" aria-live="polite"><span class="le-toast-txt"></span><button class="btn sm le-toast-act">Undo</button></div>
</div>`;

  let openCount = 0;
  const stack = [];   // open editors, topmost last (only the top one handles keys)

  const NAMED_HEX = {
    black: '#000000', white: '#ffffff', red: '#ff0000', green: '#008000', blue: '#0000ff',
    yellow: '#ffff00', cyan: '#00ffff', aqua: '#00ffff', magenta: '#ff00ff', fuchsia: '#ff00ff',
    gray: '#808080', grey: '#808080', silver: '#c0c0c0', maroon: '#800000', olive: '#808000',
    lime: '#00ff00', purple: '#800080', teal: '#008080', navy: '#000080', orange: '#ffa500',
    gold: '#ffd700', pink: '#ffc0cb',
  };

  function normalizeHexColor(raw, fallback) {
    const fb = fallback !== undefined ? fallback : '#000000';
    if (raw == null) return fb;
    const s = String(raw).trim().toLowerCase();
    if (!s || s === 'none' || s === 'transparent' || /^url\(/i.test(s)) return fb;
    if (NAMED_HEX[s]) return NAMED_HEX[s];
    const m3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(s);
    if (m3) return `#${m3[1]}${m3[1]}${m3[2]}${m3[2]}${m3[3]}${m3[3]}`.toLowerCase();
    const m6 = /^#([0-9a-f]{6})$/i.exec(s);
    if (m6) return `#${m6[1].toLowerCase()}`;
    const rgb = /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)/i.exec(s);
    if (rgb) {
      const hex = (n) => clamp(Math.round(parseFloat(n) || 0), 0, 255).toString(16).padStart(2, '0');
      return `#${hex(rgb[1])}${hex(rgb[2])}${hex(rgb[3])}`;
    }
    return fb;
  }

  function fmtSvgNum(n) {
    const v = Number(n);
    if (!isFinite(v)) return '0';
    return String(Math.round(v * 1000) / 1000);
  }

  function open(opts) {
    opts = opts || {};
    const I = GP3.img;
    const srcLayers = (opts.layers || []).filter((l) => l && l.src);
    let W = Math.round(+opts.width || 0), H = Math.round(+opts.height || 0);
    const fileName = opts.name || 'image.png';
    const baseName = String(fileName).replace(/\.[a-z0-9]{2,5}$/i, '') || 'image';

    const root = document.createElement('div');
    root.className = 'scrim le-root';
    root.innerHTML = TEMPLATE;
    const $ = (s) => root.querySelector(s);
    const $$ = (s) => Array.from(root.querySelectorAll(s));
    const dialog = $('.le-dialog'), stage = $('.le-stage'), wrap = $('.le-wrap'), board = $('.le-board'), overlay = $('.le-overlay');
    const selBox = $('.le-sel'), hoverBox = $('.le-hover'), gV = $('.le-guide.v'), gH = $('.le-guide.hz');
    const list = $('.le-list'), props = $('.le-props'), dropLine = $('.le-drop');
    const rawBaseSvg = opts.originalSvg || opts.svg || '';
    const baseSvg = rawBaseSvg ? sanitizeSvgMarkup(rawBaseSvg) : '';
    const safeSvg = opts.svg ? sanitizeSvgMarkup(opts.svg) : baseSvg;
    let liveSvgMode = !!baseSvg;
    if (typeof opts.onUseInPrompt !== 'function') $('[data-act="use"]').remove();
    if (baseSvg || safeSvg) $('[data-act="svg"]').hidden = false; // layered SVG from imageConfig.task = SVG_LAYERING

    // ---------------- state ----------------
    let layers = [];            // top -> bottom; background last
    let initial = [];
    let selected = null, hoverId = null;
    let undoStack = [], redoStack = [];
    let zoomMul = 1, fit = 1, scale = 1;
    let tool = 'move', spaceHeld = false;
    let ready = false, closed = false, busy = false;
    let renaming = null, inlineEditor = null;
    const urls = [];
    const imgs = {};            // id -> <img> on the board
    const prevFocus = document.activeElement;
    let idSeq = 0, defCloneSeq = 0;

    // Live-SVG state
    let liveSvg = null, svgHost = null, svgShadow = null, svgLayerContainer = null;
    let svgVx = 0, svgVy = 0, svgVw = 1024, svgVh = 1024;
    let allTextTargets = [];
    let initialStyleTexts = [];
    let initialFontImports = [];
    let activeFontImports = new Set();
    const thumbTimers = new Map();
    const thumbSeqs = new Map();

    const byId = (id) => layers.find((l) => l.id === id);
    const textSigOf = (l) => {
      if (!liveSvgMode || !l.textTargets || !l.textTargets.length) return '';
      const ser = new XMLSerializer();
      return l.textTargets.map((t) => ser.serializeToString(t.el)).join('~');
    };
    const keyOf = (l) => [
      l.id, l.name,
      Math.round(l.x), Math.round(l.y), Math.round(l.w), Math.round(l.h),
      liveSvgMode ? Math.round((l.tx || 0) * 10) : 0,
      liveSvgMode ? Math.round((l.ty || 0) * 10) : 0,
      liveSvgMode ? Math.round((l.sx || 1) * 1000) : 1000,
      l.visible, l.opacity, !liveSvgMode && l.bmp ? l.bmp.url : '',
      textSigOf(l),
    ].join('|');
    const snap = () => {
      const arr = layers.map((l) => ({ ...l, _textSig: textSigOf(l) }));
      if (liveSvgMode) arr._svgState = getSvgState();
      return arr;
    };
    const isEdited = () => {
      if (!initial.length) return false;
      const curKeys = layers.map(keyOf).join('||');
      const initKeys = initial.map((l) => [
        l.id, l.name,
        Math.round(l.x), Math.round(l.y), Math.round(l.w), Math.round(l.h),
        liveSvgMode ? Math.round((l.tx || 0) * 10) : 0,
        liveSvgMode ? Math.round((l.ty || 0) * 10) : 0,
        liveSvgMode ? Math.round((l.sx || 1) * 1000) : 1000,
        l.visible, l.opacity, !liveSvgMode && l.bmp ? l.bmp.url : '',
        l._textSig || '',
      ].join('|')).join('||');
      return curKeys !== initKeys;
    };
    const fgCount = () => layers.filter((l) => !l.locked).length;

    // ---------------- decoupled transform helpers ----------------
    function syncLayerBoxFromTransform(l) {
      if (!liveSvgMode) return;
      const px = isFinite(l.pivotX) ? l.pivotX : l.baseX;
      const py = isFinite(l.pivotY) ? l.pivotY : l.baseY;
      const sx = isFinite(l.sx) && l.sx > 0 ? l.sx : 1;
      const tx = isFinite(l.tx) ? l.tx : 0;
      const ty = isFinite(l.ty) ? l.ty : 0;
      l.x = px + tx + (l.baseX - px) * sx;
      l.y = py + ty + (l.baseY - py) * sx;
      l.w = Math.max(1, l.baseW * sx);
      l.h = Math.max(1, l.baseH * sx);
    }

    function setLayerPos(l, nx, ny) {
      if (liveSvgMode) {
        l.tx = (l.tx || 0) + (nx - l.x);
        l.ty = (l.ty || 0) + (ny - l.y);
        syncLayerBoxFromTransform(l);
      } else {
        l.x = nx;
        l.y = ny;
      }
    }

    function setLayerBox(l, nx, ny, nw, nh) {
      if (liveSvgMode) {
        const baseW = Math.max(1, l.baseW || l.w0 || 1);
        const px = isFinite(l.pivotX) ? l.pivotX : l.baseX;
        const py = isFinite(l.pivotY) ? l.pivotY : l.baseY;
        l.sx = clamp(nw / baseW, 0.05, 10);
        l.tx = nx - px - (l.baseX - px) * l.sx;
        l.ty = ny - py - (l.baseY - py) * l.sx;
        syncLayerBoxFromTransform(l);
      } else {
        l.x = nx;
        l.y = ny;
        l.w = nw;
        l.h = nh;
      }
    }

    function svgTransformForLayer(l) {
      const tx = isFinite(l.tx) ? l.tx : 0;
      const ty = isFinite(l.ty) ? l.ty : 0;
      const sx = isFinite(l.sx) && l.sx > 0 ? l.sx : 1;
      const noMove = Math.abs(tx) < 1e-3 && Math.abs(ty) < 1e-3;
      const noScale = Math.abs(sx - 1) < 1e-4;
      if (noMove && noScale) return '';
      const dx = tx * (svgVw / Math.max(1, W));
      const dy = ty * (svgVh / Math.max(1, H));
      const px = svgVx + (isFinite(l.pivotX) ? l.pivotX : l.baseX) * (svgVw / Math.max(1, W));
      const py = svgVy + (isFinite(l.pivotY) ? l.pivotY : l.baseY) * (svgVh / Math.max(1, H));
      if (liveSvg && svgLayerContainer && svgLayerContainer !== liveSvg &&
          typeof liveSvg.getCTM === 'function' && typeof svgLayerContainer.getCTM === 'function' &&
          typeof liveSvg.createSVGMatrix === 'function') {
        try {
          const rootCtm = liveSvg.getCTM();
          const contCtm = svgLayerContainer.getCTM();
          if (rootCtm && contCtm) {
            const C = rootCtm.inverse().multiply(contCtm);
            const isIdentity = Math.abs(C.a - 1) < 1e-5 && Math.abs(C.b) < 1e-5 &&
              Math.abs(C.c) < 1e-5 && Math.abs(C.d - 1) < 1e-5 &&
              Math.abs(C.e) < 1e-4 && Math.abs(C.f) < 1e-4;
            if (!isIdentity) {
              let M = liveSvg.createSVGMatrix();
              M = noScale ? M.translate(dx, dy) : M.translate(px + dx, py + dy).scale(sx).translate(-px, -py);
              const T = C.inverse().multiply(M).multiply(C);
              return `matrix(${fmtSvgNum(T.a)} ${fmtSvgNum(T.b)} ${fmtSvgNum(T.c)} ${fmtSvgNum(T.d)} ${fmtSvgNum(T.e)} ${fmtSvgNum(T.f)})`;
            }
          }
        } catch (_) { /* fallback to root-space transform */ }
      }
      if (noScale) return `translate(${fmtSvgNum(dx)}, ${fmtSvgNum(dy)})`;
      return `translate(${fmtSvgNum(px + dx)}, ${fmtSvgNum(py + dy)}) scale(${fmtSvgNum(sx)}) translate(${fmtSvgNum(-px)}, ${fmtSvgNum(-py)})`;
    }

    function measureSvgLayerCanvasRect(l) {
      if (!liveSvgMode || !l || !l.visible) return null;
      const els = [];
      if (l.svgGroup) els.push(l.svgGroup);
      if (l.textTargets && l.textTargets.length) {
        l.textTargets.forEach((t) => {
          const m = t.measureEl || t.el;
          if (m && !els.includes(m)) els.push(m);
        });
      }
      const br = board.getBoundingClientRect();
      if (br.width > 1 && br.height > 1 && W > 0 && H > 0) {
        const sxScreen = br.width / W;
        const syScreen = br.height / H;
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const el of els) {
          if (!el || typeof el.getBoundingClientRect !== 'function') continue;
          const r = el.getBoundingClientRect();
          if (r.width >= 0.5 && r.height >= 0.5) {
            x0 = Math.min(x0, (r.left - br.left) / sxScreen);
            y0 = Math.min(y0, (r.top - br.top) / syScreen);
            x1 = Math.max(x1, (r.right - br.left) / sxScreen);
            y1 = Math.max(y1, (r.bottom - br.top) / syScreen);
          }
        }
        if (x1 > x0 && y1 > y0 && (x1 - x0) >= 1 && (y1 - y0) >= 1) {
          return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
        }
      }
      // Fallback to SVG getBBox transformed into root viewBox space
      const bboxEls = l.svgGroup ? [l.svgGroup] : els;
      let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
      const rootCtm = (liveSvg && typeof liveSvg.getCTM === 'function') ? liveSvg.getCTM() : null;
      let rootInv = null;
      if (rootCtm) { try { rootInv = rootCtm.inverse(); } catch (_) { rootInv = null; } }
      for (const el of bboxEls) {
        if (!el || typeof el.getBBox !== 'function') continue;
        try {
          const b = el.getBBox();
          if (b && b.width >= 0.5 && b.height >= 0.5) {
            let m = null;
            if (rootInv && typeof el.getCTM === 'function') {
              const elCtm = el.getCTM();
              if (elCtm) m = rootInv.multiply(elCtm);
            }
            const corners = [
              [b.x, b.y],
              [b.x + b.width, b.y],
              [b.x, b.y + b.height],
              [b.x + b.width, b.y + b.height],
            ];
            for (const [cx0, cy0] of corners) {
              const vx = m ? (m.a * cx0 + m.c * cy0 + m.e) : cx0;
              const vy = m ? (m.b * cx0 + m.d * cy0 + m.f) : cy0;
              bx0 = Math.min(bx0, (vx - svgVx) * (W / Math.max(1, svgVw)));
              by0 = Math.min(by0, (vy - svgVy) * (H / Math.max(1, svgVh)));
              bx1 = Math.max(bx1, (vx - svgVx) * (W / Math.max(1, svgVw)));
              by1 = Math.max(by1, (vy - svgVy) * (H / Math.max(1, svgVh)));
            }
          }
        } catch (_) { /* ignore */ }
      }
      if (bx1 > bx0 && by1 > by0 && (bx1 - bx0) >= 1 && (by1 - by0) >= 1) {
        return { x: bx0, y: by0, w: bx1 - bx0, h: by1 - by0 };
      }
      return null;
    }

    /**
     * Remeasure a text layer's untransformed base bounds after a text or typography edit by inverting
     * the layer's current transform (tx, ty, sx) relative to its fixed pivot (pivotX, pivotY).
     * Never modifies tx, ty, sx, or pivotX/pivotY (unless initPivot is true on first mount).
     */
    function refreshSvgTextBounds(l, initPivot) {
      if (!liveSvgMode || !l || !l.visible || l.locked) return;
      const r = measureSvgLayerCanvasRect(l);
      if (!r || r.w < 1 || r.h < 1) return;
      const sx = isFinite(l.sx) && l.sx > 0 ? l.sx : 1;
      const tx = isFinite(l.tx) ? l.tx : 0;
      const ty = isFinite(l.ty) ? l.ty : 0;
      if (initPivot) {
        l.baseX = r.x;
        l.baseY = r.y;
        l.baseW = r.w;
        l.baseH = r.h;
        l.pivotX = r.x;
        l.pivotY = r.y;
      } else {
        const px = isFinite(l.pivotX) ? l.pivotX : l.baseX;
        const py = isFinite(l.pivotY) ? l.pivotY : l.baseY;
        l.baseW = r.w / sx;
        l.baseH = r.h / sx;
        l.baseX = px + (r.x - px - tx) / sx;
        l.baseY = py + (r.y - py - ty) / sx;
      }
      l.w0 = l.baseW;
      l.h0 = l.baseH;
      l.x = r.x;
      l.y = r.y;
      l.w = r.w;
      l.h = r.h;
    }

    // ---------------- SVG text & typography helpers ----------------
    const NON_RENDERED_CONTAINERS = new Set(['defs', 'symbol', 'mask', 'clippath', 'pattern', 'marker']);
    function hasNonRenderedAncestor(node, stopAt) {
      for (let cur = node && node.parentNode; cur && cur !== stopAt && cur.nodeType === 1; cur = cur.parentNode) {
        if (NON_RENDERED_CONTAINERS.has(tagNameOf(cur))) return true;
      }
      return false;
    }

    function discoverGroupTextTargets(wrapperG, gi, claimedDefIds) {
      const targets = [];
      const seenTextEls = new Set();
      let ti = 0;
      const addTextEl = (textEl, measureEl) => {
        if (!textEl || seenTextEls.has(textEl)) return;
        seenTextEls.add(textEl);
        const key = `g${gi}_t${ti++}`;
        textEl.setAttribute('data-le-text', key);
        const tObj = { key, gi, el: textEl, measureEl: measureEl || textEl };
        targets.push(tObj);
        allTextTargets.push(tObj);
      };
      if (tagNameOf(wrapperG) === 'text') addTextEl(wrapperG, wrapperG);
      wrapperG.querySelectorAll('text').forEach((t) => {
        if (!hasNonRenderedAncestor(t, wrapperG)) addTextEl(t, t);
      });
      const useEls = tagNameOf(wrapperG) === 'use'
        ? [wrapperG]
        : Array.from(wrapperG.querySelectorAll('use')).filter((u) => !hasNonRenderedAncestor(u, wrapperG));
      for (const useEl of useEls) {
        const href = (useEl.getAttribute('href') || useEl.getAttributeNS(XLINK_NS, 'href') || useEl.getAttribute('xlink:href') || '').trim();
        if (!LOCAL_ID_REF_RE.test(href)) continue;
        const refId = href.slice(1);
        let refEl = null;
        for (const node of liveSvg.querySelectorAll('[id]')) {
          if (node.getAttribute('id') === refId) { refEl = node; break; }
        }
        if (!refEl) continue;
        const collectRefTexts = (el) => (tagNameOf(el) === 'text'
          ? [el]
          : Array.from(el.querySelectorAll('text')).filter((t) => !hasNonRenderedAncestor(t, el)));
        if (!collectRefTexts(refEl).length) continue;
        if (claimedDefIds.has(refId)) {
          const cloned = refEl.cloneNode(true);
          const newId = `${refId}_le_${gi}_${++defCloneSeq}`;
          cloned.setAttribute('id', newId);
          if (cloned.hasAttribute('data-le-text')) cloned.removeAttribute('data-le-text');
          cloned.querySelectorAll('[data-le-text]').forEach((n) => n.removeAttribute('data-le-text'));
          let defsEl = liveSvg.querySelector('defs');
          if (!defsEl) {
            defsEl = (liveSvg.ownerDocument || document).createElementNS(SVG_NS, 'defs');
            liveSvg.insertBefore(defsEl, liveSvg.firstChild);
          }
          defsEl.appendChild(cloned);
          claimedDefIds.add(newId);
          useEl.setAttribute('href', '#' + newId);
          if (useEl.hasAttribute('xlink:href')) useEl.removeAttribute('xlink:href');
          try { useEl.removeAttributeNS(XLINK_NS, 'href'); } catch (_) {}
          refEl = cloned;
        } else {
          claimedDefIds.add(refId);
        }
        collectRefTexts(refEl).forEach((t) => addTextEl(t, useEl));
      }
      return targets;
    }

    function readTextTarget(target) {
      if (!target || !target.el) return '';
      const el = target.el;
      const tp = Array.from(el.children).find((c) => tagNameOf(c) === 'textpath');
      const host = tp || el;
      const tspans = Array.from(host.children).filter((c) => tagNameOf(c) === 'tspan');
      const bareTexts = Array.from(host.childNodes).filter((n) => n.nodeType === 3 && /\S/.test(n.nodeValue || ''));
      if (tspans.length > 0 && (tspans.length > 1 || bareTexts.length > 0)) {
        let isMultiline = false;
        let prevY = bareTexts.length > 0 ? el.getAttribute('y') : tspans[0].getAttribute('y');
        const startIdx = bareTexts.length > 0 ? 0 : 1;
        for (let i = startIdx; i < tspans.length; i++) {
          const dy = tspans[i].getAttribute('dy');
          const y = tspans[i].getAttribute('y');
          if ((dy != null && parseFloat(dy) !== 0) || (y != null && prevY != null && y !== prevY)) {
            isMultiline = true;
            break;
          }
          if (y != null) prevY = y;
        }
        if (isMultiline) {
          if (bareTexts.length > 0) {
            const parts = [];
            Array.from(host.childNodes).forEach((n) => {
              if (n.nodeType === 3 && /\S/.test(n.nodeValue || '')) parts.push(n.nodeValue.trim());
              else if (n.nodeType === 1 && tagNameOf(n) === 'tspan') parts.push(n.textContent || '');
            });
            return parts.join('\n');
          }
          return tspans.map((t) => t.textContent || '').join('\n');
        }
        if (bareTexts.length === 0) {
          return tspans.map((t) => t.textContent || '').join('');
        }
      }
      if (tspans.length === 1 && bareTexts.length === 0) return tspans[0].textContent || '';
      return host.textContent || '';
    }

    function writeTextTarget(target, newText) {
      if (!target || !target.el) return;
      const el = target.el;
      const tp = Array.from(el.children).find((c) => tagNameOf(c) === 'textpath');
      const host = tp || el;
      const inTextPath = !!tp;
      const lines = String(newText != null ? newText : '').replace(/\r\n/g, '\n').split('\n');
      const tspans = Array.from(host.children).filter((c) => tagNameOf(c) === 'tspan');
      const bareTexts = Array.from(host.childNodes).filter((n) => n.nodeType === 3 && /\S/.test(n.nodeValue || ''));
      if (lines.length === 1 && tspans.length === 1 && bareTexts.length === 0) {
        tspans[0].textContent = lines[0];
        return;
      }
      if (lines.length === 1 && (tspans.length === 0 || (tspans.length === 1 && bareTexts.length > 0))) {
        host.textContent = lines[0];
        return;
      }
      const baseX = (tspans[0] && tspans[0].getAttribute('x')) || el.getAttribute('x') || '0';
      const hadLeadingBare = bareTexts.length > 0 && tspans.length > 0;
      const baseYAttr = hadLeadingBare
        ? el.getAttribute('y')
        : (tspans[0] ? tspans[0].getAttribute('y') : null);
      let dyStep = '1.2em';
      let yStep = null;
      if (hadLeadingBare && tspans[0].hasAttribute('dy')) {
        dyStep = tspans[0].getAttribute('dy') || '1.2em';
      } else if (tspans.length >= 2) {
        if (tspans[1].hasAttribute('dy')) {
          dyStep = tspans[1].getAttribute('dy') || '1.2em';
        } else if (baseYAttr != null && tspans[1].hasAttribute('y')) {
          const diff = parseFloat(tspans[1].getAttribute('y')) - parseFloat(baseYAttr);
          if (isFinite(diff) && Math.abs(diff) > 0.1) yStep = diff;
        }
      }
      if (lines.length === 1 && tspans.length > 1) {
        const first = tspans[0];
        first.textContent = lines[0];
        Array.from(host.childNodes).forEach((n) => { if (n !== first) host.removeChild(n); });
        return;
      }
      const doc = el.ownerDocument || document;
      const templateSpan = tspans[0] ? tspans[0].cloneNode(false) : null;
      if (templateSpan && templateSpan.hasAttribute('id')) templateSpan.removeAttribute('id');
      Array.from(host.childNodes).forEach((n) => {
        if (n.nodeType !== 1 || tagNameOf(n) !== 'tspan') host.removeChild(n);
      });
      for (let i = 0; i < lines.length; i++) {
        let ts = tspans[i];
        if (!ts) {
          ts = templateSpan ? templateSpan.cloneNode(false) : doc.createElementNS(SVG_NS, 'tspan');
          host.appendChild(ts);
        }
        if (!inTextPath) ts.setAttribute('x', baseX);
        if (i === 0) {
          if (hadLeadingBare) ts.removeAttribute('dy');
          if (baseYAttr != null) ts.setAttribute('y', baseYAttr);
          else if (hadLeadingBare) ts.removeAttribute('y');
        } else if (yStep != null && baseYAttr != null) {
          ts.setAttribute('y', fmtSvgNum(parseFloat(baseYAttr) + yStep * i));
          ts.removeAttribute('dy');
        } else {
          ts.removeAttribute('y');
          ts.setAttribute('dy', dyStep);
        }
        ts.textContent = lines[i];
      }
      for (let i = lines.length; i < tspans.length; i++) {
        if (tspans[i].parentNode === host) host.removeChild(tspans[i]);
      }
    }

    function getInlineStyleProp(node, prop) {
      if (!node || !node.getAttribute) return '';
      const st = node.getAttribute('style') || '';
      if (!st) return '';
      const re = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, 'i');
      const m = re.exec(st);
      return m ? m[1].trim() : '';
    }

    function setInlineStyleProp(node, prop, val) {
      if (!node || !node.getAttribute) return;
      const st = node.getAttribute('style') || '';
      if (!st && (val == null || val === '')) return;
      const parts = st.split(';').map((s) => s.trim()).filter(Boolean);
      const filtered = parts.filter((decl) => {
        const idx = decl.indexOf(':');
        if (idx < 0) return false;
        return decl.slice(0, idx).trim().toLowerCase() !== prop.toLowerCase();
      });
      if (val != null && val !== '') filtered.push(`${prop}: ${val}`);
      if (filtered.length) node.setAttribute('style', sanitizeSvgCss(filtered.join('; '), false));
      else node.removeAttribute('style');
    }

    function normalizeComputedStyleVal(prop, rawVal) {
      let v = String(rawVal || '').trim();
      if (!v) return '';
      if (prop === 'fill' || prop === 'stroke') {
        const um = /^url\(\s*['"]?[^'"#)]*(#[A-Za-z_][\w.-]*)['"]?\s*\)$/i.exec(v);
        if (um) v = `url(${um[1]})`;
      }
      return v;
    }

    function resolveSvgTextStyle(el, prop, measureEl) {
      if (!el) return { val: '', owner: null, fromUse: false };
      const hasUse = !!(measureEl && measureEl !== el);
      const defsAncestor = el.closest ? el.closest('defs, symbol') : null;
      const inDefs = !!defsAncestor;
      const firstSpan = el.querySelector('tspan, textPath, textpath');
      const hasCS = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function';

      let v = getInlineStyleProp(el, prop);
      if (v) return { val: v.trim(), owner: el, fromUse: false };
      if (firstSpan) {
        v = getInlineStyleProp(firstSpan, prop);
        if (v) return { val: v.trim(), owner: firstSpan, fromUse: false };
      }

      if (!inDefs && hasCS) {
        try {
          const csEl = normalizeComputedStyleVal(prop, window.getComputedStyle(el).getPropertyValue(prop));
          if (firstSpan) {
            const csSpan = normalizeComputedStyleVal(prop, window.getComputedStyle(firstSpan).getPropertyValue(prop));
            if (csSpan && csSpan !== csEl) return { val: csSpan, owner: firstSpan, fromUse: false };
          }
          if (csEl) return { val: csEl, owner: el, fromUse: false };
        } catch (_) { /* fall through to attribute walk */ }
      }

      if (inDefs) {
        const relRe = /(?:em|%)$/i;
        const elAttr = String(el.getAttribute(prop) || '').trim();
        const spanAttr = firstSpan ? String(firstSpan.getAttribute(prop) || '').trim() : '';
        if (elAttr && relRe.test(elAttr)) return { val: elAttr, owner: el, fromUse: false };
        if (spanAttr && relRe.test(spanAttr)) return { val: spanAttr, owner: firstSpan, fromUse: false };

        let csEl = '';
        if (hasCS) {
          try {
            csEl = normalizeComputedStyleVal(prop, window.getComputedStyle(el).getPropertyValue(prop));
            if (firstSpan) {
              const csSpan = normalizeComputedStyleVal(prop, window.getComputedStyle(firstSpan).getPropertyValue(prop));
              if (csSpan && csSpan !== csEl) return { val: csSpan, owner: firstSpan, fromUse: false };
            }
            const csDefs = normalizeComputedStyleVal(prop, window.getComputedStyle(defsAncestor).getPropertyValue(prop));
            if (csEl && csEl !== csDefs) return { val: csEl, owner: el, fromUse: false };
          } catch (_) {}
        }
        if (elAttr) return { val: elAttr, owner: el, fromUse: false };
        if (spanAttr) return { val: spanAttr, owner: firstSpan, fromUse: false };
        let cur = el.parentNode;
        while (cur && cur.nodeType === 1 && cur !== defsAncestor) {
          const tag = tagNameOf(cur);
          if (tag === 'defs' || tag === 'symbol' || tag === 'svg') break;
          const cv = getInlineStyleProp(cur, prop) || cur.getAttribute(prop) || '';
          if (cv) return { val: String(cv).trim(), owner: cur, fromUse: false };
          cur = cur.parentNode;
        }
        if (hasUse) {
          if (hasCS) {
            try {
              const csUse = normalizeComputedStyleVal(prop, window.getComputedStyle(measureEl).getPropertyValue(prop));
              if (csUse) return { val: csUse, owner: measureEl, fromUse: true };
            } catch (_) {}
          }
          let mCur = measureEl;
          while (mCur && mCur.nodeType === 1) {
            const tag = tagNameOf(mCur);
            if (tag === 'svg') break;
            const mv = getInlineStyleProp(mCur, prop) || mCur.getAttribute(prop) || '';
            if (mv) return { val: String(mv).trim(), owner: mCur, fromUse: true };
            if (mCur.hasAttribute && mCur.hasAttribute('data-le-layer')) break;
            mCur = mCur.parentNode;
          }
        }
        if (csEl) return { val: csEl, owner: el, fromUse: false };
        return { val: '', owner: el, fromUse: false };
      }

      const elAttr = String(el.getAttribute(prop) || '').trim();
      if (elAttr) return { val: elAttr, owner: el, fromUse: false };
      if (firstSpan) {
        const spAttr = String(firstSpan.getAttribute(prop) || '').trim();
        if (spAttr) return { val: spAttr, owner: firstSpan, fromUse: false };
      }
      let cur = el.parentNode;
      while (cur && cur.nodeType === 1) {
        const tag = tagNameOf(cur);
        if (tag === 'defs' || tag === 'symbol' || tag === 'svg') break;
        const cv = getInlineStyleProp(cur, prop) || cur.getAttribute(prop) || '';
        if (cv) return { val: String(cv).trim(), owner: cur, fromUse: false };
        if (cur.hasAttribute && cur.hasAttribute('data-le-layer')) break;
        cur = cur.parentNode;
      }
      return { val: '', owner: el, fromUse: false };
    }

    function getSvgTextStyleVal(el, prop, measureEl) {
      return resolveSvgTextStyle(el, prop, measureEl).val;
    }

    const CSS_LENGTH_PROPS = new Set(['font-size', 'letter-spacing', 'stroke-width']);

    function setSvgTextStyleVal(el, prop, val) {
      if (!el) return;
      const isEmpty = val == null || val === '';
      const rawStr = isEmpty ? '' : String(val).trim();
      const cssVal = (!isEmpty && CSS_LENGTH_PROPS.has(prop.toLowerCase()) && /^-?\d+(?:\.\d+)?$/.test(rawStr))
        ? `${rawStr}px`
        : rawStr;
      if (isEmpty) {
        el.removeAttribute(prop);
        setInlineStyleProp(el, prop, null);
      } else {
        el.setAttribute(prop, rawStr);
        setInlineStyleProp(el, prop, cssVal);
      }
      const hasCS = typeof window !== 'undefined' && typeof window.getComputedStyle === 'function';
      const parentCsVal = (!isEmpty && hasCS) ? String(window.getComputedStyle(el).getPropertyValue(prop) || '').trim() : '';
      el.querySelectorAll('tspan, textPath, textpath').forEach((child) => {
        const hasAttr = child.hasAttribute(prop);
        const hasInline = !!getInlineStyleProp(child, prop);
        let childOverridesCss = false;
        if (!isEmpty && !hasAttr && !hasInline) {
          if (child.hasAttribute('class') || child.hasAttribute('id')) {
            childOverridesCss = true;
          } else if (hasCS) {
            try {
              const childCsVal = String(window.getComputedStyle(child).getPropertyValue(prop) || '').trim();
              if (childCsVal && childCsVal !== parentCsVal) childOverridesCss = true;
            } catch (_) {}
          }
        }
        if (hasAttr || childOverridesCss) {
          if (isEmpty) child.removeAttribute(prop);
          else child.setAttribute(prop, rawStr);
        }
        if (hasInline || childOverridesCss) {
          setInlineStyleProp(child, prop, isEmpty ? null : cssVal);
        }
      });
    }

    function cleanFontFamilyName(raw) {
      const first = String(raw || '').split(',')[0].replace(/^['"\s]+|['"\s]+$/g, '').trim();
      if (!first || /^(sans-serif|serif|monospace|cursive|fantasy|system-ui)$/i.test(first)) return 'Inter';
      const found = CURATED_FONTS.find((f) => f.name.toLowerCase() === first.toLowerCase());
      return found ? found.name : first;
    }

    function normalizeFontWeight(raw) {
      const s = String(raw || '').trim().toLowerCase();
      if (s === 'bold') return '700';
      if (s === 'normal' || !s) return '400';
      if (s === 'light' || s === 'lighter') return '300';
      const n = parseInt(s, 10);
      if (isFinite(n) && n >= 100 && n <= 900) {
        const clamped = Math.round(clamp(n, 300, 900) / 100) * 100;
        return String(clamped);
      }
      return '400';
    }

    function parseSvgLengthPx(el, prop, rawVal, fallbackPx, measureEl, fromUse) {
      const fb = isFinite(fallbackPx) ? fallbackPx : 0;
      const s = String(rawVal == null ? '' : rawVal).trim().toLowerCase();
      if (!s || s === 'normal' || s === 'none' || s === 'auto') {
        if (prop === 'letter-spacing' && s === 'normal') return 0;
        return fb;
      }
      const m = /^(-?\d+(?:\.\d+)?|\.\d+)\s*([a-z%]*)$/i.exec(s);
      if (!m) return fb;
      const num = parseFloat(m[1]);
      if (!isFinite(num)) return fb;
      const unit = (m[2] || '').toLowerCase();
      if (!unit || unit === 'px') return num;

      if (fromUse && measureEl && typeof window !== 'undefined' && window.getComputedStyle) {
        try {
          const csVal = String(window.getComputedStyle(measureEl).getPropertyValue(prop) || '').trim().toLowerCase();
          if (prop === 'letter-spacing' && csVal === 'normal') return 0;
          const cm = /^(-?\d+(?:\.\d+)?|\.\d+)\s*px$/i.exec(csVal);
          if (cm) {
            const px = parseFloat(cm[1]);
            if (isFinite(px)) return px;
          }
        } catch (_) { /* fallback below */ }
      }

      const inDefs = !!(el && el.closest && el.closest('defs, symbol'));
      if (!inDefs && el && typeof window !== 'undefined' && window.getComputedStyle) {
        try {
          const csVal = String(window.getComputedStyle(el).getPropertyValue(prop) || '').trim().toLowerCase();
          if (prop === 'letter-spacing' && csVal === 'normal') return 0;
          const cm = /^(-?\d+(?:\.\d+)?|\.\d+)\s*px$/i.exec(csVal);
          if (cm) {
            const px = parseFloat(cm[1]);
            if (isFinite(px)) return px;
          }
        } catch (_) { /* fallback below */ }
      }

      const absFactors = { pt: 96 / 72, pc: 16, in: 96, cm: 96 / 2.54, mm: 96 / 25.4, q: 96 / 101.6 };
      if (absFactors[unit]) return num * absFactors[unit];

      const getRootFontSize = () => {
        if (typeof document !== 'undefined' && document.documentElement && typeof window !== 'undefined' && window.getComputedStyle) {
          const rfs = parseFloat(window.getComputedStyle(document.documentElement).fontSize);
          if (isFinite(rfs) && rfs > 0) return rfs;
        }
        return 16;
      };
      const getRefFontSize = () => {
        const refEl = (prop === 'font-size') ? (el && el.parentNode && el.parentNode.nodeType === 1 ? el.parentNode : null) : el;
        if (refEl && typeof window !== 'undefined' && window.getComputedStyle) {
          const inRefDefs = !!(refEl.closest && refEl.closest('defs, symbol'));
          if (!inRefDefs) {
            const pfs = parseFloat(window.getComputedStyle(refEl).fontSize);
            if (isFinite(pfs) && pfs > 0) return pfs;
          }
        }
        if (refEl && refEl.getAttribute) {
          const rawFs = getInlineStyleProp(refEl, 'font-size') || refEl.getAttribute('font-size') || '';
          if (rawFs && rawFs.toLowerCase() !== s) {
            const parsed = parseSvgLengthPx(refEl, 'font-size', rawFs, 16, measureEl, false);
            if (isFinite(parsed) && parsed > 0) return parsed;
          }
        }
        if (measureEl && measureEl !== el && typeof window !== 'undefined' && window.getComputedStyle) {
          try {
            const mfs = parseFloat(window.getComputedStyle(measureEl).fontSize);
            if (isFinite(mfs) && mfs > 0) return mfs;
          } catch (_) {}
        }
        return 16;
      };

      if (unit === 'rem') return num * getRootFontSize();
      if (unit === 'em') return num * getRefFontSize();
      if (unit === '%') return (num / 100) * getRefFontSize();
      return num;
    }

    function readTextProps(target) {
      const el = target && target.el;
      const measureEl = target && target.measureEl;
      const text = readTextTarget(target);
      const fontFamily = cleanFontFamilyName(getSvgTextStyleVal(el, 'font-family', measureEl));
      const fsRes = resolveSvgTextStyle(el, 'font-size', measureEl);
      const fontSize = clamp(parseSvgLengthPx(fsRes.owner || el, 'font-size', fsRes.val, 48, measureEl, fsRes.fromUse), 4, 800);
      const fontWeight = normalizeFontWeight(getSvgTextStyleVal(el, 'font-weight', measureEl));
      const lsRes = resolveSvgTextStyle(el, 'letter-spacing', measureEl);
      const letterSpacing = clamp(parseSvgLengthPx(lsRes.owner || el, 'letter-spacing', lsRes.val, 0, measureEl, lsRes.fromUse), -50, 200);
      const rawAnchor = getSvgTextStyleVal(el, 'text-anchor', measureEl).toLowerCase();
      const textAnchor = (rawAnchor === 'middle' || rawAnchor === 'end') ? rawAnchor : 'start';
      const fill = getSvgTextStyleVal(el, 'fill', measureEl) || '#000000';
      const isGradientFill = /^url\(/i.test(fill);
      const fillHex = normalizeHexColor(fill, '#000000');
      const stroke = getSvgTextStyleVal(el, 'stroke', measureEl) || 'none';
      const swRes = resolveSvgTextStyle(el, 'stroke-width', measureEl);
      const strokeWidth = Math.max(0, parseSvgLengthPx(swRes.owner || el, 'stroke-width', swRes.val, 0, measureEl, swRes.fromUse));
      const hasStroke = stroke !== 'none' && stroke !== 'transparent' && strokeWidth > 0;
      const strokeHex = normalizeHexColor(stroke, '#000000');
      return {
        text, fontFamily, fontSize, fontWeight, letterSpacing, textAnchor,
        fill, isGradientFill, fillHex, stroke, strokeWidth, hasStroke, strokeHex,
      };
    }

    function sanitizeSvgPaintVal(raw, fallback) {
      const norm = normalizeCssPass(String(raw == null ? '' : raw));
      if (norm === null) return fallback;
      const trimmed = norm.trim();
      if (!trimmed) return fallback;
      const low = trimmed.toLowerCase();
      if (low === 'none' || low === 'transparent' || low === 'currentcolor') return low;
      if (LOCAL_URL_REF_RE.test(trimmed)) return trimmed;
      if (/^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(trimmed)) return trimmed;
      if (/^(?:rgb|hsl)a?\(\s*[0-9.,%\s/+-]+\s*\)$/i.test(trimmed)) return trimmed;
      if (/^[a-z]{3,24}$/i.test(trimmed)) return trimmed;
      return fallback;
    }

    function applyTextProp(l, target, prop, val) {
      if (!target || !target.el) return;
      const el = target.el;
      const measureEl = target.measureEl;
      if (prop === 'text') {
        writeTextTarget(target, val);
      } else if (prop === 'fontFamily') {
        const fam = String(val || 'Inter').replace(/['"]/g, '').trim() || 'Inter';
        setSvgTextStyleVal(el, 'font-family', `'${fam}', sans-serif`);
        const cssUrl = googleFontCssUrlForFamily(fam);
        if (cssUrl) {
          const layerId = l && l.id;
          const targetKey = target && target.key;
          if (!activeFontImports.has(cssUrl) && activeFontImports.size >= MAX_INLINE_FONTS) {
            const firstImport = activeFontImports.values().next().value;
            if (firstImport !== undefined) activeFontImports.delete(firstImport);
          }
          activeFontImports.add(cssUrl);
          loadScopedGoogleFont(cssUrl, svgShadow).then(() => {
            if (closed) return;
            const cur0 = byId(layerId);
            if (!cur0) return;
            const curTarget0 = (cur0.textTargets || []).find((t) => t.key === targetKey) || target;
            const w = readTextProps(curTarget0).fontWeight || '400';
            const loadP = (typeof document !== 'undefined' && document.fonts && typeof document.fonts.load === 'function')
              ? document.fonts.load(`${w} 48px "${fam}"`).catch(() => {})
              : Promise.resolve();
            return waitForFontsWithTimeout([loadP], 1500);
          }).then(() => {
            if (closed) return;
            const cur = byId(layerId);
            if (!cur) return;
            const curTarget = (cur.textTargets || []).find((t) => t.key === targetKey) || target;
            if (readTextProps(curTarget).fontFamily.toLowerCase() !== cleanFontFamilyName(fam).toLowerCase()) return;
            refreshSvgTextBounds(cur, false);
            paintSel();
            renderProps(true);
            positionInlineEditor({ keepHorizontal: true });
            scheduleThumbRefresh(cur);
          }).catch(() => {});
        }
      } else if (prop === 'fontSize') {
        const sz = clamp(parseFloat(val) || 12, 4, 800);
        setSvgTextStyleVal(el, 'font-size', fmtSvgNum(sz));
      } else if (prop === 'fontWeight') {
        const fw = normalizeFontWeight(val);
        setSvgTextStyleVal(el, 'font-weight', fw);
        if (typeof document !== 'undefined' && document.fonts && typeof document.fonts.load === 'function') {
          const layerId = l && l.id;
          const targetKey = target && target.key;
          const fam = readTextProps(target).fontFamily || 'Inter';
          document.fonts.load(`${fw} 48px "${fam}"`).then(() => {
            if (closed) return;
            const cur = byId(layerId);
            if (!cur) return;
            const curTarget = (cur.textTargets || []).find((t) => t.key === targetKey) || target;
            const curProps = readTextProps(curTarget);
            if (curProps.fontFamily.toLowerCase() !== cleanFontFamilyName(fam).toLowerCase() || curProps.fontWeight !== fw) return;
            refreshSvgTextBounds(cur, false);
            paintSel();
            renderProps(true);
            positionInlineEditor({ keepHorizontal: true });
            scheduleThumbRefresh(cur);
          }).catch(() => {});
        }
      } else if (prop === 'letterSpacing') {
        const ls = clamp(parseFloat(val) || 0, -50, 200);
        setSvgTextStyleVal(el, 'letter-spacing', fmtSvgNum(ls));
      } else if (prop === 'textAnchor') {
        const a = (val === 'middle' || val === 'end') ? val : 'start';
        setSvgTextStyleVal(el, 'text-anchor', a);
      } else if (prop === 'fill') {
        setSvgTextStyleVal(el, 'fill', sanitizeSvgPaintVal(val, '#000000'));
      } else if (prop === 'stroke') {
        const st = sanitizeSvgPaintVal(val, 'none');
        setSvgTextStyleVal(el, 'stroke', st);
        if (st === 'none') {
          setSvgTextStyleVal(el, 'stroke-width', '0');
        } else {
          const swRes = resolveSvgTextStyle(el, 'stroke-width', measureEl);
          if (parseSvgLengthPx(swRes.owner || el, 'stroke-width', swRes.val, 0, measureEl, swRes.fromUse) <= 0) {
            setSvgTextStyleVal(el, 'stroke-width', '2');
          }
        }
      } else if (prop === 'strokeWidth') {
        const sw = clamp(parseFloat(val) || 0, 0, 100);
        setSvgTextStyleVal(el, 'stroke-width', fmtSvgNum(sw));
        if (sw > 0) {
          const curSt = getSvgTextStyleVal(el, 'stroke', measureEl);
          if (!curSt || curSt === 'none' || curSt === 'transparent') {
            setSvgTextStyleVal(el, 'stroke', '#000000');
          }
        }
      }
      l.textEdited = true;
      if (prop !== 'fill') refreshSvgTextBounds(l, false);
      scheduleThumbRefresh(l);
    }

    function scheduleThumbRefresh(l) {
      if (!liveSvgMode || !l) return;
      if (thumbTimers.has(l.id)) clearTimeout(thumbTimers.get(l.id));
      const t = setTimeout(() => {
        thumbTimers.delete(l.id);
        if (closed) return;
        refreshLayerBmpAsync(l);
      }, 90);
      thumbTimers.set(l.id, t);
    }

    async function refreshLayerBmpAsync(l) {
      if (!liveSvgMode || !l || closed) return;
      const layerId = l.id;
      const seq = (thumbSeqs.get(layerId) || 0) + 1;
      thumbSeqs.set(layerId, seq);
      try {
        const markup = serializeCurrentSvg({ onlyLayer: l, untransformed: true });
        if (!markup) return;
        const svgURL = 'data:image/svg+xml;base64,' + encodeB64Text(markup);
        const im = await I.loadImage(svgURL);
        if (closed || thumbSeqs.get(layerId) !== seq) return;
        const cv = canvasOf(W, H), cx = cv.getContext('2d');
        cx.drawImage(im, 0, 0, W, H);
        const nb = await makeBmp(cv, W, H, !l.locked);
        const cur = byId(layerId);
        if (closed || !cur || thumbSeqs.get(layerId) !== seq) {
          if (nb && nb.url && nb.url.startsWith('blob:')) {
            URL.revokeObjectURL(nb.url);
            const idx = urls.indexOf(nb.url);
            if (idx >= 0) urls.splice(idx, 1);
          }
          return;
        }
        cur.bmp = nb;
        const rowThumb = list.querySelector(`.le-row[data-id="${cur.id}"] .le-thumb img`);
        if (rowThumb) rowThumb.src = nb.url;
        const rowSub = list.querySelector(`.le-row[data-id="${cur.id}"] .le-sub`);
        if (rowSub && !cur.opaque && !nb.empty) rowSub.textContent = `${cur.kind} · ${Math.round(cur.w)}×${Math.round(cur.h)}`;
      } catch (e) {
        console.warn('[layers] could not refresh edited SVG layer thumbnail', e);
      }
    }

    // ---------------- SVG state serialization & restoration ----------------
    function getSvgState() {
      if (!liveSvgMode || !liveSvg) return null;
      const ser = new XMLSerializer();
      const texts = {};
      allTextTargets.forEach((t) => {
        const p = readTextProps(t);
        texts[t.key] = {
          text: p.text,
          fontFamily: p.fontFamily,
          fontSize: p.fontSize,
          fontWeight: p.fontWeight,
          letterSpacing: p.letterSpacing,
          textAnchor: p.textAnchor,
          fill: p.fill,
          stroke: p.stroke,
          strokeWidth: p.strokeWidth,
          xml: ser.serializeToString(t.el),
        };
      });
      const fontImports = Array.from(activeFontImports);
      const layerOrder = layers.map((l) => ({
        svgGroupIndex: l.svgGroupIndex,
        name: l.name,
        kind: l.kind,
        visible: l.visible,
        opacity: l.opacity,
        tx: l.tx,
        ty: l.ty,
        sx: l.sx,
        pivotX: l.pivotX,
        pivotY: l.pivotY,
        baseX: l.baseX,
        baseY: l.baseY,
        baseW: l.baseW,
        baseH: l.baseH,
        x: l.x,
        y: l.y,
        w: l.w,
        h: l.h,
        w0: l.w0,
        h0: l.h0,
        activeTextIdx: l.activeTextIdx || 0,
      }));
      return { texts, fontImports, layerOrder };
    }

    function schedulePostFontBoundsRefresh(fontPromises) {
      if (!liveSvgMode) return;
      waitForFontsWithTimeout(fontPromises, 1500).then(() => {
        if (closed) return;
        const wasEdited = isEdited();
        layers.forEach((l) => {
          if (l.visible && l.textTargets && l.textTargets.length) refreshSvgTextBounds(l, false);
        });
        if (!wasEdited && initial.length === layers.length) {
          const initById = new Map(initial.map((it) => [it.id, it]));
          layers.forEach((l) => {
            const it = initById.get(l.id);
            if (it && l.visible && l.textTargets && l.textTargets.length) {
              it.baseX = l.baseX; it.baseY = l.baseY; it.baseW = l.baseW; it.baseH = l.baseH;
              it.w0 = l.w0; it.h0 = l.h0; it.x = l.x; it.y = l.y; it.w = l.w; it.h = l.h;
            }
          });
        }
        paintSel();
        renderProps(true);
        positionInlineEditor({ keepHorizontal: true });
      });
    }

    function applySvgDomState(svgState, deferBoundsRefresh) {
      if (!liveSvgMode || !liveSvg || !svgState) return [];
      const styleEls = Array.from(liveSvg.querySelectorAll('style'));
      styleEls.forEach((s, i) => {
        if (i < initialStyleTexts.length) s.textContent = initialStyleTexts[i];
        else s.remove();
      });
      const fontPromises = [];
      const rawImports = Array.isArray(svgState.fontImports) ? svgState.fontImports : initialFontImports;
      activeFontImports = new Set();
      rawImports.forEach((u) => {
        if (activeFontImports.size >= MAX_INLINE_FONTS) return;
        const safeUrl = validateGoogleFontUrl(u, false);
        if (safeUrl && !activeFontImports.has(safeUrl)) {
          activeFontImports.add(safeUrl);
          fontPromises.push(loadScopedGoogleFont(safeUrl, svgShadow));
        }
      });
      if (svgState.texts) {
        const scrubTextDescendants = (parent) => {
          for (const ch of Array.from(parent.childNodes)) {
            if (ch.nodeType === 1) {
              const lt = tagNameOf(ch);
              if (lt !== 'tspan' && lt !== 'textpath') { ch.remove(); continue; }
              scrubTextDescendants(ch);
            } else if (ch.nodeType !== 3) {
              ch.remove();
            }
          }
        };
        allTextTargets.forEach((t) => {
          const entry = svgState.texts[t.key];
          if (!entry) return;
          if (entry.xml) {
            try {
              const doc = new DOMParser().parseFromString(`<svg xmlns="${SVG_NS}" xmlns:xlink="${XLINK_NS}">${entry.xml}</svg>`, 'image/svg+xml');
              const rootEl = doc.documentElement;
              if (rootEl && !doc.getElementsByTagName('parsererror').length) {
                sanitizeSvgTree(rootEl);
                const parsedText = rootEl.firstElementChild;
                if (parsedText && tagNameOf(parsedText) === 'text') {
                  scrubTextDescendants(parsedText);
                  const origId = t.el.getAttribute('id');
                  Array.from(t.el.attributes).forEach((a) => removeAttrSafely(t.el, a));
                  Array.from(parsedText.attributes).forEach((a) => {
                    if (a.name === 'xmlns' || a.name.startsWith('xmlns:')) return;
                    if (a.namespaceURI) t.el.setAttributeNS(a.namespaceURI, a.name, a.value);
                    else t.el.setAttribute(a.name, a.value);
                  });
                  if (origId) t.el.setAttribute('id', origId);
                  t.el.setAttribute('data-le-text', t.key);
                  while (t.el.firstChild) t.el.removeChild(t.el.firstChild);
                  Array.from(parsedText.childNodes).forEach((n) => {
                    t.el.appendChild(document.importNode(n, true));
                  });
                  return;
                }
              }
            } catch (e) {
              console.warn('[layers] fallback to structured text state restore', e);
            }
          }
          const layer = layers.find((l) => l.svgGroupIndex === t.gi);
          if (entry.text != null) writeTextTarget(t, entry.text);
          if (layer) {
            if (entry.fontFamily) applyTextProp(layer, t, 'fontFamily', entry.fontFamily);
            if (entry.fontSize) applyTextProp(layer, t, 'fontSize', entry.fontSize);
            if (entry.fontWeight) applyTextProp(layer, t, 'fontWeight', entry.fontWeight);
            if (entry.letterSpacing != null) applyTextProp(layer, t, 'letterSpacing', entry.letterSpacing);
            if (entry.textAnchor) applyTextProp(layer, t, 'textAnchor', entry.textAnchor);
            if (entry.fill) applyTextProp(layer, t, 'fill', entry.fill);
            if (entry.stroke) applyTextProp(layer, t, 'stroke', entry.stroke);
            if (entry.strokeWidth != null) applyTextProp(layer, t, 'strokeWidth', entry.strokeWidth);
          }
        });
      }
      layers.forEach((l) => {
        if (l.textTargets && l.textTargets.length) scheduleThumbRefresh(l);
      });
      if (!deferBoundsRefresh && fontPromises.length) {
        schedulePostFontBoundsRefresh(fontPromises);
      }
      return fontPromises;
    }

    function applyExternalSvgStateOnReopen(extState) {
      if (!liveSvgMode || !extState) return;
      const fontPromises = applySvgDomState(extState, true);
      if (Array.isArray(extState.layerOrder) && extState.layerOrder.length) {
        const byGroup = new Map(layers.map((l) => [l.svgGroupIndex, l]));
        const reordered = [];
        for (const item of extState.layerOrder) {
          const l = byGroup.get(item.svgGroupIndex);
          if (!l) continue;
          byGroup.delete(item.svgGroupIndex);
          if (item.name) l.name = String(item.name).slice(0, 40);
          if (item.kind) l.kind = String(item.kind);
          if (typeof item.visible === 'boolean') l.visible = item.visible;
          if (isFinite(item.opacity)) l.opacity = clamp(Math.round(item.opacity), 0, 100);
          if (isFinite(item.tx)) l.tx = item.tx;
          if (isFinite(item.ty)) l.ty = item.ty;
          if (isFinite(item.sx) && item.sx > 0) l.sx = clamp(item.sx, 0.05, 10);
          if (isFinite(item.pivotX)) l.pivotX = item.pivotX;
          if (isFinite(item.pivotY)) l.pivotY = item.pivotY;
          if (isFinite(item.baseX)) l.baseX = item.baseX;
          if (isFinite(item.baseY)) l.baseY = item.baseY;
          if (isFinite(item.baseW) && item.baseW > 0) { l.baseW = item.baseW; l.w0 = item.baseW; }
          if (isFinite(item.baseH) && item.baseH > 0) { l.baseH = item.baseH; l.h0 = item.baseH; }
          if (isFinite(item.activeTextIdx)) l.activeTextIdx = item.activeTextIdx;
          syncLayerBoxFromTransform(l);
          reordered.push(l);
        }
        byGroup.forEach((l) => reordered.push(l));
        if (reordered.length === layers.length) layers = reordered;
      }
      paintImgs();
      schedulePostFontBoundsRefresh(fontPromises);
    }

    function serializeCurrentSvg(serOpts) {
      if (!liveSvgMode || !liveSvg) return safeSvg || baseSvg || '';
      serOpts = serOpts || {};
      const onlyLayer = serOpts.onlyLayer || null;
      const untransformed = !!serOpts.untransformed;
      const clone = liveSvg.cloneNode(true);
      const ordered = layers.slice().reverse(); // back -> front
      const sampleWrapper = clone.querySelector('[data-le-layer]');
      const container = sampleWrapper ? sampleWrapper.parentNode : clone;

      // Keep orphaned groups hidden (or exclude them from single-layer renders)
      clone.querySelectorAll('[data-le-orphan]').forEach((g) => {
        if (onlyLayer) g.remove();
        else g.setAttribute('display', 'none');
      });

      if (onlyLayer && onlyLayer.svgGroupIndex != null) {
        const onlyGi = String(onlyLayer.svgGroupIndex);
        const matchLayer = layers.find((it) => String(it.svgGroupIndex) === onlyGi) || onlyLayer;
        clone.querySelectorAll('[data-le-layer]').forEach((g) => {
          if (g.getAttribute('data-le-layer') !== onlyGi) {
            g.remove();
            return;
          }
          const tf = untransformed ? '' : svgTransformForLayer(matchLayer);
          if (tf) g.setAttribute('transform', tf);
          else g.removeAttribute('transform');
          g.removeAttribute('display');
          if (!untransformed && matchLayer.opacity != null && matchLayer.opacity < 100) {
            g.setAttribute('opacity', fmtSvgNum(matchLayer.opacity / 100));
          } else {
            g.removeAttribute('opacity');
          }
        });
      } else {
        for (const l of ordered) {
          const g = clone.querySelector(`[data-le-layer="${l.svgGroupIndex}"]`);
          if (!g) continue;
          if (container && g.parentNode === container) container.appendChild(g);
          const tf = untransformed ? '' : svgTransformForLayer(l);
          if (tf) g.setAttribute('transform', tf);
          else g.removeAttribute('transform');
          if (!l.visible) g.setAttribute('display', 'none');
          else g.removeAttribute('display');
          if (l.opacity < 100) g.setAttribute('opacity', fmtSvgNum(l.opacity / 100));
          else g.removeAttribute('opacity');
        }
      }

      // Unwrap trivial single-child layer wrappers that have no transform, opacity, or display overrides
      clone.querySelectorAll('[data-le-layer]').forEach((g) => {
        const isOrphan = g.hasAttribute('data-le-orphan');
        g.removeAttribute('data-le-layer');
        g.removeAttribute('data-le-orphan');
        const hasOverrides = isOrphan || g.hasAttribute('transform') || g.hasAttribute('opacity') || g.hasAttribute('display');
        if (!hasOverrides && g.children.length === 1 && g.parentNode) {
          g.parentNode.replaceChild(g.firstElementChild, g);
        }
      });
      clone.querySelectorAll('[data-le-text],[data-gp3-c],[data-gp3-l],[data-le-orphan]').forEach((el) => {
        el.removeAttribute('data-le-text');
        el.removeAttribute('data-gp3-c');
        el.removeAttribute('data-gp3-l');
        el.removeAttribute('data-le-orphan');
      });
      activeFontImports.forEach((u) => {
        ensureSvgFontImport(clone, u);
      });
      sanitizeSvgTree(clone);
      if (!clone.getAttribute('xmlns')) clone.setAttribute('xmlns', SVG_NS);
      return new XMLSerializer().serializeToString(clone);
    }

    // ---------------- mount ----------------
    document.body.appendChild(root);
    openCount++; stack.push(root);
    document.documentElement.classList.add('le-open');
    $('.le-file').textContent = fileName + (W && H ? ` · ${W} × ${H}` : '');
    requestAnimationFrame(() => root.classList.add('open'));
    setTimeout(() => root.classList.add('open'), 30);
    dialog.focus({ preventScroll: true });

    // ---------------- prepare layers ----------------
    async function prep() {
      const loaded = [];
      for (const s of srcLayers) {
        try { loaded.push({ s, im: await I.loadImage(s.src) }); }
        catch (e) { console.warn('[layers] could not load a layer image', e); }
        if (closed) return;
      }
      if (closed) return;

      const svgWrapperMap = new Map();
      const groupTextTargets = new Map();
      const groupInitiallyHidden = new Map();
      const prepFontPromises = [];
      let svgGroupList = [];

      if (liveSvgMode) {
        try {
          const doc = new DOMParser().parseFromString(baseSvg, 'image/svg+xml');
          const parsedRoot = doc.documentElement;
          if (!parsedRoot || tagNameOf(parsedRoot) !== 'svg' || doc.getElementsByTagName('parsererror').length) {
            throw new Error('Could not parse SVG for live board');
          }
          sanitizeSvgTree(parsedRoot);
          const num = (v) => { const f = parseFloat(v); return isFinite(f) && f > 0 && !/%$/.test(String(v).trim()) ? f : 0; };
          const vb = String(parsedRoot.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
          const hasVB = vb.length === 4 && vb.every(isFinite) && vb[2] > 0 && vb[3] > 0;
          svgVx = hasVB ? vb[0] : 0;
          svgVy = hasVB ? vb[1] : 0;
          svgVw = hasVB ? vb[2] : (num(parsedRoot.getAttribute('width')) || W || 1024);
          svgVh = hasVB ? vb[3] : (num(parsedRoot.getAttribute('height')) || H || svgVw);
          if (!W || !H) {
            if (loaded.length) {
              W = loaded[0].im.naturalWidth;
              H = loaded[0].im.naturalHeight;
            } else {
              W = Math.round(svgVw || 1024);
              H = Math.round(svgVh || 1024);
            }
            $('.le-file').textContent = `${fileName} · ${W} × ${H}`;
          }
          parsedRoot.setAttribute('viewBox', `${svgVx} ${svgVy} ${svgVw} ${svgVh}`);
          parsedRoot.setAttribute('width', String(W));
          parsedRoot.setAttribute('height', String(H));
          if (!parsedRoot.getAttribute('xmlns')) parsedRoot.setAttribute('xmlns', SVG_NS);

          const found = findSvgLayerGroups(parsedRoot, { includeHidden: true });
          if (!found.groups.length) throw new Error('No drawable SVG groups');
          svgGroupList = found.groups;

          const activeGroupIndices = loaded.length
            ? new Set(loaded.map((item, idx) => (item.s && item.s.svgGroupIndex != null) ? item.s.svgGroupIndex : idx))
            : new Set(svgGroupList.map((_, gi) => gi));

          for (let gi = 0; gi < svgGroupList.length; gi++) {
            const grp = svgGroupList[gi];
            const firstEl = grp[0];
            const wrapper = doc.createElementNS(SVG_NS, 'g');
            wrapper.setAttribute('data-le-layer', String(gi));
            if (firstEl && firstEl.parentNode) {
              firstEl.parentNode.insertBefore(wrapper, firstEl);
            } else {
              found.container.appendChild(wrapper);
            }
            const isActiveGroup = activeGroupIndices.has(gi);
            if (!isActiveGroup) {
              wrapper.setAttribute('display', 'none');
              wrapper.setAttribute('data-le-orphan', '1');
              for (const el of grp) wrapper.appendChild(el);
            } else {
              const allHidden = grp.every((el) => isHiddenEl(el));
              if (allHidden) groupInitiallyHidden.set(gi, true);
              for (const el of grp) {
                if (allHidden) {
                  if (el.getAttribute('display') === 'none') el.removeAttribute('display');
                  if (el.getAttribute('visibility') === 'hidden') el.removeAttribute('visibility');
                }
                wrapper.appendChild(el);
              }
            }
          }

          initialFontImports = [];
          activeFontImports = new Set();
          parsedRoot.querySelectorAll('style').forEach((s) => {
            const { imports, rest } = extractGoogleFontImports(s.textContent || '');
            imports.forEach((u) => {
              if (activeFontImports.size >= MAX_INLINE_FONTS) return;
              const safeUrl = validateGoogleFontUrl(u, false);
              if (safeUrl && !activeFontImports.has(safeUrl)) {
                initialFontImports.push(safeUrl);
                activeFontImports.add(safeUrl);
              }
            });
            s.textContent = sanitizeSvgCss(rest, false, false, true);
          });

          board.classList.add('le-live-svg');
          svgHost = document.createElement('div');
          svgHost.className = 'le-svg-host';
          svgShadow = svgHost.attachShadow({ mode: 'open' });
          const shStyle = document.createElement('style');
          shStyle.textContent = ':host { display: block; width: 100%; height: 100%; pointer-events: none; user-select: none; } svg { display: block; width: 100%; height: 100%; overflow: hidden; }';
          svgShadow.appendChild(shStyle);
          liveSvg = document.importNode(parsedRoot, true);
          svgShadow.appendChild(liveSvg);
          board.appendChild(svgHost);

          const firstWrapper = liveSvg.querySelector('[data-le-layer]');
          svgLayerContainer = firstWrapper ? firstWrapper.parentNode : liveSvg;

          initialStyleTexts = Array.from(liveSvg.querySelectorAll('style')).map((s) => s.textContent || '');
          activeFontImports.forEach((u) => {
            prepFontPromises.push(loadScopedGoogleFont(u, svgShadow));
          });

          const claimedDefIds = new Set();
          liveSvg.querySelectorAll('[data-le-layer]').forEach((wEl) => {
            const wId = wEl.getAttribute('id');
            if (wId) claimedDefIds.add(wId);
            wEl.querySelectorAll('[id]').forEach((node) => {
              if (NON_RENDERED_CONTAINERS.has(tagNameOf(node)) || hasNonRenderedAncestor(node, wEl)) return;
              const id = node.getAttribute('id');
              if (id) claimedDefIds.add(id);
            });
          });
          for (let gi = 0; gi < svgGroupList.length; gi++) {
            const wEl = liveSvg.querySelector(`[data-le-layer="${gi}"]`);
            if (wEl) {
              svgWrapperMap.set(gi, wEl);
              if (activeGroupIndices.has(gi)) {
                groupTextTargets.set(gi, discoverGroupTextTargets(wEl, gi, claimedDefIds));
              }
            }
          }
        } catch (e) {
          console.warn('[layers] Live-SVG board setup failed; falling back to raster board', e);
          liveSvgMode = false;
          if (svgHost) { svgHost.remove(); svgHost = null; }
          board.classList.remove('le-live-svg');
        }
      }

      // If open({ svg }) was called without pre-split layers, synthesize layer bitmaps from liveSvg groups
      if (!loaded.length && liveSvgMode && svgGroupList.length) {
        for (let gi = 0; gi < svgGroupList.length; gi++) {
          if (closed) return;
          const fakeLayer = { svgGroupIndex: gi };
          const markup = serializeCurrentSvg({ onlyLayer: fakeLayer, untransformed: true });
          const svgURL = 'data:image/svg+xml;base64,' + encodeB64Text(markup);
          try {
            const im = await I.loadImage(svgURL);
            if (closed) return;
            loaded.push({ s: { name: svgLayerName(svgGroupList[gi]), src: svgURL, mimeType: 'image/svg+xml', svgGroupIndex: gi }, im });
          } catch (e) {
            console.warn('[layers] could not load synthesized SVG group', e);
          }
        }
      }
      if (closed) return;

      if (!loaded.length) throw new Error('No layer images could be loaded');
      if (!W || !H) { W = loaded[0].im.naturalWidth; H = loaded[0].im.naturalHeight; $('.le-file').textContent = `${fileName} · ${W} × ${H}`; }
      layout();
      const out = [];
      for (let i = 0; i < loaded.length; i++) {
        if (closed) return;
        const { s, im } = loaded[i];
        const isBg = i === 0;
        const nw = im.naturalWidth || W, nh = im.naturalHeight || H;
        // Base placement of the whole returned image on the canvas (canvas px).
        let P, fitted = false;
        if (s.x != null && s.width != null) P = { x: +s.x, y: +s.y, w: +s.width, h: +(s.height != null ? s.height : s.width * nh / nw) };
        else if (Math.abs(Math.log((nw / nh) / (W / H))) < 0.03) P = { x: 0, y: 0, w: W, h: H };
        else {
          const k = Math.min(W / nw, H / nh); P = { w: nw * k, h: nh * k }; P.x = (W - P.w) / 2; P.y = (H - P.h) / 2; fitted = true;
        }
        let bmp, alpha = true;
        if (isBg) {
          bmp = { draw: im, url: s.src, sw: nw, sh: nh, mask: { c: 1, r: 1, d: new Uint8Array([1]) }, empty: false };
          try { alpha = await I.hasAlpha(im); } catch (_) { alpha = false; }
          if (closed) return;
        } else {
          try { alpha = await I.hasAlpha(im); } catch (_) { alpha = true; }
          if (closed) return;
          bmp = await makeBmp(im, nw, nh, alpha);
          if (closed) return;
        }
        const k = P.w / nw;
        const c = bmp.crop || { x: 0, y: 0 };
        const gi = s.svgGroupIndex != null ? s.svgGroupIndex : i;
        const tTargets = liveSvgMode ? (groupTextTargets.get(gi) || []) : [];
        const initVis = (s.visible !== false) && !groupInitiallyHidden.get(gi);
        const L = {
          id: 'l' + (++idSeq),
          name: s.name || (isBg ? 'Background' : `Layer ${i + 1}`),
          kind: (tTargets.length && !isBg) ? 'Text' : guessKind(s.name, isBg),
          x: P.x + c.x * k, y: P.y + c.y * (P.h / nh), w: bmp.sw * k, h: bmp.sh * (P.h / nh),
          opacity: s.opacity != null ? Math.round(clamp(+s.opacity <= 1 ? +s.opacity * 100 : +s.opacity, 0, 100)) : 100,
          visible: initVis, locked: isBg, bmp, fitted, srcW: nw, srcH: nh,
          opaque: !liveSvgMode && !isBg && !alpha, bgAlpha: isBg && alpha, keyLight: true,
          svgGroupIndex: gi,
          svgGroup: liveSvgMode ? (svgWrapperMap.get(gi) || null) : null,
          textTargets: tTargets,
          activeTextIdx: 0,
          tx: 0, ty: 0, sx: 1,
        };
        L.w0 = L.w; L.h0 = L.h;
        L.baseX = L.x; L.baseY = L.y; L.baseW = L.w; L.baseH = L.h;
        L.pivotX = L.baseX; L.pivotY = L.baseY;
        if (L.opaque) { try { const kk = borderKey(bmp.draw); L.keyLight = !kk || kk.light; } catch (_) {} }
        out.push(L);
      }
      if (closed) return;
      layers = out.reverse();     // top -> bottom
      if (!liveSvgMode) layers.forEach(mountImg);
      layout();
      paintImgs();
      if (liveSvgMode) {
        if (prepFontPromises.length) {
          await waitForFontsWithTimeout(prepFontPromises, 1500);
          if (closed) return;
        }
        layers.forEach((l) => {
          if (l.textTargets && l.textTargets.length) refreshSvgTextBounds(l, true);
        });
      }
      initial = snap();
      if (closed) return;
      if (liveSvgMode && opts.svgState) {
        applyExternalSvgStateOnReopen(opts.svgState);
      }
      ready = true;
      wrap.classList.add('ready');
      selected = opts.select ? (layers.find((l) => l.name === opts.select) || {}).id || null : null;
      layout(); paint();
    }

    async function makeBmp(drawable, sw, sh, hasAlpha) {
      let crop = { x: 0, y: 0, w: sw, h: sh }, empty = false;
      if (hasAlpha) {
        try { const b = alphaBBox(drawable, sw, sh); if (b) crop = b; else empty = true; } catch (_) { /* tainted: keep full */ }
      }
      const cv = canvasOf(crop.w, crop.h);
      const cx = cv.getContext('2d'); cx.imageSmoothingEnabled = false;
      cx.drawImage(drawable, crop.x, crop.y, crop.w, crop.h, 0, 0, cv.width, cv.height);
      let url;
      try { url = await toBlobURL(cv); } catch (_) { url = cv.toDataURL('image/png'); }
      if (closed) {
        if (url && url.startsWith('blob:')) URL.revokeObjectURL(url);
        return { draw: cv, url: '', sw: cv.width, sh: cv.height, crop, mask: buildMask(cv, !hasAlpha), empty };
      }
      if (url.startsWith('blob:')) urls.push(url);
      return { draw: cv, url, sw: cv.width, sh: cv.height, crop, mask: buildMask(cv, !hasAlpha), empty };
    }

    function mountImg(l) {
      const im = document.createElement('img');
      im.alt = l.name; im.draggable = false; im.decoding = 'async';
      im.src = l.bmp.url;
      board.appendChild(im); imgs[l.id] = im;
    }

    // ---------------- layout / zoom ----------------
    function layout(anchor) {
      if (!W || !H) return;
      const sw = stage.clientWidth, sh = stage.clientHeight;
      if (!sw || !sh) return;
      // Match the stage padding in layers.css: phones (≤640px wide) and short screens (≤500px tall) use compact padding.
      const narrow = window.innerWidth <= 640, short = !narrow && window.innerHeight <= 500;
      fit = Math.max(0.01, Math.min((sw - (narrow ? 24 : short ? 28 : 96)) / W, (sh - (narrow ? 80 : short ? 68 : 112)) / H));
      const prev = scale;
      scale = fit * zoomMul;
      let ax, ay, fx, fy;
      if (anchor && prev) {
        const r = wrap.getBoundingClientRect();
        fx = (anchor.x - r.left) / prev; fy = (anchor.y - r.top) / prev; ax = anchor.x; ay = anchor.y;
      }
      wrap.style.width = Math.round(W * scale) + 'px';
      wrap.style.height = Math.round(H * scale) + 'px';
      board.style.backgroundSize = clamp(Math.round(12), 8, 16) + 'px ' + clamp(Math.round(12), 8, 16) + 'px';
      $('.le-zoom').textContent = Math.round(scale * 100) + '%';
      if (anchor && prev) {
        const r = wrap.getBoundingClientRect();
        stage.scrollLeft += r.left + fx * scale - ax;
        stage.scrollTop += r.top + fy * scale - ay;
      }
      paintSel(); paintHover(); positionInlineEditor({ keepHorizontal: Math.abs(scale - prev) < 0.05 });
    }
    function zoomBy(f, anchor) {
      zoomMul = clamp(zoomMul * f, 0.25, 8);
      if (!anchor) { const r = stage.getBoundingClientRect(); anchor = { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }
      layout(anchor);
    }
    function zoomFit() { zoomMul = 1; layout(); stage.scrollLeft = 0; stage.scrollTop = 0; }
    const ro = window.ResizeObserver ? new ResizeObserver(() => layout()) : null;
    if (ro) ro.observe(stage); else window.addEventListener('resize', () => layout());

    // ---------------- painting ----------------
    function paintImgs() {
      if (liveSvgMode && liveSvg) {
        const ordered = layers.slice().reverse(); // back -> front
        for (const l of ordered) {
          const g = l.svgGroup;
          if (!g) continue;
          if (svgLayerContainer && g.parentNode === svgLayerContainer) {
            svgLayerContainer.appendChild(g);
          }
          const tf = svgTransformForLayer(l);
          if (tf) g.setAttribute('transform', tf);
          else g.removeAttribute('transform');
          if (!l.visible) g.setAttribute('display', 'none');
          else g.removeAttribute('display');
          if (l.opacity < 100) g.setAttribute('opacity', fmtSvgNum(l.opacity / 100));
          else g.removeAttribute('opacity');
        }
        return;
      }
      const n = layers.length;
      layers.forEach((l, idx) => {
        const im = imgs[l.id]; if (!im) return;
        if (im.getAttribute('src') !== l.bmp.url) im.src = l.bmp.url;
        im.style.left = (l.x / W * 100) + '%';
        im.style.top = (l.y / H * 100) + '%';
        im.style.width = (l.w / W * 100) + '%';
        im.style.height = (l.h / H * 100) + '%';
        im.style.zIndex = String(n - idx);
        im.style.opacity = String(l.opacity / 100);
        im.classList.toggle('off', !l.visible);
      });
    }
    function boxStyle(el, l) {
      el.style.left = (l.x * scale) + 'px'; el.style.top = (l.y * scale) + 'px';
      el.style.width = (l.w * scale) + 'px'; el.style.height = (l.h * scale) + 'px';
    }
    function paintSel() {
      const l = selected && byId(selected);
      if (!ready || !l || !l.visible) { selBox.style.display = 'none'; return; }
      selBox.style.display = 'block'; boxStyle(selBox, l);
      selBox.classList.toggle('locked', !!l.locked);
      $('.le-sel-name').textContent = l.name;
      $('.le-sel-dims').textContent = `${Math.round(l.w)} × ${Math.round(l.h)}`;
      selBox.classList.toggle('clip-top', l.y * scale < 26);
      selBox.classList.toggle('clip-bottom', (H - l.y - l.h) * scale < 30);
    }
    function paintHover() {
      const l = hoverId && hoverId !== selected && byId(hoverId);
      if (!l || !l.visible) { hoverBox.style.display = 'none'; return; }
      hoverBox.style.display = 'block'; boxStyle(hoverBox, l);
    }
    function paintChrome() {
      $('[data-t="undo"]').disabled = !undoStack.length;
      $('[data-t="redo"]').disabled = !redoStack.length;
      const ed = isEdited();
      $('[data-t="reset"]').disabled = !ed;
      $('.le-edited').hidden = !ed;
      $('.le-count').textContent = String(layers.length);
      $('.le-showall').disabled = layers.every((l) => l.visible);
    }
    function paint() {
      if (!ready) return;
      paintImgs(); paintSel(); paintHover(); renderList(); renderProps(); paintChrome();
    }
    function paintLive() { paintImgs(); paintSel(); renderProps(true); }

    // ---------------- history ----------------
    function restoreSnapState(st) {
      if (drag) {
        drag = null;
        wrap.classList.remove('moving', 'panning');
        showGuides(null, null);
      }
      closeInlineTextEditor();
      layers = st.map((l) => ({ ...l }));
      if (liveSvgMode && st._svgState) {
        applySvgDomState(st._svgState);
      }
      if (selected && !byId(selected)) selected = null;
      paint();
    }
    function commit() { undoStack.push(snap()); if (undoStack.length > 100) undoStack.shift(); redoStack = []; }
    function undo() { if (busy || !undoStack.length) return; redoStack.push(snap()); restoreSnapState(undoStack.pop()); }
    function redo() { if (busy || !redoStack.length) return; undoStack.push(snap()); restoreSnapState(redoStack.pop()); }

    // ---------------- on-canvas inline text editor ----------------
    function measureTextTargetClientRect(l, target) {
      if (!target || !target.el) return null;
      const inDefs = !!(target.el.closest && target.el.closest('defs, symbol'));
      if (!inDefs && typeof target.el.getBoundingClientRect === 'function') {
        const r = target.el.getBoundingClientRect();
        if (r && r.width >= 2 && r.height >= 2) {
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height };
        }
      }
      if (target.measureEl && target.measureEl !== target.el && typeof target.measureEl.getBoundingClientRect === 'function') {
        const sharedCount = (l && l.textTargets) ? l.textTargets.filter((t) => t.measureEl === target.measureEl).length : 0;
        if (sharedCount === 1) {
          const mr = target.measureEl.getBoundingClientRect();
          if (mr && mr.width >= 2 && mr.height >= 2) {
            return { left: mr.left, top: mr.top, right: mr.right, bottom: mr.bottom, width: mr.width, height: mr.height };
          }
        }
      }
      if (l && W > 0 && H > 0 && scale > 0) {
        const firstSpan = target.el.querySelector('tspan');
        const rawX = parseFloat(target.el.getAttribute('x') ?? (firstSpan && firstSpan.getAttribute('x')) ?? '');
        const rawY = parseFloat(target.el.getAttribute('y') ?? (firstSpan && firstSpan.getAttribute('y')) ?? '');
        if (isFinite(rawX) || isFinite(rawY)) {
          const x = isFinite(rawX) ? rawX : svgVx + svgVw / 2;
          const y = isFinite(rawY) ? rawY : svgVy + svgVh / 2;
          const p = readTextProps(target);
          const fs = p.fontSize || 48;
          const lines = String(p.text || '').split('\n');
          const maxChars = Math.max(1, ...lines.map((s) => s.length));
          const bw = Math.max(fs, maxChars * fs * 0.6);
          const bh = Math.max(fs, lines.length * fs * 1.2);
          const bx = p.textAnchor === 'middle' ? x - bw / 2 : p.textAnchor === 'end' ? x - bw : x;
          const by = y - fs * 0.85;
          const useX = (target.measureEl && target.measureEl !== target.el) ? (parseFloat(target.measureEl.getAttribute('x') || '0') || 0) : 0;
          const useY = (target.measureEl && target.measureEl !== target.el) ? (parseFloat(target.measureEl.getAttribute('y') || '0') || 0) : 0;
          const cBaseX = (bx + useX - svgVx) * (W / Math.max(1, svgVw));
          const cBaseY = (by + useY - svgVy) * (H / Math.max(1, svgVh));
          const cBaseW = bw * (W / Math.max(1, svgVw));
          const cBaseH = bh * (H / Math.max(1, svgVh));
          const px = isFinite(l.pivotX) ? l.pivotX : l.baseX;
          const py = isFinite(l.pivotY) ? l.pivotY : l.baseY;
          const sx = isFinite(l.sx) && l.sx > 0 ? l.sx : 1;
          const tx = isFinite(l.tx) ? l.tx : 0;
          const ty = isFinite(l.ty) ? l.ty : 0;
          const cx = px + tx + (cBaseX - px) * sx;
          const cy = py + ty + (cBaseY - py) * sx;
          const cw = cBaseW * sx;
          const ch = cBaseH * sx;
          const wr = wrap.getBoundingClientRect();
          const left = wr.left + cx * scale;
          const top = wr.top + cy * scale;
          const width = Math.max(4, cw * scale);
          const height = Math.max(4, ch * scale);
          return { left, top, right: left + width, bottom: top + height, width, height };
        }
      }
      if (target.measureEl && typeof target.measureEl.getBoundingClientRect === 'function') {
        const mr = target.measureEl.getBoundingClientRect();
        if (mr && (mr.width > 0 || mr.height > 0)) {
          return { left: mr.left, top: mr.top, right: mr.right, bottom: mr.bottom, width: mr.width, height: mr.height };
        }
      }
      return null;
    }

    function positionInlineEditor(opts) {
      if (!inlineEditor) return;
      const keepHorizontal = !!(opts && opts.keepHorizontal);
      const { l, target, ta, ring } = inlineEditor;
      const wr = wrap.getBoundingClientRect();
      const wrapW = Math.max(1, wr.width || Math.round(W * scale));
      const wrapH = Math.max(1, wr.height || Math.round(H * scale));
      let left = l.x * scale, top = l.y * scale, width = l.w * scale, height = l.h * scale;
      const tr = target ? measureTextTargetClientRect(l, target) : null;
      if (tr && tr.width >= 2 && tr.height >= 2 && wr.width > 0) {
        left = tr.left - wr.left;
        top = tr.top - wr.top;
        width = tr.width;
        height = tr.height;
      }
      if (ring) {
        ring.style.left = Math.round(left - 4) + 'px';
        ring.style.top = Math.round(top - 4) + 'px';
        ring.style.width = Math.max(12, Math.round(width + 8)) + 'px';
        ring.style.height = Math.max(12, Math.round(height + 8)) + 'px';
      }
      const lineCount = clamp(String(ta.value || '').split('\n').length, 1, 4);
      ta.rows = lineCount;
      const maxAllowedW = Math.max(160, wrapW - 16);
      if (!keepHorizontal || !inlineEditor.anchorWidth) {
        inlineEditor.anchorWidth = Math.min(maxAllowedW, clamp(Math.round(width), 200, 340));
      }
      const editorWidth = Math.min(maxAllowedW, inlineEditor.anchorWidth);
      ta.style.width = editorWidth + 'px';
      ta.style.height = 'auto';
      const editorHeight = clamp(ta.scrollHeight || (lineCount * 19 + 14), 36, 108);
      ta.style.height = editorHeight + 'px';

      const sr = stage.getBoundingClientRect();
      const visLeft = (sr.width > 0 && wr.width > 0) ? clamp(sr.left - wr.left + 8, 4, Math.max(4, wrapW - editorWidth - 4)) : 4;
      const visRight = (sr.width > 0 && wr.width > 0) ? clamp(sr.right - wr.left - 8, visLeft + editorWidth, wrapW - 4) : wrapW - 4;
      const minX = Math.max(4, Math.min(visLeft, wrapW - editorWidth - 4));
      const maxX = Math.max(minX, Math.min(visRight - editorWidth, wrapW - editorWidth - 4));
      if (!keepHorizontal || inlineEditor.anchorLeft == null) {
        const centeredX = Math.round(left + width / 2 - editorWidth / 2);
        inlineEditor.anchorLeft = clamp(centeredX, minX, maxX);
      } else {
        inlineEditor.anchorLeft = clamp(inlineEditor.anchorLeft, minX, maxX);
      }
      ta.style.left = Math.round(inlineEditor.anchorLeft) + 'px';

      const gap = 10;
      const belowTop = Math.round(top + height + gap);
      const aboveTop = Math.round(top - editorHeight - gap);
      const visTop = (sr.height > 0 && wr.height > 0) ? Math.max(4, sr.top - wr.top + 8) : 4;
      const visBottom = (sr.height > 0 && wr.height > 0) ? Math.min(wrapH - 4, sr.bottom - wr.top - 8) : wrapH - 4;
      const overflowsBelow = (belowTop + editorHeight > visBottom) || (belowTop + editorHeight > wrapH - 4);
      const hasRoomAbove = aboveTop >= visTop;
      const placeAbove = overflowsBelow && hasRoomAbove;
      const maxTop = Math.max(visTop, Math.min(visBottom, wrapH - 4) - editorHeight);
      const editorTop = placeAbove
        ? Math.max(visTop, aboveTop)
        : clamp(belowTop, visTop, maxTop);
      ta.style.top = Math.round(editorTop) + 'px';
      ta.classList.toggle('above', placeAbove);
    }

    function closeInlineTextEditor() {
      if (!inlineEditor) return;
      const { ta, ring } = inlineEditor;
      inlineEditor = null;
      if (ring && ring.parentNode) ring.parentNode.removeChild(ring);
      if (ta && ta.parentNode) ta.parentNode.removeChild(ta);
    }

    function openInlineTextEditor(l, target) {
      if (!liveSvgMode || !l || !target) return;
      closeInlineTextEditor();
      const ring = document.createElement('div');
      ring.className = 'le-inline-target';
      overlay.appendChild(ring);
      const ta = document.createElement('textarea');
      ta.className = 'le-inline-text';
      ta.setAttribute('aria-label', `Edit text for ${l.name}`);
      ta.value = readTextTarget(target);
      overlay.appendChild(ta);
      inlineEditor = { l, target, ta, ring, committed: false, anchorLeft: null, anchorWidth: null };
      positionInlineEditor();
      ta.focus();
      ta.select();

      ta.addEventListener('pointerdown', (ev) => ev.stopPropagation());
      ta.addEventListener('dblclick', (ev) => ev.stopPropagation());
      ta.addEventListener('input', () => {
        if (!inlineEditor) return;
        if (!inlineEditor.committed) {
          commit();
          inlineEditor.committed = true;
        }
        applyTextProp(l, target, 'text', ta.value);
        paintSel();
        paintChrome();
        positionInlineEditor({ keepHorizontal: true });
        const inspTa = props.querySelector('[data-tp="text"]');
        if (inspTa && document.activeElement !== inspTa) inspTa.value = ta.value;
        const chip = props.querySelector(`[data-tchip="${l.activeTextIdx || 0}"]`);
        if (chip) {
          const shortTxt = (ta.value || '').replace(/\s+/g, ' ').trim().slice(0, 18) || `Text ${(l.activeTextIdx || 0) + 1}`;
          chip.textContent = shortTxt;
        }
      });
      ta.addEventListener('keydown', (ev) => {
        ev.stopPropagation();
        if (ev.key === 'Escape') {
          ev.preventDefault();
          closeInlineTextEditor();
          dialog.focus({ preventScroll: true });
        } else if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) {
          ev.preventDefault();
          closeInlineTextEditor();
          dialog.focus({ preventScroll: true });
        } else if (ev.key === 'Enter' && !ev.shiftKey && !ev.altKey && !ev.isComposing && !ta.value.includes('\n')) {
          ev.preventDefault();
          closeInlineTextEditor();
          dialog.focus({ preventScroll: true });
        }
      });
      ta.addEventListener('blur', () => {
        closeInlineTextEditor();
      });
    }

    // ---------------- canvas interaction ----------------
    const toCanvas = (e) => { const r = wrap.getBoundingClientRect(); return { x: (e.clientX - r.left) / scale, y: (e.clientY - r.top) / scale }; };
    function hitTestLayer(l, p) {
      if (!l || !l.visible || l.locked) return false;
      const isTextLayer = liveSvgMode && ((l.textTargets && l.textTargets.length > 0) || l.textEdited);
      if (!isTextLayer && l.bmp.empty) return false;
      const pad = isTextLayer ? 4 / Math.max(0.25, scale) : 0;
      if (p.x < l.x - pad || p.y < l.y - pad || p.x > l.x + l.w + pad || p.y > l.y + l.h + pad) return false;
      if (isTextLayer) return true;
      const m = l.bmp.mask;
      const cx = clamp(Math.floor((p.x - l.x) / Math.max(1, l.w) * m.c), 0, m.c - 1);
      const cy = clamp(Math.floor((p.y - l.y) / Math.max(1, l.h) * m.r), 0, m.r - 1);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = cx + dx, yy = cy + dy;
        if (xx >= 0 && yy >= 0 && xx < m.c && yy < m.r && m.d[yy * m.c + xx]) return true;
      }
      return false;
    }
    function hitTest(p) {
      for (const l of layers) {
        if (hitTestLayer(l, p)) return l;
      }
      return null;
    }
    const capture = (el, e) => { try { el.setPointerCapture(e.pointerId); } catch (_) {} };
    let drag = null;

    function setTool(t) {
      tool = t;
      $$('.le-tools [data-t="move"], .le-tools [data-t="pan"]').forEach((b) => b.classList.toggle('active', b.dataset.t === t));
      wrap.classList.toggle('pan', t === 'pan' || spaceHeld);
    }
    const panning = () => tool === 'pan' || spaceHeld;

    wrap.addEventListener('pointerdown', (e) => {
      if (!ready || e.button !== 0) return;
      if (e.target.closest('.le-inline-text')) return;
      if (inlineEditor) closeInlineTextEditor();
      closeKeys();
      const handle = e.target.closest('.h');
      if (panning()) {
        drag = { mode: 'pan', sx: e.clientX, sy: e.clientY, sl: stage.scrollLeft, st: stage.scrollTop };
        wrap.classList.add('panning');
      } else if (handle && selected) {
        const l = byId(selected); if (!l || l.locked) return;
        commit();
        drag = { mode: 'resize', h: handle.dataset.h, l, p0: toCanvas(e), o: { x: l.x, y: l.y, w: l.w, h: l.h }, changed: false };
      } else {
        const l = hitTest(toCanvas(e));
        if (renaming) finishRename(true);
        selected = l ? l.id : null; hoverId = null; paint();
        if (!l) return;
        commit();
        drag = { mode: 'move', l, p0: toCanvas(e), o: { x: l.x, y: l.y }, changed: false };
        wrap.classList.add('moving');
      }
      drag.target = e.currentTarget; capture(wrap, e);
      e.preventDefault();
    });
    wrap.addEventListener('dblclick', (e) => {
      if (!ready || !liveSvgMode || panning()) return;
      const pt = toCanvas(e);
      let l = (selected && byId(selected) && hitTestLayer(byId(selected), pt)) ? byId(selected) : hitTest(pt);
      if (!l || !l.textTargets || !l.textTargets.length) return;
      if (selected !== l.id) { selected = l.id; paint(); }
      let bestIdx = clamp(l.activeTextIdx || 0, 0, l.textTargets.length - 1);
      if (l.textTargets.length > 1) {
        let bestDist = Infinity;
        l.textTargets.forEach((t, idx) => {
          const r = measureTextTargetClientRect(l, t);
          if (!r || (r.width <= 0 && r.height <= 0)) return;
          const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
          const d = (e.clientX - cx) ** 2 + (e.clientY - cy) ** 2;
          if (d < bestDist) { bestDist = d; bestIdx = idx; }
        });
        if (bestIdx !== l.activeTextIdx) {
          l.activeTextIdx = bestIdx;
          renderProps();
        }
      }
      openInlineTextEditor(l, l.textTargets[bestIdx]);
    });
    stage.addEventListener('pointerdown', (e) => {
      if (e.target !== stage || !ready) return;
      if (inlineEditor) closeInlineTextEditor();
      if (panning()) { drag = { mode: 'pan', sx: e.clientX, sy: e.clientY, sl: stage.scrollLeft, st: stage.scrollTop }; capture(stage, e); return; }
      if (selected) { selected = null; paint(); }
    });

    function snapMove(l, nx, ny, e) {
      const th = 6 / scale; let gx = null, gy = null;
      if (!e.altKey) {
        const xs = [0, W / 2, W], ys = [0, H / 2, H];
        layers.forEach((o) => { if (o !== l && o.visible && !o.locked && !o.bmp.empty) { xs.push(o.x, o.x + o.w / 2, o.x + o.w); ys.push(o.y, o.y + o.h / 2, o.y + o.h); } });
        let best = th;
        for (const c of xs) for (const off of [0, l.w / 2, l.w]) { const dd = Math.abs(nx + off - c); if (dd < best) { best = dd; gx = c; nx = c - off; } }
        best = th;
        for (const c of ys) for (const off of [0, l.h / 2, l.h]) { const dd = Math.abs(ny + off - c); if (dd < best) { best = dd; gy = c; ny = c - off; } }
      }
      return { nx, ny, gx, gy };
    }
    function showGuides(gx, gy) {
      if (gx == null) gV.style.display = 'none'; else { gV.style.display = 'block'; gV.style.left = (gx * scale) + 'px'; }
      if (gy == null) gH.style.display = 'none'; else { gH.style.display = 'block'; gH.style.top = (gy * scale) + 'px'; }
    }

    function onDragMove(e) {
      if (!drag) {
        if (!ready || panning()) { wrap.style.cursor = ''; if (hoverId) { hoverId = null; paintHover(); } return; }
        const l = hitTest(toCanvas(e));
        const id = l ? l.id : null;
        if (id !== hoverId) { hoverId = id; paintHover(); }
        wrap.style.cursor = l ? (l.id === selected ? 'move' : 'pointer') : '';
        return;
      }
      if (drag.mode === 'pan') { stage.scrollLeft = drag.sl - (e.clientX - drag.sx); stage.scrollTop = drag.st - (e.clientY - drag.sy); return; }
      const p = toCanvas(e), dx = p.x - drag.p0.x, dy = p.y - drag.p0.y, l = drag.l;
      if (Math.abs(dx) + Math.abs(dy) > 0.5 / scale) drag.changed = true;
      if (!drag.changed) return;
      if (drag.mode === 'move') {
        let nx = drag.o.x + dx, ny = drag.o.y + dy;
        if (e.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) ny = drag.o.y; else nx = drag.o.x; }
        const s = snapMove(l, nx, ny, e);
        const finalX = e.shiftKey && Math.abs(dx) <= Math.abs(dy) ? drag.o.x : s.nx;
        const finalY = e.shiftKey && Math.abs(dx) > Math.abs(dy) ? drag.o.y : s.ny;
        setLayerPos(l, finalX, finalY);
        showGuides(s.gx, s.gy);
      } else {
        const o = drag.o, ar = o.w / o.h, hd = drag.h;
        const wx = o.w + (hd.includes('e') ? dx : -dx);
        const wy = (o.h + (hd.includes('s') ? dy : -dy)) * ar;
        const rawW = Math.abs(wx - o.w) > Math.abs(wy - o.w) ? wx : wy;
        let w;
        if (liveSvgMode) {
          const baseW = Math.max(1, l.baseW || l.w0 || 1);
          const maxW = baseW * 10;
          const minW = Math.min(maxW, Math.max(Math.min(16, baseW), baseW * 0.05));
          w = clamp(rawW, minW, maxW);
        } else {
          w = Math.max(16, rawW);
        }
        const h = w / ar;
        const nx = hd.includes('w') ? o.x + o.w - w : o.x;
        const ny = hd.includes('n') ? o.y + o.h - h : o.y;
        setLayerBox(l, nx, ny, w, h);
      }
      paintLive();
    }
    function endDrag() {
      if (!drag) return;
      if ((drag.mode === 'move' || drag.mode === 'resize') && !drag.changed) undoStack.pop();
      drag = null; wrap.classList.remove('moving', 'panning'); showGuides(null, null); paint();
    }
    wrap.addEventListener('pointermove', onDragMove);
    stage.addEventListener('pointermove', (e) => { if (drag && drag.mode === 'pan' && e.currentTarget === stage && e.target === stage) onDragMove(e); });
    wrap.addEventListener('pointerup', endDrag);
    wrap.addEventListener('pointercancel', endDrag);
    stage.addEventListener('pointerup', endDrag);
    wrap.addEventListener('pointerleave', () => { if (!drag && hoverId) { hoverId = null; paintHover(); } });
    stage.addEventListener('wheel', (e) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      zoomBy(Math.exp(-e.deltaY * 0.0025), { x: e.clientX, y: e.clientY });
    }, { passive: false });

    // ---------------- toolbar ----------------
    $('.le-tools').addEventListener('click', (e) => {
      const b = e.target.closest('[data-t]'); if (!b || b.disabled) return;
      const t = b.dataset.t;
      if (t === 'move' || t === 'pan') setTool(t);
      else if (t === 'zin') zoomBy(1.25);
      else if (t === 'zout') zoomBy(1 / 1.25);
      else if (t === 'fit') zoomFit();
      else if (t === 'undo') undo();
      else if (t === 'redo') redo();
      else if (t === 'reset') resetAll();
    });
    function resetAll() {
      if (busy || !isEdited()) return;
      commit();
      restoreSnapState(initial);
      toast('Reset to the model’s original layers', true);
    }
    $('.le-showall').addEventListener('click', () => {
      if (layers.every((l) => l.visible)) return;
      commit();
      layers.forEach((l) => { l.visible = true; });
      paintImgs();
      if (liveSvgMode) {
        layers.forEach((l) => {
          if (l.visible && l.textTargets && l.textTargets.length) refreshSvgTextBounds(l, false);
        });
      }
      paint();
    });

    // ---------------- layer list ----------------
    function rowHTML(l, idx) {
      const movable = !l.locked;
      const first = idx === 0, last = idx >= layers.length - 2;
      const isTextLayer = liveSvgMode && l.textTargets && l.textTargets.length > 0;
      const sub = (!isTextLayer && l.bmp.empty) ? 'Empty layer'
        : l.opaque ? `<span class="le-warn-dot icon xs fill" aria-hidden="true">warning</span>Opaque layer`
        : `${esc(l.kind)} · ${Math.round(l.w)}×${Math.round(l.h)}`;
      return `
        <span class="le-grip" title="${movable ? 'Drag to reorder' : 'Background stays at the bottom'}" aria-hidden="true"><span class="icon">${movable ? 'drag_indicator' : 'lock'}</span></span>
        <span class="le-thumb checkerboard${l.kind === 'Text' || l.kind === 'Logo' ? ' text' : ''}${l.locked ? ' bg' : ''}"><img src="${esc(l.bmp.url)}" alt="" draggable="false"></span>
        <span class="le-txt"><span class="le-nm" title="Double-click to rename">${esc(l.name)}</span><span class="le-sub">${sub}</span></span>
        ${movable ? `<span class="le-ord">
          <button class="btn-icon" data-a="up" title="Bring forward" aria-label="Bring forward" ${first ? 'disabled' : ''}><span class="icon">arrow_upward</span></button>
          <button class="btn-icon" data-a="down" title="Send backward" aria-label="Send backward" ${last ? 'disabled' : ''}><span class="icon">arrow_downward</span></button></span>` : ''}
        <button class="btn-icon le-eye" data-a="eye" title="${l.visible ? 'Hide layer' : 'Show layer'}" aria-label="${l.visible ? 'Hide' : 'Show'} ${esc(l.name)}" aria-pressed="${!l.visible}"><span class="icon">${l.visible ? 'visibility' : 'visibility_off'}</span></button>`;
    }
    function renderList() {
      if (renaming) return;
      $$('.le-row').forEach((r) => r.remove());
      layers.forEach((l, idx) => {
        const r = document.createElement('div');
        r.className = 'le-row' + (l.id === selected ? ' sel' : '') + (l.visible ? '' : ' hid') + (l.locked ? ' locked' : '') + (l.opaque ? ' opaque' : '');
        r.dataset.id = l.id; r.setAttribute('role', 'option'); r.setAttribute('aria-selected', String(l.id === selected));
        r.innerHTML = rowHTML(l, idx);
        list.appendChild(r);
      });
    }
    function toggleVis(id) {
      const l = byId(id); if (!l) return;
      commit();
      l.visible = !l.visible;
      paintImgs();
      if (liveSvgMode && l.visible && l.textTargets && l.textTargets.length) {
        refreshSvgTextBounds(l, false);
      }
      paint();
    }
    function moveBy(id, d) {
      const i = layers.findIndex((l) => l.id === id), j = i + d;
      if (i < 0 || j < 0 || j >= layers.length - 1 || layers[i].locked) return;
      commit(); [layers[i], layers[j]] = [layers[j], layers[i]]; selected = id; paint();
    }
    function moveTo(id, pos) {
      const i = layers.findIndex((l) => l.id === id); if (i < 0 || layers[i].locked) return;
      const target = pos === 'front' ? 0 : layers.length - 2; if (i === target) return;
      commit(); const [l] = layers.splice(i, 1); layers.splice(target, 0, l); paint();
    }
    list.addEventListener('click', (e) => {
      const r = e.target.closest('.le-row'); if (!r || ldragJustEnded) return;
      const a = e.target.closest('[data-a]'); const id = r.dataset.id;
      if (a) { if (a.disabled) return; if (a.dataset.a === 'eye') toggleVis(id); else moveBy(id, a.dataset.a === 'up' ? -1 : 1); return; }
      if (selected !== id) { selected = id; paint(); }
    });
    list.addEventListener('dblclick', (e) => { const nm = e.target.closest('.le-nm'); if (nm) startRename(nm.closest('.le-row').dataset.id); });

    function startRename(id) {
      const l = byId(id); const row = list.querySelector(`.le-row[data-id="${id}"]`); if (!l || !row) return;
      selected = id; paint();
      const row2 = list.querySelector(`.le-row[data-id="${id}"]`);
      const nm = row2.querySelector('.le-nm');
      const inp = document.createElement('input');
      inp.className = 'le-rename'; inp.value = l.name; inp.maxLength = 40; inp.setAttribute('aria-label', 'Layer name');
      nm.replaceWith(inp); renaming = { id, inp };
      inp.focus(); inp.select();
      inp.addEventListener('keydown', (ev) => {
        ev.stopPropagation();
        if (ev.key === 'Enter') finishRename(true);
        else if (ev.key === 'Escape') finishRename(false);
      });
      inp.addEventListener('blur', () => finishRename(true));
    }
    function finishRename(save) {
      if (!renaming) return;
      const { id, inp } = renaming; renaming = null;
      const l = byId(id); const v = inp.value.replace(/\s+/g, ' ').trim();
      if (save && l && v && v !== l.name) { commit(); l.name = v; if (imgs[id]) imgs[id].alt = v; }
      paint(); dialog.focus({ preventScroll: true });
    }

    // drag-to-reorder (whole row, 4px threshold; grip starts immediately)
    let ldrag = null, ldragJustEnded = false;
    list.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target.closest('button, input')) return;
      const r = e.target.closest('.le-row'); if (!r || r.classList.contains('locked')) return;
      ldrag = { id: r.dataset.id, row: r, y0: e.clientY, started: false, to: null };
      if (e.target.closest('.le-grip')) beginRowDrag();
      capture(list, e);
    });
    function beginRowDrag() {
      const rows = $$('.le-row');
      ldrag.started = true; ldrag.rows = rows; ldrag.rects = rows.map((x) => x.getBoundingClientRect());
      ldrag.from = rows.indexOf(ldrag.row);
      ldrag.row.classList.add('dragging'); list.classList.add('sorting');
      if (selected !== ldrag.id) { selected = ldrag.id; rows.forEach((x) => x.classList.toggle('sel', x === ldrag.row)); paintSel(); renderProps(); }
    }
    list.addEventListener('pointermove', (e) => {
      if (!ldrag) return;
      let dy = e.clientY - ldrag.y0;
      if (!ldrag.started) { if (Math.abs(dy) < 4) return; beginRowDrag(); }
      const R = ldrag.rects, from = ldrag.from, m = R.length - 1; // movable rows exclude the background (last)
      const pitch = R.length > 1 ? R[1].top - R[0].top : R[0].height;
      dy = clamp(dy, R[0].top - R[from].top, R[m - 1].top - R[from].top);
      ldrag.row.style.transform = `translateY(${dy}px)`;
      const to = clamp(Math.round((R[from].top + dy - R[0].top) / pitch), 0, m - 1); // final index
      ldrag.to = to;
      ldrag.rows.forEach((r, k) => {
        if (k === from || k >= m) return;
        const shift = from < to && k > from && k <= to ? -pitch : (to < from && k >= to && k < from ? pitch : 0);
        r.style.transform = shift ? `translateY(${shift}px)` : '';
      });
    });
    function endRowDrag() {
      if (!ldrag) return;
      const d = ldrag; ldrag = null; dropLine.style.display = 'none'; list.classList.remove('sorting');
      if (!d.started) return;
      ldragJustEnded = true; setTimeout(() => { ldragJustEnded = false; }, 0);
      const from = layers.findIndex((l) => l.id === d.id), to = d.to;
      if (to != null && to !== from) { commit(); const [l] = layers.splice(from, 1); layers.splice(to, 0, l); }
      paint();
    }
    list.addEventListener('pointerup', endRowDrag);
    list.addEventListener('pointercancel', endRowDrag);

    // ---------------- properties ----------------
    function sliderHTML(k, label) {
      return `<div class="le-slider" data-k="${k}"><div class="le-track" role="slider" tabindex="0" aria-label="${label}"><div class="le-fill"></div><div class="le-knob"></div></div>
        <label class="le-num"><input type="number" data-n="${k}" aria-label="${label} percent"><span>%</span></label></div>`;
    }
    const RANGES = { scale: [10, 400], opacity: [0, 100] };
    function valOf(l, k) {
      if (k === 'scale') {
        const ratio = liveSvgMode ? (isFinite(l.sx) && l.sx > 0 ? l.sx : 1) : (l.w / Math.max(1, l.w0));
        return Math.round(ratio * 100);
      }
      return l.opacity;
    }
    function setSlider(k, v) {
      const s = props.querySelector(`.le-slider[data-k="${k}"]`); if (!s) return;
      const [a, b] = RANGES[k]; const p = clamp((v - a) / (b - a), 0, 1) * 100;
      s.querySelector('.le-fill').style.width = p + '%'; s.querySelector('.le-knob').style.left = p + '%';
      const t = s.querySelector('.le-track'); t.setAttribute('aria-valuenow', v); t.setAttribute('aria-valuemin', a); t.setAttribute('aria-valuemax', b);
      const n = s.querySelector('input'); if (document.activeElement !== n) n.value = v;
    }
    function applyVal(l, k, v) {
      const [a, b] = RANGES[k]; v = Math.round(clamp(v, a, b));
      if (k === 'scale') {
        const cx = l.x + l.w / 2, cy = l.y + l.h / 2;
        const nw = (liveSvgMode ? l.baseW : l.w0) * v / 100;
        const nh = (liveSvgMode ? l.baseH : l.h0) * v / 100;
        setLayerBox(l, cx - nw / 2, cy - nh / 2, nw, nh);
      } else {
        l.opacity = v;
      }
      return v;
    }

    function textInspectorHTML(l) {
      if (!liveSvgMode || !l.textTargets || !l.textTargets.length) return '';
      l.activeTextIdx = clamp(l.activeTextIdx || 0, 0, l.textTargets.length - 1);
      const activeTarget = l.textTargets[l.activeTextIdx];
      const tp = readTextProps(activeTarget);

      const fontNames = CURATED_FONTS.map((f) => f.name);
      allTextTargets.forEach((t) => {
        const fam = cleanFontFamilyName(getSvgTextStyleVal(t.el, 'font-family', t.measureEl));
        if (fam && !fontNames.some((n) => n.toLowerCase() === fam.toLowerCase())) fontNames.unshift(fam);
      });
      if (tp.fontFamily && !fontNames.some((n) => n.toLowerCase() === tp.fontFamily.toLowerCase())) {
        fontNames.unshift(tp.fontFamily);
      }

      const chipsHTML = l.textTargets.length > 1 ? `<div class="le-text-chips" role="tablist" aria-label="Text elements in layer">${
        l.textTargets.map((t, i) => {
          const preview = (readTextTarget(t) || '').replace(/\s+/g, ' ').trim().slice(0, 18) || `Text ${i + 1}`;
          return `<button type="button" class="le-text-chip${i === l.activeTextIdx ? ' active' : ''}" data-tchip="${i}" role="tab" aria-selected="${i === l.activeTextIdx}">${esc(preview)}</button>`;
        }).join('')
      }</div>` : '';

      const weights = [
        ['300', '300 · Light'],
        ['400', '400 · Regular'],
        ['500', '500 · Medium'],
        ['600', '600 · SemiBold'],
        ['700', '700 · Bold'],
        ['800', '800 · ExtraBold'],
        ['900', '900 · Black'],
      ];

      return `
        <div class="le-item le-text-sec">
          <div class="le-label-row"><span class="le-label">Text</span><span class="le-hint-inline">Double-click canvas to edit inline</span></div>
          ${chipsHTML}
          <textarea class="le-textarea" data-tp="text" rows="2" aria-label="Text content">${esc(tp.text)}</textarea>
          <div class="le-subrow">
            <select class="le-select" data-tp="fontFamily" aria-label="Font family">
              ${fontNames.map((fn) => `<option value="${esc(fn)}"${fn.toLowerCase() === tp.fontFamily.toLowerCase() ? ' selected' : ''}>${esc(fn)}</option>`).join('')}
            </select>
          </div>
          <div class="le-grid2">
            <label class="le-field"><span class="k">Size</span><input type="number" data-tp="fontSize" min="4" max="800" step="1" value="${Math.round(tp.fontSize)}" aria-label="Font size"><span class="u">px</span></label>
            <select class="le-select" data-tp="fontWeight" aria-label="Font weight">
              ${weights.map(([w, lbl]) => `<option value="${w}"${w === tp.fontWeight ? ' selected' : ''}>${lbl}</option>`).join('')}
            </select>
          </div>
          <div class="le-grid2">
            <label class="le-field"><span class="k">Track</span><input type="number" data-tp="letterSpacing" min="-50" max="200" step="0.5" value="${Number(tp.letterSpacing.toFixed(1))}" aria-label="Letter spacing"><span class="u">px</span></label>
            <div class="le-align-seg" role="group" aria-label="Text alignment">
              <button type="button" class="btn-icon${tp.textAnchor === 'start' ? ' active' : ''}" data-talign="start" title="Align left" aria-label="Align left" aria-pressed="${tp.textAnchor === 'start'}"><span class="icon sm">format_align_left</span></button>
              <button type="button" class="btn-icon${tp.textAnchor === 'middle' ? ' active' : ''}" data-talign="middle" title="Align center" aria-label="Align center" aria-pressed="${tp.textAnchor === 'middle'}"><span class="icon sm">format_align_center</span></button>
              <button type="button" class="btn-icon${tp.textAnchor === 'end' ? ' active' : ''}" data-talign="end" title="Align right" aria-label="Align right" aria-pressed="${tp.textAnchor === 'end'}"><span class="icon sm">format_align_right</span></button>
            </div>
          </div>
          <div class="le-color-grid">
            <div class="le-color-row">
              <span class="le-color-lbl">Fill</span>
              <input type="color" class="le-color-swatch" data-tp="fillColor" value="${esc(tp.fillHex)}" aria-label="Fill color">
              <input type="text" class="le-color-hex" data-tp="fillHex" value="${esc(tp.fillHex)}" maxlength="7" aria-label="Fill hex">
              ${tp.isGradientFill ? '<span class="badge neutral le-grad-badge" title="Using SVG gradient">Gradient</span>' : ''}
            </div>
            <div class="le-color-row">
              <span class="le-color-lbl">Stroke</span>
              <input type="color" class="le-color-swatch" data-tp="strokeColor" value="${esc(tp.strokeHex)}" aria-label="Stroke color">
              <label class="le-field le-stroke-w"><span class="k">W</span><input type="number" data-tp="strokeWidth" min="0" max="100" step="0.5" value="${Number(tp.strokeWidth.toFixed(1))}" aria-label="Stroke width"><span class="u">px</span></label>
              <button type="button" class="btn-icon sm" data-tp="strokeClear" title="No stroke" aria-label="Remove stroke" ${tp.hasStroke ? '' : 'disabled'}><span class="icon xs">block</span></button>
            </div>
          </div>
        </div>`;
    }

    function bindTextInspector(l) {
      if (!liveSvgMode || !l.textTargets || !l.textTargets.length) return;
      l.activeTextIdx = clamp(l.activeTextIdx || 0, 0, l.textTargets.length - 1);
      const activeTarget = l.textTargets[l.activeTextIdx];

      props.querySelectorAll('[data-tchip]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const idx = parseInt(btn.dataset.tchip, 10);
          if (isFinite(idx) && idx !== l.activeTextIdx) {
            l.activeTextIdx = clamp(idx, 0, l.textTargets.length - 1);
            renderProps();
          }
        });
      });

      const stopKeys = (el) => {
        if (!el) return;
        el.addEventListener('keydown', (ev) => {
          if (ev.key === 'Escape') { el.blur(); return; }
          ev.stopPropagation();
        });
      };

      const ta = props.querySelector('[data-tp="text"]');
      if (ta) {
        let sessionCommitted = false;
        ta.addEventListener('focus', () => { sessionCommitted = false; });
        ta.addEventListener('input', () => {
          if (!sessionCommitted) { commit(); sessionCommitted = true; }
          applyTextProp(l, activeTarget, 'text', ta.value);
          paintImgs(); paintSel(); paintChrome();
          if (inlineEditor && inlineEditor.target === activeTarget && document.activeElement !== inlineEditor.ta) {
            inlineEditor.ta.value = ta.value;
            positionInlineEditor();
          }
          const chip = props.querySelector(`[data-tchip="${l.activeTextIdx}"]`);
          if (chip) {
            const preview = (ta.value || '').replace(/\s+/g, ' ').trim().slice(0, 18) || `Text ${l.activeTextIdx + 1}`;
            chip.textContent = preview;
          }
        });
        stopKeys(ta);
      }

      ['fontFamily', 'fontWeight'].forEach((k) => {
        const sel = props.querySelector(`[data-tp="${k}"]`);
        if (!sel) return;
        sel.addEventListener('change', () => {
          commit();
          applyTextProp(l, activeTarget, k, sel.value);
          paintImgs(); paintSel(); paintChrome();
        });
        stopKeys(sel);
      });

      ['fontSize', 'letterSpacing', 'strokeWidth'].forEach((k) => {
        const inp = props.querySelector(`[data-tp="${k}"]`);
        if (!inp) return;
        let numCommitted = false;
        inp.addEventListener('focus', () => { numCommitted = false; });
        const onNum = () => {
          const v = parseFloat(inp.value);
          if (!isFinite(v)) return;
          if (!numCommitted) { commit(); numCommitted = true; }
          applyTextProp(l, activeTarget, k, v);
          if (k === 'strokeWidth') {
            const clr = props.querySelector('[data-tp="strokeClear"]');
            if (clr) clr.disabled = v <= 0;
          }
          paintImgs(); paintSel(); paintChrome();
        };
        inp.addEventListener('input', onNum);
        inp.addEventListener('change', onNum);
        inp.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') inp.blur();
          if (ev.key !== 'Escape') ev.stopPropagation();
        });
      });

      props.querySelectorAll('[data-talign]').forEach((btn) => {
        btn.addEventListener('click', () => {
          commit();
          applyTextProp(l, activeTarget, 'textAnchor', btn.dataset.talign);
          paintImgs(); paintSel(); renderProps(); paintChrome();
        });
      });

      const fillSwatch = props.querySelector('[data-tp="fillColor"]');
      const fillHex = props.querySelector('[data-tp="fillHex"]');
      if (fillSwatch) {
        let colorCommitted = false;
        fillSwatch.addEventListener('pointerdown', () => { colorCommitted = false; });
        fillSwatch.addEventListener('focus', () => { colorCommitted = false; });
        fillSwatch.addEventListener('input', () => {
          if (!colorCommitted) { commit(); colorCommitted = true; }
          applyTextProp(l, activeTarget, 'fill', fillSwatch.value);
          if (fillHex && document.activeElement !== fillHex) fillHex.value = fillSwatch.value;
          const grad = props.querySelector('.le-grad-badge');
          if (grad) grad.remove();
          paintImgs(); paintChrome();
        });
      }
      if (fillHex) {
        fillHex.addEventListener('change', () => {
          const hex = normalizeHexColor(fillHex.value, null);
          if (!hex) { fillHex.value = readTextProps(activeTarget).fillHex; return; }
          commit();
          applyTextProp(l, activeTarget, 'fill', hex);
          fillHex.value = hex;
          if (fillSwatch) fillSwatch.value = hex;
          const grad = props.querySelector('.le-grad-badge');
          if (grad) grad.remove();
          paintImgs(); paintChrome();
        });
        fillHex.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') fillHex.blur();
          if (ev.key !== 'Escape') ev.stopPropagation();
        });
      }

      const strokeSwatch = props.querySelector('[data-tp="strokeColor"]');
      const strokeClear = props.querySelector('[data-tp="strokeClear"]');
      if (strokeSwatch) {
        let stCommitted = false;
        strokeSwatch.addEventListener('pointerdown', () => { stCommitted = false; });
        strokeSwatch.addEventListener('focus', () => { stCommitted = false; });
        strokeSwatch.addEventListener('input', () => {
          if (!stCommitted) { commit(); stCommitted = true; }
          applyTextProp(l, activeTarget, 'stroke', strokeSwatch.value);
          const swInp = props.querySelector('[data-tp="strokeWidth"]');
          if (swInp && (parseFloat(swInp.value) || 0) <= 0) swInp.value = '2';
          if (strokeClear) strokeClear.disabled = false;
          paintImgs(); paintSel(); paintChrome();
        });
      }
      if (strokeClear) {
        strokeClear.addEventListener('click', () => {
          commit();
          applyTextProp(l, activeTarget, 'stroke', 'none');
          renderProps(); paintImgs(); paintSel(); paintChrome();
        });
      }
    }

    function renderProps(liveOnly) {
      const l = selected && byId(selected);
      if (liveOnly && l && props.dataset.for === l.id) {
        const X = props.querySelector('[data-p="x"]'), Y = props.querySelector('[data-p="y"]');
        if (X && document.activeElement !== X) X.value = Math.round(l.x);
        if (Y && document.activeElement !== Y) Y.value = Math.round(l.y);
        setSlider('scale', valOf(l, 'scale')); setSlider('opacity', l.opacity);
        return;
      }
      props.dataset.for = l ? l.id : '';
      if (!l) {
        props.innerHTML = `<div class="le-sec">Layer</div>
          <div class="le-empty">Select a layer on the canvas or in the list to move, scale or change its opacity.</div>
          <div class="le-meta"><span>Canvas</span><span>${W} × ${H}</span></div>
          <div class="le-meta"><span>Layers</span><span>${fgCount()} + background</span></div>`;
        return;
      }
      const idx = layers.indexOf(l), first = idx === 0, last = idx >= layers.length - 2;
      if (l.locked) {
        props.innerHTML = `<div class="le-sec"><span class="le-sec-nm">${esc(l.name)}</span><span class="badge neutral">${esc(l.kind)}</span></div>
          <div class="le-empty">The clean plate is the scene with every foreground layer removed and filled in. It stays at the bottom and can’t be moved.</div>
          <div class="le-rowctl"><span>Show background</span><button class="toggle ${l.visible ? 'on' : ''}" data-p="bgvis" role="switch" aria-checked="${l.visible}" aria-label="Show background"></button></div>
          ${textInspectorHTML(l)}
          ${l.fitted ? `<div class="le-hint"><span class="icon xs">aspect_ratio</span>Returned at ${l.srcW} × ${l.srcH} — scaled to fit the canvas.</div>` : ''}`;
        props.querySelector('[data-p="bgvis"]').addEventListener('click', () => toggleVis(l.id));
        bindTextInspector(l);
        return;
      }
      const warn = l.opaque ? `
        <div class="le-warn" role="note"><span class="icon sm">warning</span><div>
          <div>This layer came back opaque — it may cover layers below.</div>
          <button class="btn sm le-warn-act" data-p="knock"><span class="icon xs">auto_fix_high</span>${l.keyLight ? 'Remove white background' : 'Remove background color'}</button>
        </div></div>` : '';
      props.innerHTML = `
        <div class="le-sec"><span class="le-sec-nm">${esc(l.name)}</span><span class="badge neutral">${esc(l.kind)}</span></div>
        ${warn}
        ${textInspectorHTML(l)}
        <div class="le-item"><div class="le-label">Arrange</div>
          <div class="le-arrange">
            <button class="btn-icon" data-z="front" title="Bring to front" aria-label="Bring to front" ${first ? 'disabled' : ''}><span class="icon sm">flip_to_front</span></button>
            <button class="btn-icon" data-z="up" title="Bring forward ( ] )" aria-label="Bring forward" ${first ? 'disabled' : ''}><span class="icon sm">arrow_upward</span></button>
            <button class="btn-icon" data-z="down" title="Send backward ( [ )" aria-label="Send backward" ${last ? 'disabled' : ''}><span class="icon sm">arrow_downward</span></button>
            <button class="btn-icon" data-z="back" title="Send to back" aria-label="Send to back" ${last ? 'disabled' : ''}><span class="icon sm">flip_to_back</span></button>
            <span class="grow"></span>
            <button class="btn-icon" data-z="ch" title="Center horizontally" aria-label="Center horizontally"><span class="icon sm">align_horizontal_center</span></button>
            <button class="btn-icon" data-z="cv" title="Center vertically" aria-label="Center vertically"><span class="icon sm">align_vertical_center</span></button>
          </div></div>
        <div class="le-item"><div class="le-label">Position</div>
          <div class="le-pos">
            <label class="le-field"><span class="k">X</span><input type="number" data-p="x" value="${Math.round(l.x)}" aria-label="X position"><span class="u">px</span></label>
            <label class="le-field"><span class="k">Y</span><input type="number" data-p="y" value="${Math.round(l.y)}" aria-label="Y position"><span class="u">px</span></label>
          </div></div>
        <div class="le-item"><div class="le-label">Scale</div>${sliderHTML('scale', 'Scale')}</div>
        <div class="le-item"><div class="le-label">Opacity</div>${sliderHTML('opacity', 'Opacity')}</div>
        ${l.fitted ? `<div class="le-hint"><span class="icon xs">aspect_ratio</span>Returned at ${l.srcW} × ${l.srcH} — scaled to fit the canvas.</div>` : ''}`;
      setSlider('scale', valOf(l, 'scale')); setSlider('opacity', l.opacity);
      bindTextInspector(l);
      props.querySelectorAll('[data-z]').forEach((b) => b.addEventListener('click', () => {
        const z = b.dataset.z;
        if (z === 'up') moveBy(l.id, -1); else if (z === 'down') moveBy(l.id, 1);
        else if (z === 'ch') { commit(); setLayerPos(l, W / 2 - l.w / 2, l.y); paint(); }
        else if (z === 'cv') { commit(); setLayerPos(l, l.x, H / 2 - l.h / 2); paint(); }
        else moveTo(l.id, z);
      }));
      props.querySelectorAll('[data-p="x"], [data-p="y"]').forEach((inp) => {
        inp.addEventListener('change', () => {
          const v = parseFloat(inp.value);
          if (!isFinite(v)) { renderProps(true); return; }
          commit();
          if (inp.dataset.p === 'x') setLayerPos(l, v, l.y);
          else setLayerPos(l, l.x, v);
          paint();
        });
        inp.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') inp.blur(); ev.stopPropagation(); });
      });
      const kn = props.querySelector('[data-p="knock"]'); if (kn) kn.addEventListener('click', () => removeBg(l.id));
      props.querySelectorAll('.le-slider').forEach((s) => bindSlider(s, l));
    }
    function bindSlider(s, l) {
      const k = s.dataset.k, [a, b] = RANGES[k], t = s.querySelector('.le-track'), n = s.querySelector('input');
      const set = (e) => { const r = t.getBoundingClientRect(); const v = applyVal(l, k, a + clamp((e.clientX - r.left) / r.width, 0, 1) * (b - a)); setSlider(k, v); paintImgs(); paintSel(); };
      t.addEventListener('pointerdown', (e) => { commit(); capture(t, e); set(e); t.onpointermove = set; e.preventDefault(); });
      const up = () => { if (t.onpointermove) { t.onpointermove = null; paint(); } };
      t.addEventListener('pointerup', up); t.addEventListener('pointercancel', up);
      t.addEventListener('keydown', (e) => {
        const d = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -10, PageUp: 10 }[e.key];
        if (!d) return; e.preventDefault(); e.stopPropagation();
        if (!e.repeat) commit(); setSlider(k, applyVal(l, k, valOf(l, k) + d * (e.shiftKey ? 10 : 1))); paintImgs(); paintSel(); paintChrome();
      });
      n.addEventListener('change', () => { const v = parseFloat(n.value); if (!isFinite(v)) { setSlider(k, valOf(l, k)); return; } commit(); applyVal(l, k, v); paint(); });
      n.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') n.blur(); ev.stopPropagation(); });
    }

    // ---------------- remove background (client-side) ----------------
    async function removeBg(id) {
      const l0 = byId(id); if (!l0 || busy || closed) return;
      busy = true;
      const btn = props.querySelector('[data-p="knock"]'); if (btn) { btn.disabled = true; btn.innerHTML = '<span class="icon xs le-spin">progress_activity</span>Removing…'; }
      await new Promise((r) => setTimeout(r, 16));
      if (closed) { busy = false; return; }
      const l = byId(id);
      if (!l) { busy = false; return; }
      try {
        const out = knockout(l.bmp.draw);
        if (!out) { toast('Couldn’t find a solid background to remove'); busy = false; if (!closed) renderProps(); return; }
        const nb = await makeBmp(out, out.width, out.height, true);
        const cur = byId(id);
        if (closed || !cur) {
          if (nb && nb.url && nb.url.startsWith('blob:')) {
            URL.revokeObjectURL(nb.url);
            const idx = urls.indexOf(nb.url);
            if (idx >= 0) urls.splice(idx, 1);
          }
          busy = false;
          return;
        }
        const old = cur.bmp, kx = cur.w / old.sw, ky = cur.h / old.sh;
        commit();
        cur.x += nb.crop.x * kx; cur.y += nb.crop.y * ky; cur.w = nb.sw * kx; cur.h = nb.sh * ky;
        cur.w0 *= nb.sw / old.sw; cur.h0 *= nb.sh / old.sh;
        cur.bmp = nb; cur.opaque = false;
        paint(); toast('Background removed', true);
      } catch (e) {
        console.warn('[layers] knockout failed', e);
        if (!closed) { toast('Couldn’t remove the background in this browser'); renderProps(); }
      }
      busy = false;
    }

    // ---------------- toast ----------------
    let toastT = null, toastUndo = false;
    function toast(msg, withUndo, ms) {
      if (closed) return;
      $('.le-toast-txt').textContent = msg; toastUndo = !!withUndo;
      $('.le-toast-act').style.display = withUndo ? '' : 'none';
      $('.le-toast').classList.add('show'); clearTimeout(toastT);
      toastT = setTimeout(() => { if (!closed) $('.le-toast').classList.remove('show'); }, ms || 3200);
    }
    $('.le-toast-act').addEventListener('click', () => { if (toastUndo) undo(); $('.le-toast').classList.remove('show'); });

    // ---------------- keys popover ----------------
    function closeKeys() { $('.le-keys').hidden = true; $('.le-kbd-btn').classList.remove('active'); }
    $('.le-kbd-btn').addEventListener('click', (e) => { e.stopPropagation(); const k = $('.le-keys'); k.hidden = !k.hidden; $('.le-kbd-btn').classList.toggle('active', !k.hidden); });
    root.addEventListener('pointerdown', (e) => { if (!e.target.closest('.le-keys, .le-kbd-btn')) closeKeys(); });

    // ---------------- keyboard ----------------
    function onKey(e) {
      if (closed) return;
      if (stack[stack.length - 1] !== root) return;
      const tag = (e.target && e.target.tagName) || '';
      const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable);
      const mod = e.metaKey || e.ctrlKey, k = e.key;
      if (k === 'Escape') {
        e.preventDefault(); e.stopPropagation();
        if (!$('.le-keys').hidden) closeKeys();
        else if (inlineEditor) { closeInlineTextEditor(); dialog.focus({ preventScroll: true }); }
        else if (typing) e.target.blur();
        else if (selected) { selected = null; paint(); }
        else close('dismiss');
        return;
      }
      if (typing) return;
      const ctl = e.target && e.target.closest ? e.target.closest('button, .le-track, [role="switch"]') : null;
      if (ctl && root.contains(ctl) && (k === ' ' || k === 'Enter')) return;           // native activation
      if (ctl && ctl.classList.contains('le-track') && /^(Arrow|Page)/.test(k)) return; // slider handles its own keys
      e.stopPropagation();
      if (mod && (k === 'z' || k === 'Z')) { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
      if (mod && (k === 'y' || k === 'Y')) { e.preventDefault(); redo(); return; }
      if (mod && k === '0') { e.preventDefault(); zoomFit(); return; }
      if (mod && (k === '=' || k === '+')) { e.preventDefault(); zoomBy(1.25); return; }
      if (mod && k === '-') { e.preventDefault(); zoomBy(1 / 1.25); return; }
      if (mod) return;
      if (k === ' ') { e.preventDefault(); if (!spaceHeld) { spaceHeld = true; setTool(tool); } return; }
      if (k === 'v' || k === 'V') { setTool('move'); return; }
      if (k === '0') { zoomFit(); return; }
      if (k === '=' || k === '+') { zoomBy(1.25); return; }
      if (k === '-' || k === '_') { zoomBy(1 / 1.25); return; }
      if (!ready) return;
      const l = selected && byId(selected);
      if (!l) return;
      if (k === 'h' || k === 'H') { toggleVis(l.id); return; }
      if (k === 'F2' || (k === 'Enter' && !ctl)) { e.preventDefault(); startRename(l.id); return; }
      if (l.locked) return;
      const step = e.shiftKey ? 10 : 1;
      const v = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[k];
      if (v) {
        e.preventDefault();
        if (!e.repeat) commit();
        setLayerPos(l, l.x + v[0] * step, l.y + v[1] * step);
        paintLive(); paintChrome(); renderList();
        return;
      }
      if (k === ']') { moveBy(l.id, -1); return; }
      if (k === '[') { moveBy(l.id, 1); return; }
    }
    function onKeyUp(e) { if (e.key === ' ' && spaceHeld) { spaceHeld = false; setTool(tool); } }
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('keyup', onKeyUp, true);

    // ---------------- export ----------------
    function renderCanvas(only) {
      const c = canvasOf(W, H), x = c.getContext('2d');
      x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
      for (let i = layers.length - 1; i >= 0; i--) {
        const l = layers[i];
        if (only ? l !== only : !l.visible) continue;
        if (l.bmp.empty) continue;
        x.globalAlpha = l.opacity / 100;
        x.drawImage(l.bmp.draw, l.x, l.y, l.w, l.h);
      }
      x.globalAlpha = 1;
      return c;
    }

    async function renderCanvasAsync(only) {
      if (!liveSvgMode || !liveSvg) return renderCanvas(only);
      if (!only && layers.every((l) => !l.visible)) return canvasOf(W, H);
      try {
        const rawSvg = serializeCurrentSvg({ onlyLayer: only || null });
        const inlined = await inlineFontsForRaster(rawSvg);
        const svgURL = 'data:image/svg+xml;base64,' + encodeB64Text(inlined);
        const im = await I.loadImage(svgURL);
        const c = canvasOf(W, H), x = c.getContext('2d');
        x.imageSmoothingEnabled = true; x.imageSmoothingQuality = 'high';
        x.drawImage(im, 0, 0, W, H);
        return c;
      } catch (e) {
        console.warn('[layers] live SVG canvas rasterization fallback', e);
        return renderCanvas(only);
      }
    }

    const bgCovers = () => { const bg = layers[layers.length - 1]; return bg && bg.locked && bg.visible && bg.opacity === 100 && !bg.bgAlpha; };
    function compositeDataURL(forPrompt) {
      const c = renderCanvas();
      return forPrompt && bgCovers() ? c.toDataURL('image/jpeg', 0.95) : c.toDataURL('image/png');
    }
    async function compositeDataURLAsync(forPrompt) {
      const c = await renderCanvasAsync();
      return forPrompt && bgCovers() ? c.toDataURL('image/jpeg', 0.95) : c.toDataURL('image/png');
    }
    function backToFront() { return layers.slice().reverse(); }
    async function zipBlob() {
      const files = [], manifest = { width: W, height: H, source: fileName, layers: [] };
      const compCv = await renderCanvasAsync();
      if (closed) return null;
      files.push({ name: 'composite.png', data: await toBlob(compCv) });
      if (closed) return null;
      if (liveSvgMode) {
        const svgOut = serializeCurrentSvg();
        if (svgOut) files.push({ name: 'layers.svg', data: new Blob([svgOut], { type: 'image/svg+xml' }) });
      }
      const ordered = backToFront();
      for (let i = 0; i < ordered.length; i++) {
        if (closed) return null;
        const l = ordered[i];
        const fname = `${String(i + 1).padStart(2, '0')}_${slug(l.name)}.png`;
        const layerCv = await renderCanvasAsync(l);
        if (closed) return null;
        files.push({ name: fname, data: await toBlob(layerCv) });
        manifest.layers.push({ file: fname, name: l.name, kind: l.kind, x: Math.round(l.x), y: Math.round(l.y), width: Math.round(l.w), height: Math.round(l.h), opacity: l.opacity / 100, visible: l.visible });
      }
      if (closed) return null;
      files.push({ name: 'layers.json', data: new Blob([JSON.stringify(manifest, null, 2)], { type: 'application/json' }) });
      return { blob: await I.makeZip(files), files: files.map((f) => f.name) };
    }
    async function withBusy(btn, fn) {
      if (busy || !ready || closed) return; busy = true;
      const html = btn.innerHTML; btn.disabled = true; btn.classList.add('busy');
      btn.innerHTML = '<span class="icon le-spin">progress_activity</span>' + btn.textContent.trim();
      await new Promise((r) => setTimeout(r, 16));
      if (closed) { busy = false; return; }
      try { await fn(); } catch (e) { console.warn('[layers]', e); toast('Something went wrong — try again'); }
      busy = false;
      if (!closed) { btn.disabled = false; btn.classList.remove('busy'); btn.innerHTML = html; }
    }
    $('.le-foot').addEventListener('click', (e) => {
      const b = e.target.closest('[data-act]'); if (!b || b.disabled) return;
      const act = b.dataset.act;
      if (act === 'zip') withBusy(b, async () => {
        const res = await zipBlob();
        if (closed || !res) return;
        await I.download(res.blob, `${slug(baseName)}_layers.zip`);
        toast(`Downloaded ${slug(baseName)}_layers.zip · ${layers.length} layers + composite`);
      });
      else if (act === 'svg' && (liveSvgMode || safeSvg)) withBusy(b, async () => {
        const outSvg = liveSvgMode ? serializeCurrentSvg() : safeSvg;
        if (closed) return;
        await I.download(new Blob([outSvg], { type: 'image/svg+xml' }), `${slug(baseName)}_layers.svg`);
        toast('Downloaded the layered SVG · text stays editable in design tools');
      });
      else if (act === 'png') withBusy(b, async () => {
        const cv = await renderCanvasAsync();
        if (closed) return;
        const blob = await toBlob(cv);
        if (closed) return;
        await I.download(blob, `${slug(baseName)}_${isEdited() ? 'edited' : 'layers'}.png`);
        const hidden = layers.filter((l) => !l.visible).length;
        toast(`Exported ${W} × ${H} PNG` + (hidden ? ` · ${hidden} hidden layer${hidden > 1 ? 's' : ''} excluded` : ''));
      });
      else if (act === 'use') withBusy(b, async () => {
        const comp = await compositeDataURLAsync(true);
        if (closed) return;
        const ed = isEdited();
        const payload = backToFront().map((l, z) => ({
          name: l.name, kind: l.kind, src: l.bmp.draw.toDataURL ? l.bmp.draw.toDataURL('image/png') : l.bmp.url, mimeType: 'image/png',
          x: Math.round(l.x), y: Math.round(l.y), width: Math.round(l.w), height: Math.round(l.h),
          opacity: l.opacity / 100, visible: l.visible, locked: !!l.locked, z,
        }));
        const meta = {
          width: W, height: H, ready, edited: ed,
          svg: liveSvgMode ? (ed ? serializeCurrentSvg() : baseSvg) : null,
          svgState: (liveSvgMode && ed) ? getSvgState() : null,
          compositeDataURL: comp,
        };
        try { opts.onUseInPrompt(comp, payload, meta); }
        finally { close('use'); }
      });
    });
    $('.le-close').addEventListener('click', () => close('dismiss'));

    // ---------------- close ----------------
    function close(reason) {
      if (closed) return; closed = true;
      closeInlineTextEditor();
      thumbTimers.forEach((t) => clearTimeout(t));
      thumbTimers.clear();
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('keyup', onKeyUp, true);
      if (ro) ro.disconnect();
      clearTimeout(toastT);
      root.classList.remove('open'); root.classList.add('closing');
      openCount = Math.max(0, openCount - 1); stack.splice(stack.indexOf(root), 1);
      if (!openCount) document.documentElement.classList.remove('le-open');
      setTimeout(() => { root.remove(); urls.forEach((u) => URL.revokeObjectURL(u)); }, 200);
      try { if (prevFocus && prevFocus.focus) prevFocus.focus({ preventScroll: true }); } catch (_) {}
      if (typeof opts.onClose === 'function') {
        try {
          const ed = ready && isEdited();
          const isUse = reason === 'use';
          const meta = {
            reason: reason || 'api',
            ready,
            edited: ed,
            svg: liveSvgMode ? (ed ? serializeCurrentSvg() : baseSvg) : null,
            svgState: (liveSvgMode && ed) ? getSvgState() : null,
            compositeDataURL: (!isUse && ready && ed && !liveSvgMode) ? compositeDataURL(false) : null,
            compositePromise: (!isUse && ready && ed && liveSvgMode) ? compositeDataURLAsync(false) : null,
          };
          opts.onClose(meta);
        } catch (e) { console.error(e); }
      }
    }

    // ---------------- boot ----------------
    layout();
    const readyP = prep().catch((err) => {
      if (closed) return;
      console.warn('[layers] prepare failed', err);
      $('.le-loading').classList.add('error');
      $('.le-loading-txt').innerHTML = '<span class="icon sm">broken_image</span>Couldn’t load these layers';
      $$('.le-foot [data-act], .le-tools button, .le-showall').forEach((b) => { b.disabled = true; });
      props.innerHTML = '<div class="le-empty">The layer images couldn’t be decoded. Close the editor and try splitting again.</div>';
      $('.le-div').hidden = true;
    });

    const handle = { close: () => close('api') };
    // Test hooks (used by dev/layers.html). Not part of the public contract.
    Object.defineProperty(handle, '_debug', {
      enumerable: false,
      value: {
        ready: readyP, root,
        liveSvgMode: () => liveSvgMode,
        state: () => ({ W, H, scale, selected, layers: layers.map((l) => ({ id: l.id, name: l.name, kind: l.kind, x: Math.round(l.x), y: Math.round(l.y), w: Math.round(l.w), h: Math.round(l.h), tx: l.tx, ty: l.ty, sx: l.sx, visible: l.visible, opacity: l.opacity, opaque: l.opaque, locked: l.locked, textCount: l.textTargets ? l.textTargets.length : 0 })), undo: undoStack.length, redo: redoStack.length, edited: isEdited() }),
        idOf: (name) => (layers.find((l) => l.name === name) || {}).id,
        select: (id) => { selected = id; paint(); },
        /** Client point inside the opaque pixels of a layer (for synthetic pointer tests). */
        pointIn: (id) => {
          const l = byId(id); if (!l) return null; const m = l.bmp.mask; const r = wrap.getBoundingClientRect();
          let best = null, bd = Infinity;
          for (let yy = 0; yy < m.r; yy++) for (let xx = 0; xx < m.c; xx++) if (m.d[yy * m.c + xx]) {
            const dd = (xx / m.c - 0.5) ** 2 + (yy / m.r - 0.45) ** 2; if (dd < bd) { bd = dd; best = [xx + 0.5, yy + 0.5]; }
          }
          if (!best) return null;
          return { x: r.left + (l.x + best[0] / m.c * l.w) * scale, y: r.top + (l.y + best[1] / m.r * l.h) * scale };
        },
        toClient: (cx, cy) => { const r = wrap.getBoundingClientRect(); return { x: r.left + cx * scale, y: r.top + cy * scale }; },
        compositeDataURL, compositeDataURLAsync, serializeCurrentSvg, getSvgState, zipBlob, removeBg, undo, redo, resetAll, zoomBy, startRename, finishRename,
      },
    });
    return handle;
  }

  GP3.layers = { buildPrompt, parse, open, buildSvgPrompt, parseSvg, findSvgLayerGroups, svgFromParts, sanitizeSvgMarkup, sanitizeSvgTree, encodeB64Text, inlineFonts, inlineFontsForRaster, zipEditedSvg, CURATED_FONTS, _extractNames: extractNames, _knockout: knockout };
})();
