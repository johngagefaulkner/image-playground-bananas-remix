/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/

/* Nano Banana 3 Playground — shared image utilities (owned by coordinator).
 * Classic script. Exposes window.GP3.img. No dependencies.
 */
(function () {
  const GP3 = (window.GP3 = window.GP3 || {});

  const ASPECTS = ['1:1', '1:4', '4:1', '1:8', '8:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];
  // Long-edge pixels per size tier (approx; this model family uses ~1024/2048/4096 bases).
  const SIZE_BASE = { '512': 512, '1K': 1024, '2K': 2048, '4K': 4096, '8K': 8192 };

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const im = new Image();
      im.decoding = 'async';
      im.onload = () => resolve(im);
      im.onerror = () => reject(new Error('Failed to load image'));
      im.src = src;
    });
  }

  function fileToDataURL(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsDataURL(file);
    });
  }

  /** 'data:image/png;base64,AAAA' -> {mimeType:'image/png', data:'AAAA'} */
  function splitDataURL(dataURL) {
    const m = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(dataURL || '');
    if (!m) throw new Error('Not a data URL');
    return { mimeType: m[1], data: m[3] };
  }
  function b64ToDataURL(mimeType, data) { return `data:${mimeType};base64,${data}`; }

  function canvasOf(w, h) { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; }

  async function size(src) { const im = typeof src === 'string' ? await loadImage(src) : src; return { w: im.naturalWidth || im.width, h: im.naturalHeight || im.height }; }

  /** True if the image has meaningful transparency. */
  async function hasAlpha(src) {
    const im = typeof src === 'string' ? await loadImage(src) : src;
    const W = im.naturalWidth || im.width, H = im.naturalHeight || im.height;
    const s = Math.min(1, 128 / Math.max(W, H));
    const w = Math.max(1, Math.round(W * s)), h = Math.max(1, Math.round(H * s));
    const c = canvasOf(w, h), x = c.getContext('2d', { willReadFrequently: true });
    x.drawImage(im, 0, 0, w, h);
    const d = x.getImageData(0, 0, w, h).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i] < 250) n++;
    return n / (w * h) > 0.02;
  }

  function closestAspectRatio(w, h) {
    const r = w / h; let best = '1:1', bd = Infinity;
    for (const a of ASPECTS) { const [x, y] = a.split(':').map(Number); const d = Math.abs(Math.log(r / (x / y))); if (d < bd) { bd = d; best = a; } }
    return best;
  }

  /** Approximate output pixel dims for an aspect ratio + size tier. */
  function outputDims(aspect, tier) {
    const base = SIZE_BASE[tier] || 1024; const [x, y] = (aspect || '1:1').split(':').map(Number);
    // Keep pixel area ≈ base², rounded to multiples of 16 (matches this model family's outputs closely).
    const area = base * base, r = x / y;
    let w = Math.sqrt(area * r), h = w / r;
    const round = v => Math.max(16, Math.round(v / 16) * 16);
    return { w: round(w), h: round(h) };
  }

  async function resizeTo(src, w, h, mime = 'image/png', quality = 0.92) {
    const im = await loadImage(src); const c = canvasOf(w, h); const x = c.getContext('2d');
    x.imageSmoothingQuality = 'high'; x.drawImage(im, 0, 0, w, h); return c.toDataURL(mime, quality);
  }

  /** Downscale (never upscale) so the long edge <= maxEdge. Returns dataURL (keeps PNG if alpha). */
  async function limitEdge(src, maxEdge = 3072) {
    const im = await loadImage(src); const W = im.naturalWidth, H = im.naturalHeight;
    const s = Math.min(1, maxEdge / Math.max(W, H)); if (s === 1) return src;
    const alpha = await hasAlpha(im);
    return resizeTo(src, Math.round(W * s), Math.round(H * s), alpha ? 'image/png' : 'image/jpeg', 0.92);
  }

  const MASK_MIN_EDGE = 512;
  const MASK_MAX_PIXELS = 2048 * 2048;
  const MASK_PATCH_PX = 32;
  const MASK_MAX_PATCHES = 4096; // 2K patch budget (64 x 64 patches of 32px)
  const MASK_MAX_ASPECT = 8;

  function patchCount(w, h) {
    return Math.ceil(w / MASK_PATCH_PX) * Math.ceil(h / MASK_PATCH_PX);
  }

  /**
   * Compute target mask-mode dimensions matching base & mask:
   * - aspect ratio <= 8:1 (throws otherwise)
   * - both sides >= 512px
   * - pixel area <= 2048*2048 and 32px-patch count <= 4096 (2K patch budget)
   */
  function fitMaskDims(w, h) {
    const origW = Math.round(Number(w) || 0);
    const origH = Math.round(Number(h) || 0);
    if (origW < 1 || origH < 1) throw new Error('Invalid image dimensions for mask mode.');
    const aspect = Math.max(origW / origH, origH / origW);
    if (aspect > MASK_MAX_ASPECT + 1e-6) {
      throw new Error(`Strict Mask mode supports aspect ratios up to 8:1 (this image is ${aspect.toFixed(1)}:1).`);
    }
    let tw = origW, th = origH;
    const minSide = Math.min(tw, th);
    if (minSide < MASK_MIN_EDGE) {
      const up = MASK_MIN_EDGE / minSide;
      tw = Math.max(MASK_MIN_EDGE, Math.ceil(tw * up));
      th = Math.max(MASK_MIN_EDGE, Math.ceil(th * up));
    }
    // Enforce 2K patch budget & pixel area cap while preserving aspect ratio and >= 512 edge floor.
    let guard = 0;
    while ((tw * th > MASK_MAX_PIXELS || patchCount(tw, th) > MASK_MAX_PATCHES) && guard++ < 64) {
      const sArea = Math.sqrt(MASK_MAX_PIXELS / (tw * th));
      const sPatch = Math.sqrt(MASK_MAX_PATCHES / patchCount(tw, th));
      const scale = Math.min(sArea, sPatch, 0.995);
      let nw = Math.max(MASK_MIN_EDGE, Math.floor(tw * scale));
      let nh = Math.max(MASK_MIN_EDGE, Math.floor(th * scale));
      if (nw === tw && nh === th) {
        if (tw >= th && tw > MASK_MIN_EDGE) nw = tw - 1;
        else if (th > MASK_MIN_EDGE) nh = th - 1;
        else break;
      }
      tw = nw; th = nh;
    }
    // Guard against rounding nudging aspect ratio slightly above 8:1.
    if (tw / th > MASK_MAX_ASPECT) tw = Math.floor(th * MASK_MAX_ASPECT);
    else if (th / tw > MASK_MAX_ASPECT) th = Math.floor(tw * MASK_MAX_ASPECT);
    return { w: tw, h: th, origW, origH, resized: tw !== origW || th !== origH, patches: patchCount(tw, th) };
  }

  /**
   * Decode an image with EXIF orientation baked into its pixel grid.
   * Returns { source, w, h, close } — always call close() after drawing.
   */
  async function decodeExifBaked(src) {
    if (typeof createImageBitmap === 'function') {
      try {
        const blob = src instanceof Blob ? src : await toBlob(src);
        const bmp = await createImageBitmap(blob, { imageOrientation: 'from-image' });
        return { source: bmp, w: bmp.width, h: bmp.height, close: () => { try { bmp.close(); } catch (e) { /* ignore */ } } };
      } catch (e) { /* fall back to HTMLImageElement */ }
    }
    const im = typeof src === 'string' ? await loadImage(src) : src;
    return { source: im, w: im.naturalWidth || im.width, h: im.naturalHeight || im.height, close: () => {} };
  }

  // Keep strict-mask base_image encoding lossless (PNG) so multi-round masked edits avoid
  // cumulative JPEG artifacts, while staying safely under server.ts's 10 MB request cap.
  const MAX_MASK_PAYLOAD_CHARS = 8_500_000;

  function encodeCanvasPreferred(canvas, alpha, { mime, quality = 0.94, maxPngChars = MAX_MASK_PAYLOAD_CHARS } = {}) {
    if (mime) return canvas.toDataURL(mime, quality);
    const pngUrl = canvas.toDataURL('image/png');
    if (pngUrl.length <= maxPngChars) return pngUrl;
    let best = pngUrl;
    const qualities = Array.from(new Set([quality, 0.85, 0.72, 0.55, 0.4, 0.25])).sort((a, b) => b - a);
    if (alpha) {
      for (const q of qualities) {
        try {
          const webpUrl = canvas.toDataURL('image/webp', q);
          if (!webpUrl.startsWith('data:image/webp')) break;
          if (webpUrl.length < best.length) best = webpUrl;
          if (webpUrl.length <= maxPngChars) return webpUrl;
        } catch (e) { break; }
      }
      // WebP unsupported (e.g. WebKit/Safari) or still over budget: flatten onto white and encode as JPEG.
      const flat = canvasOf(canvas.width, canvas.height);
      const fx = flat.getContext('2d');
      fx.fillStyle = '#ffffff';
      fx.fillRect(0, 0, flat.width, flat.height);
      fx.drawImage(canvas, 0, 0);
      for (const q of qualities) {
        const jpgUrl = flat.toDataURL('image/jpeg', q);
        if (jpgUrl.length < best.length) best = jpgUrl;
        if (jpgUrl.length <= maxPngChars) return jpgUrl;
      }
      return best;
    }
    for (const q of qualities) {
      const jpgUrl = canvas.toDataURL('image/jpeg', q);
      if (jpgUrl.length < best.length) best = jpgUrl;
      if (jpgUrl.length <= maxPngChars) return jpgUrl;
    }
    return best;
  }

  /** Bake EXIF orientation into a clean upright data URL so pixel coordinates match visual display. */
  async function bakeExifOrientation(src, { mime, quality = 0.94 } = {}) {
    const dec = await decodeExifBaked(src);
    try {
      const c = canvasOf(dec.w, dec.h), x = c.getContext('2d');
      x.imageSmoothingQuality = 'high';
      x.drawImage(dec.source, 0, 0, dec.w, dec.h);
      const srcHint = typeof src === 'string' ? src : (src && src.type ? 'data:' + src.type : '');
      const mayHaveAlpha = /^data:image\/(?:png|webp)/i.test(srcHint);
      const alpha = mayHaveAlpha ? await hasAlpha(c) : false;
      const outMime = mime || (alpha ? 'image/png' : 'image/jpeg');
      return { dataURL: c.toDataURL(outMime, quality), w: dec.w, h: dec.h, alpha };
    } finally {
      dec.close();
    }
  }

  /**
   * Prepare matched base image + lossless RGB white-on-black PNG mask for native Interactions API hard-masking:
   * - Bakes EXIF orientation into base image pixels.
   * - Matches base and mask to identical dimensions between 512x512 and the 2K patch budget (max 8:1 aspect ratio).
   * - Binarizes mask to opaque RGB white-on-black (R=G=B=255, A=255 editable; R=G=B=0, A=255 locked) and verifies >= 1 editable pixel.
   */
  async function prepareMaskInputs(baseSrc, maskSrcOrCanvas, { quality = 0.94, maxBaseChars } = {}) {
    const baseDec = await decodeExifBaked(baseSrc);
    let maskDec = null;
    try {
      const dims = fitMaskDims(baseDec.w, baseDec.h);
      const { w, h, origW, origH, resized, patches } = dims;

      const mc = canvasOf(w, h), mx = mc.getContext('2d', { willReadFrequently: true });
      mx.fillStyle = '#000000';
      mx.fillRect(0, 0, w, h);
      mx.imageSmoothingEnabled = true;
      mx.imageSmoothingQuality = 'high';
      if (typeof maskSrcOrCanvas === 'string' || maskSrcOrCanvas instanceof Blob) {
        maskDec = await decodeExifBaked(maskSrcOrCanvas);
        mx.drawImage(maskDec.source, 0, 0, w, h);
      } else if (maskSrcOrCanvas) {
        mx.drawImage(maskSrcOrCanvas, 0, 0, w, h);
      } else {
        throw new Error('A binary mask image is required for Strict Mask mode.');
      }

      const md = mx.getImageData(0, 0, w, h);
      const p = md.data;
      let editablePixels = 0;
      for (let i = 0; i < p.length; i += 4) {
        // Opaque RGB white-on-black mask: editable where red channel > 127 (and pixel is opaque).
        const editable = p[i] > 127 && p[i + 3] > 127;
        const v = editable ? 255 : 0;
        p[i] = v; p[i + 1] = v; p[i + 2] = v; p[i + 3] = 255;
        if (editable) editablePixels++;
      }
      if (editablePixels < 1) {
        throw new Error('Mask must have at least one editable white pixel before generating.');
      }
      mx.putImageData(md, 0, 0);
      const maskDataURL = mc.toDataURL('image/png');

      const bc = canvasOf(w, h), bx = bc.getContext('2d');
      bx.imageSmoothingQuality = 'high';
      bx.drawImage(baseDec.source, 0, 0, w, h);
      const baseHint = typeof baseSrc === 'string' ? baseSrc : (baseSrc && baseSrc.type ? 'data:' + baseSrc.type : '');
      const mayHaveAlpha = /^data:image\/(?:png|webp)/i.test(baseHint);
      const alpha = mayHaveAlpha ? await hasAlpha(bc) : false;
      const baseBudget = isFinite(maxBaseChars) && maxBaseChars > 0
        ? maxBaseChars
        : Math.max(512 * 1024, MAX_MASK_PAYLOAD_CHARS - maskDataURL.length);
      const baseDataURL = encodeCanvasPreferred(bc, alpha, { quality, maxPngChars: baseBudget });

      return {
        baseDataURL,
        maskDataURL,
        base: splitDataURL(baseDataURL),
        mask: splitDataURL(maskDataURL),
        w, h, origW, origH, resized, patches,
        editablePixels,
        coveragePct: Math.round((editablePixels / (w * h)) * 1000) / 10,
      };
    } finally {
      baseDec.close();
      if (maskDec) maskDec.close();
    }
  }

  /** Visualize changed pixels: original dimmed, changed regions bright with accent edge. */
  async function diffMap(aSrc, bSrc, { threshold = 28 } = {}) {
    const [a, b] = await Promise.all([loadImage(aSrc), loadImage(bSrc)]);
    const W = a.naturalWidth, H = a.naturalHeight;
    const s = Math.min(1, 1600 / Math.max(W, H)); const w = Math.round(W * s), h = Math.round(H * s);
    const ca = canvasOf(w, h), xa = ca.getContext('2d', { willReadFrequently: true }); xa.drawImage(a, 0, 0, w, h);
    const cb = canvasOf(w, h), xb = cb.getContext('2d', { willReadFrequently: true }); xb.drawImage(b, 0, 0, w, h);
    const da = xa.getImageData(0, 0, w, h), db = xb.getImageData(0, 0, w, h); const out = xa.createImageData(w, h);
    for (let i = 0; i < da.data.length; i += 4) {
      const d = Math.abs(da.data[i] - db.data[i]) + Math.abs(da.data[i + 1] - db.data[i + 1]) + Math.abs(da.data[i + 2] - db.data[i + 2]);
      if (d > threshold) { out.data[i] = db.data[i]; out.data[i + 1] = db.data[i + 1]; out.data[i + 2] = db.data[i + 2]; out.data[i + 3] = 255; }
      else { const g = (da.data[i] + da.data[i + 1] + da.data[i + 2]) / 3 * 0.28; out.data[i] = out.data[i + 1] = out.data[i + 2] = g; out.data[i + 3] = 255; }
    }
    const c = canvasOf(w, h); c.getContext('2d').putImageData(out, 0, 0); return c.toDataURL('image/jpeg', 0.9);
  }

  /** Flatten a transparent image onto a solid color. */
  async function flatten(src, color = '#ffffff', mime = 'image/jpeg') {
    const im = await loadImage(src); const c = canvasOf(im.naturalWidth, im.naturalHeight); const x = c.getContext('2d');
    x.fillStyle = color; x.fillRect(0, 0, c.width, c.height); x.drawImage(im, 0, 0); return c.toDataURL(mime, 0.92);
  }

  async function toBlob(src) { const r = await fetch(src); return r.blob(); }

  async function download(src, filename) {
    const blob = src instanceof Blob ? src : await toBlob(src);
    const url = URL.createObjectURL(blob); const a = document.createElement('a');
    a.href = url; a.download = filename; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  function extFor(mime) { return ({ 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/svg+xml': 'svg' })[mime] || 'png'; }

  // ---- Minimal ZIP writer (STORE, no compression) ----
  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  function crc32(u8) { let c = 0xffffffff; for (let i = 0; i < u8.length; i++) c = CRC[(c ^ u8[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
  async function toBytes(x) { if (x instanceof Uint8Array) return x; const b = x instanceof Blob ? x : await toBlob(x); return new Uint8Array(await b.arrayBuffer()); }
  /** files: [{name, data: dataURL|Blob|Uint8Array}] -> Blob(application/zip) */
  async function makeZip(files) {
    const enc = new TextEncoder(); const chunks = []; const central = []; let offset = 0;
    for (const f of files) {
      const data = await toBytes(f.data); const name = enc.encode(f.name); const crc = crc32(data);
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0, true); lh.setUint16(8, 0, true);
      lh.setUint16(10, 0, true); lh.setUint16(12, 0x21, true); lh.setUint32(14, crc, true); lh.setUint32(18, data.length, true);
      lh.setUint32(22, data.length, true); lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
      chunks.push(new Uint8Array(lh.buffer), name, data);
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0, true); ch.setUint16(10, 0, true);
      ch.setUint16(12, 0, true); ch.setUint16(14, 0x21, true); ch.setUint32(16, crc, true); ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true);
      ch.setUint16(28, name.length, true); ch.setUint16(30, 0, true); ch.setUint16(32, 0, true); ch.setUint16(34, 0, true); ch.setUint16(36, 0, true);
      ch.setUint32(38, 0, true); ch.setUint32(42, offset, true);
      central.push(new Uint8Array(ch.buffer), name);
      offset += 30 + name.length + data.length;
    }
    const cdSize = central.reduce((s, c) => s + c.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
    end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
    return new Blob([...chunks, ...central, new Uint8Array(end.buffer)], { type: 'application/zip' });
  }

  GP3.img = {
    ASPECTS, SIZE_BASE, MASK_MIN_EDGE, MASK_MAX_PIXELS, MASK_PATCH_PX, MASK_MAX_PATCHES, MASK_MAX_ASPECT,
    loadImage, fileToDataURL, splitDataURL, b64ToDataURL, size, hasAlpha, closestAspectRatio, outputDims,
    resizeTo, limitEdge, fitMaskDims, decodeExifBaked, bakeExifOrientation, prepareMaskInputs,
    diffMap, flatten, toBlob, download, extFor, makeZip, canvasOf,
  };
})();
