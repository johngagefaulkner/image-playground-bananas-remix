/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/

/* Nano Banana 3 Playground — "Get code" (owned by core).
 * Classic script. Exposes window.GP3.code.
 *   GP3.code.generate(req) -> { curl, python, js, json }   req = { body, model, baseUrl, stream }
 *   GP3.code.open(req, { label })                            opens the dialog (tabs + copy + request inspector)
 * The API key is always shown as $GEMINI_API_KEY; images become file placeholders.
 */
(function () {
  const GP3 = (window.GP3 = window.GP3 || {});
  const PUBLIC_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
  const RAW = Symbol('raw');

  function randomToken(prefix) {
    let hex = '';
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const buf = new Uint8Array(8);
      crypto.getRandomValues(buf);
      hex = Array.from(buf, (b) => b.toString(16).padStart(2, '0')).join('');
    } else {
      hex = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    }
    return `__${prefix}_${hex}__`;
  }

  // ---------------------------------------------------------------- analysis
  /** Walk the body and give every inlineData part a file name (prefers the preceding "Image n: name" label). */
  function nameImages(body) {
    const names = new Map(); let u = 0, m = 0; const used = new Set();
    (body.contents || []).forEach((c) => {
      let label = null;
      (c.parts || []).forEach((p) => {
        if (typeof p.text === 'string') { const mm = /^Image \d+:\s*(.+)$/.exec(p.text.trim()); label = mm ? mm[1].trim() : null; return; }
        if (p.inlineData) {
          const ext = GP3.img ? GP3.img.extFor(p.inlineData.mimeType) : 'png';
          let n = c.role === 'model' ? `previous_output_${++m}.${ext}` : (label && /\.[a-z0-9]{2,4}$/i.test(label) ? label : `image_${++u}.${ext}`);
          n = n.replace(/[^\w.\-]+/g, '_');
          while (used.has(n)) n = n.replace(/(\.[^.]+)?$/, '_2$1');
          used.add(n); names.set(p, n); label = null;
        }
      });
    });
    return names;
  }

  /** Name image items in an Interactions API request body (base_image, mask.png, etc.). */
  function nameInteractionImages(body) {
    const names = new Map(); let n = 0; const used = new Set();
    const items = Array.isArray(body && body.input) ? body.input : [];
    items.forEach((it) => {
      if (!it || it.type !== 'image') return;
      const ref = Array.isArray(it.annotations)
        ? (it.annotations.find(a => a && a.type === 'image_metadata') || {}).reference_type
        : '';
      const ext = GP3.img ? GP3.img.extFor(it.mime_type) : 'png';
      let name = ref === 'mask' ? 'mask.png' : ref === 'base_image' ? `base_image.${ext}` : `image_${++n}.${ext}`;
      while (used.has(name)) name = name.replace(/(\.[^.]+)?$/, '_2$1');
      used.add(name);
      names.set(it, name);
    });
    return names;
  }

  function fmtBytes(n) { return n > 1e6 ? (n / 1e6).toFixed(1) + ' MB' : n > 1e3 ? Math.round(n / 1e3) + ' KB' : n + ' B'; }

  /** Pretty JSON with base64 and signatures elided (request inspector). */
  function inspectorJSON(body) {
    return JSON.stringify(body, (k, v) => {
      if (k === 'data' && typeof v === 'string' && v.length > 64) return `<base64 · ${fmtBytes(Math.round(v.length * 0.75))}>`;
      if (k === 'thoughtSignature' && typeof v === 'string') return `<thoughtSignature · ${v.length} chars>`;
      return v;
    }, 2);
  }

  // ---------------------------------------------------------------- curl
  function curlInteraction(req) {
    const { body } = req; const names = nameInteractionImages(body);
    const MARK = randomToken('IMG');
    const json = JSON.stringify(body, function (k, v) {
      if (v && typeof v === 'object' && v.type === 'image' && names.has(v)) {
        return Object.assign({}, v, { data: MARK + names.get(v) });
      }
      return v;
    }, 2);
    const escStr = json.replace(/\\/g, '\\\\').replace(/\$/g, '\\$').replace(/`/g, '\\`');
    const imgRe = new RegExp('"' + MARK + '([^"]+)"', 'g');
    const filled = escStr.replace(imgRe, (_, f) => `"$(base64 -w0 ${f})"`);
    const url = `${PUBLIC_BASE_URL}/interactions`;
    const files = [...new Set(names.values())];
    const lines = [
      '# export GEMINI_API_KEY=...   (get one at https://aistudio.google.com/apikey)',
      '# Native Interactions API hard-masking: mask.png must be a lossless RGB white-on-black PNG',
      '# matching base_image dimensions (512px to 2K patch budget, max 8:1 aspect ratio; white R > 127 = editable).',
    ];
    if (files.length) lines.push(`# Needs these files next to the script: ${files.join(', ')}`, '# macOS: replace `base64 -w0 FILE` with `base64 -i FILE`');
    lines.push('', 'cat > request.json <<EOF', filled, 'EOF', '');
    lines.push(
      'curl -s --max-time 300 -X POST \\',
      `  "${url}" \\`,
      '  -H "x-goog-api-key: $GEMINI_API_KEY" \\',
      '  -H "Api-Revision: 2026-05-20" \\',
      '  -H "Content-Type: application/json" \\',
      '  -d @request.json > response.json'
    );
    lines.push('', '# Save the edited image from interaction.steps[].content[]',
      'jq -r \'.steps[] | select(.type=="model_output") | .content[] | select(.type=="image") | .data\' response.json | head -1 | base64 --decode > output.png');
    return lines.join('\n');
  }
  function curl(req) {
    if (req && req.api === 'interactions') return curlInteraction(req);
    const { body, model, stream } = req; const names = nameImages(body);
    const MARK = randomToken('IMG'); const SIG = randomToken('SIG');
    const json = JSON.stringify(body, function (k, v) {
      if (v && typeof v === 'object' && v.inlineData && names.has(v)) return Object.assign({}, v, { inlineData: { mimeType: v.inlineData.mimeType, data: MARK + names.get(v) } });
      if (k === 'thoughtSignature') return SIG;
      return v;
    }, 2);
    const escStr = json.replace(/\\/g, '\\\\').replace(/\$/g, '\\$').replace(/`/g, '\\`');
    const imgRe = new RegExp('"' + MARK + '([^"]+)"', 'g');
    const sigRe = new RegExp('"' + SIG + '"', 'g');
    const filled = escStr.replace(imgRe, (_, f) => `"$(base64 -w0 ${f})"`)
      .replace(sigRe, '"<THOUGHT_SIGNATURE_FROM_PREVIOUS_RESPONSE>"');
    const url = `${PUBLIC_BASE_URL}/models/${model}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;
    const files = [...new Set(names.values())];
    const lines = [];
    lines.push('# export GEMINI_API_KEY=...   (get one at https://aistudio.google.com/apikey)');
    if (files.length) lines.push(`# Needs these files next to the script: ${files.join(', ')}`, '# macOS: replace `base64 -w0 FILE` with `base64 -i FILE`');
    if (files.length) lines.push('', '# Unquoted heredoc on purpose: it inlines the images with $(base64 ...). $ and backticks in your prompt are escaped.', 'cat > request.json <<EOF', filled, 'EOF', '');
    else lines.push('', "cat > request.json <<'EOF'", json.replace(sigRe, '"<THOUGHT_SIGNATURE_FROM_PREVIOUS_RESPONSE>"'), 'EOF', '');
    lines.push(`curl -s -X POST \\`, `  "${url}" \\`, '  -H "x-goog-api-key: $GEMINI_API_KEY" \\', '  -H "Content-Type: application/json" \\', '  -d @request.json' + (stream ? '' : ' > response.json'));
    if (!stream) {
      lines.push('', '# Save the first image from the response', 'jq -r \'.candidates[0].content.parts[] | select(.inlineData) | .inlineData.data\' response.json | head -1 | base64 --decode > output.png');
    }
    return lines.join('\n');
  }

  // ---------------------------------------------------------------- python
  function pyStr(s) { return JSON.stringify(s); }
  function pyLit(v) { // JSON value -> python literal (snake_case keys)
    if (v === null) return 'None'; if (v === true) return 'True'; if (v === false) return 'False';
    if (typeof v === 'string') return pyStr(v); if (typeof v === 'number') return String(v);
    if (Array.isArray(v)) return v.length ? '[' + v.map(x => pyLit(x)).join(', ') + ']' : '[]';
    const ks = Object.keys(v); if (!ks.length) return '{}';
    return '{' + ks.map(k => `${pyStr(snake(k))}: ${pyLit(v[k])}`).join(', ') + '}';
  }
  function snake(k) { return k.replace(/[A-Z]/g, c => '_' + c.toLowerCase()); }

  function pythonInteraction(req) {
    const { body, model } = req; const names = nameInteractionImages(body);
    const L = [
      '# pip install -U google-genai',
      '# Native Interactions API hard-masking: mask.png must be an opaque lossless RGB white-on-black PNG',
      '# matching base_image dimensions (512px to 2K patch budget, max 8:1 aspect ratio; white R > 127 = editable).',
      'import base64',
      'import os',
      'from google import genai',
      '',
      'client = genai.Client(',
      '    api_key=os.environ["GEMINI_API_KEY"],',
      '    http_options={"api_version": "v1beta", "timeout": 300_000},',
      ')',
      '',
      'def mask_image_input(path, mime_type, reference_type):',
      '    with open(path, "rb") as f:',
      '        data = base64.b64encode(f.read()).decode("ascii")',
      '    return {',
      '        "type": "image",',
      '        "mime_type": mime_type,',
      '        "data": data,',
      '        "annotations": [{"type": "image_metadata", "reference_type": reference_type}],',
      '    }',
      '',
      'inputs = [',
    ];
    (Array.isArray(body.input) ? body.input : []).forEach((it) => {
      if (it.type === 'image' && names.has(it)) {
        const ref = (Array.isArray(it.annotations) && (it.annotations.find(a => a && a.type === 'image_metadata') || {}).reference_type) || 'base_image';
        L.push(`    mask_image_input(${pyStr(names.get(it))}, ${pyStr(it.mime_type || 'image/png')}, ${pyStr(ref)}),`);
      } else if (it.type === 'text') {
        L.push(`    {"type": "text", "text": ${pyStr(it.text || '')}},`);
      } else {
        L.push(`    ${pyLit(it)},`);
      }
    });
    L.push(']', '');
    const args = [
      `    model=${pyStr(body.model || model)},`,
      '    input=inputs,',
    ];
    if (body.response_modalities) args.push(`    response_modalities=${pyLit(body.response_modalities)},`);
    if (body.system_instruction) args.push(`    system_instruction=${pyStr(body.system_instruction)},`);
    if (body.generation_config) args.push(`    generation_config=${pyLit(body.generation_config)},`);
    L.push('interaction = client.interactions.create(', ...args, ')', '');
    L.push(
      'n = 0',
      'for step in getattr(interaction, "steps", None) or []:',
      '    if step.type == "thought":',
      '        for item in step.summary or []:',
      '            if item.type == "text" and item.text:',
      '                print("Thought:", item.text)',
      '    elif step.type == "model_output":',
      '        for item in step.content or []:',
      '            if item.type == "text" and item.text:',
      '                print(item.text)',
      '            elif item.type == "image" and item.data:',
      '                ext = {"image/jpeg": "jpg", "image/webp": "webp"}.get(item.mime_type, "png")',
      '                out = f"output_{n}.{ext}"',
      '                raw = base64.b64decode(item.data) if isinstance(item.data, str) else item.data',
      '                with open(out, "wb") as f:',
      '                    f.write(raw)',
      '                print(f"Saved {out}")',
      '                n += 1',
    );
    return L.join('\n');
  }
  function python(req) {
    if (req && req.api === 'interactions') return pythonInteraction(req);
    const { body, model, stream } = req; const names = nameImages(body); const gc = body.generationConfig || {};
    const L = [];
    L.push('# pip install -U google-genai', 'import os', 'from google import genai', 'from google.genai import types', '');
    L.push('client = genai.Client(api_key=os.environ["GEMINI_API_KEY"])', '');
    if (names.size) {
      L.push('def image_part(path, mime_type):', '    with open(path, "rb") as f:', '        return types.Part.from_bytes(data=f.read(), mime_type=mime_type)', '');
    }
    const multi = (body.contents || []).length > 1;
    if (multi) L.push('# Earlier model turns: pass `response.candidates[0].content` back unchanged so thought signatures are kept.');
    L.push('contents = [');
    (body.contents || []).forEach((c) => {
      L.push(`    types.Content(role=${pyStr(c.role || 'user')}, parts=[`);
      (c.parts || []).forEach((p) => {
        if (p.thought) return;
        let s;
        if (p.inlineData) s = `image_part(${pyStr(names.get(p))}, ${pyStr(p.inlineData.mimeType)})`;
        else if (typeof p.text === 'string') s = `types.Part.from_text(text=${pyStr(p.text)})`;
        else s = `types.Part(**${pyLit(stripSig(p))})`;
        if (p.thoughtSignature) s += '  # + thought_signature from the previous response';
        L.push(`        ${s},`);
      });
      L.push('    ]),');
    });
    L.push(']', '');
    const cfg = [];
    cfg.push(`    response_modalities=${pyLit(gc.responseModalities || ['TEXT', 'IMAGE'])},`);
    if (body.systemInstruction) cfg.push(`    system_instruction=${pyStr(body.systemInstruction.parts.map(p => p.text).join('\n'))},`);
    if (gc.imageConfig) {
      const ic = gc.imageConfig; const known = ['aspectRatio', 'imageSize'];
      const args = known.filter(k => ic[k]).map(k => `${snake(k)}=${pyStr(ic[k])}`);
      const extra = Object.keys(ic).filter(k => !known.includes(k));
      if (extra.length) cfg.push(`    image_config=${pyLit(ic)},  # preview fields`);
      else cfg.push(`    image_config=types.ImageConfig(${args.join(', ')}),`);
    }
    if (gc.thinkingConfig) {
      const tc = gc.thinkingConfig; const a = [];
      if (tc.thinkingLevel) a.push(`thinking_level=${pyStr(tc.thinkingLevel)}`);
      if ('includeThoughts' in tc) a.push(`include_thoughts=${tc.includeThoughts ? 'True' : 'False'}`);
      cfg.push(`    thinking_config=types.ThinkingConfig(${a.join(', ')}),`);
    }
    if (body.tools) cfg.push(`    tools=${pyLit(body.tools)},`);
    if (body.toolConfig) cfg.push(`    tool_config=${pyLit(body.toolConfig)},`);
    L.push('config = types.GenerateContentConfig(', ...cfg, ')', '');
    const save = [
      'def handle(part, i):',
      '    if part.thought:',
      '        print("Thought:", part.text)',
      '    elif part.text:',
      '        print(part.text, end="")',
      '    elif part.executable_code:',
      '        print("\\n[code]\\n" + part.executable_code.code)',
      '    elif part.code_execution_result:',
      '        print("\\n[output]\\n" + (part.code_execution_result.output or ""))',
      '    elif part.inline_data:',
      '        ext = {"image/svg+xml": "svg", "image/jpeg": "jpg"}.get(part.inline_data.mime_type, part.inline_data.mime_type.split("/")[-1])',
      '        with open(f"output_{i}.{ext}", "wb") as f:',
      '            f.write(part.inline_data.data)',
      '        print(f"\\nSaved output_{i}.{ext}")',
      '',
    ];
    L.push(...save);
    if (stream) {
      L.push('i = 0', `for chunk in client.models.generate_content_stream(model=${pyStr(model)}, contents=contents, config=config):`,
        '    if not chunk.candidates or not chunk.candidates[0].content:', '        continue',
        '    for part in chunk.candidates[0].content.parts or []:', '        handle(part, i)', '        i += 1');
    } else {
      L.push(`response = client.models.generate_content(model=${pyStr(model)}, contents=contents, config=config)`,
        'for i, part in enumerate(response.candidates[0].content.parts):', '    handle(part, i)');
    }
    return L.join('\n');
  }
  function stripSig(p) { const o = Object.assign({}, p); delete o.thoughtSignature; return o; }

  // ---------------------------------------------------------------- javascript
  function jsLit(v, ind) {
    const pad = ' '.repeat(ind);
    if (v === null || typeof v !== 'object') return JSON.stringify(v);
    if (Array.isArray(v)) { if (!v.length) return '[]'; return '[\n' + v.map(x => pad + '  ' + jsLit(x, ind + 2)).join(',\n') + '\n' + pad + ']'; }
    if (Object.prototype.hasOwnProperty.call(v, RAW)) return v[RAW];
    const ks = Object.keys(v); if (!ks.length) return '{}';
    return '{\n' + ks.map(k => `${pad}  ${/^[a-zA-Z_$][\w$]*$/.test(k) ? k : JSON.stringify(k)}: ${jsLit(v[k], ind + 2)}`).join(',\n') + '\n' + pad + '}';
  }
  function jsInteraction(req) {
    const { body, model } = req; const names = nameInteractionImages(body);
    const input = (Array.isArray(body.input) ? body.input : []).map((it) => {
      if (it.type === 'image' && names.has(it)) {
        const ref = (Array.isArray(it.annotations) && (it.annotations.find(a => a && a.type === 'image_metadata') || {}).reference_type) || 'base_image';
        return { [RAW]: `imageInput(${JSON.stringify(names.get(it))}, ${JSON.stringify(it.mime_type || 'image/png')}, ${JSON.stringify(ref)})` };
      }
      return it;
    });
    const callObj = {
      model: body.model || model,
      input,
    };
    if (body.response_modalities) callObj.response_modalities = body.response_modalities;
    if (body.system_instruction) callObj.system_instruction = body.system_instruction;
    if (body.generation_config) callObj.generation_config = body.generation_config;
    const L = [
      '// Server-side Node.js · npm install @google/genai',
      '// Native Interactions API hard-masking: mask.png must be an opaque lossless RGB white-on-black PNG',
      '// matching base_image dimensions (512px to 2K patch budget, max 8:1 aspect ratio; white R > 127 = editable).',
      'import { GoogleGenAI } from "@google/genai";',
      'import * as fs from "node:fs";',
      '',
      'const ai = new GoogleGenAI({',
      '  apiKey: process.env.GEMINI_API_KEY,',
      '  apiVersion: "v1beta",',
      '  httpOptions: { timeout: 300_000 },',
      '});',
      'const imageInput = (path, mimeType, referenceType) => ({',
      '  type: "image",',
      '  mime_type: mimeType,',
      '  data: fs.readFileSync(path).toString("base64"),',
      '  annotations: [{ type: "image_metadata", reference_type: referenceType }],',
      '});',
      '',
      `const interaction = await ai.interactions.create(${jsLit(callObj, 0)});`,
      '',
      'let n = 0;',
      'for (const step of interaction.steps ?? []) {',
      '  if (step.type === "thought") {',
      '    for (const item of step.summary ?? []) {',
      '      if (item.type === "text" && item.text) console.log("Thought:", item.text);',
      '    }',
      '  } else if (step.type === "model_output") {',
      '    for (const item of step.content ?? []) {',
      '      if (item.type === "text" && item.text) console.log(item.text);',
      '      else if (item.type === "image" && item.data) {',
      '        const ext = { "image/jpeg": "jpg", "image/webp": "webp" }[item.mime_type] ?? "png";',
      '        const file = `output_${n++}.${ext}`;',
      '        fs.writeFileSync(file, Buffer.from(item.data, "base64"));',
      '        console.log(`Saved ${file}`);',
      '      }',
      '    }',
      '  }',
      '}',
    ];
    return L.join('\n');
  }
  function js(req) {
    if (req && req.api === 'interactions') return jsInteraction(req);
    const { body, model, stream } = req; const names = nameImages(body);
    const contents = (body.contents || []).map(c => ({ role: c.role || 'user', parts: (c.parts || []).filter(p => !p.thought).map((p) => {
      if (p.inlineData) return { [RAW]: `imagePart(${JSON.stringify(names.get(p))}, ${JSON.stringify(p.inlineData.mimeType)})` + (p.thoughtSignature ? ' /* + thoughtSignature from the previous response */' : '') };
      if (p.thoughtSignature) { const o = stripSig(p); o.thoughtSignature = '<THOUGHT_SIGNATURE_FROM_PREVIOUS_RESPONSE>'; return o; }
      return p;
    }) }));
    const config = Object.assign({}, body.generationConfig || {});
    if (body.systemInstruction) config.systemInstruction = body.systemInstruction.parts.map(p => p.text).join('\n');
    if (body.tools) config.tools = body.tools;
    if (body.toolConfig) config.toolConfig = body.toolConfig;
    const L = [];
    L.push('// npm install @google/genai', 'import { GoogleGenAI } from "@google/genai";', 'import * as fs from "node:fs";', '');
    L.push('const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });');
    if (names.size) L.push('const imagePart = (path, mimeType) => ({', '  inlineData: { mimeType, data: fs.readFileSync(path).toString("base64") },', '});');
    L.push('');
    const call = `{\n  model: ${JSON.stringify(model)},\n  contents: ${jsLit(contents, 2)},\n  config: ${jsLit(config, 2)},\n}`;
    const handle = [
      'let n = 0;',
      'function handle(part) {',
      '  if (part.thought) console.log("Thought:", part.text);',
      '  else if (part.text) process.stdout.write(part.text);',
      '  else if (part.executableCode) console.log("\\n[code]\\n" + part.executableCode.code);',
      '  else if (part.codeExecutionResult) console.log("\\n[output]\\n" + (part.codeExecutionResult.output ?? ""));',
      '  else if (part.inlineData) {',
      '    const ext = { "image/svg+xml": "svg", "image/jpeg": "jpg" }[part.inlineData.mimeType] ?? part.inlineData.mimeType.split("/")[1];',
      '    const file = `output_${n++}.${ext}`;',
      '    fs.writeFileSync(file, Buffer.from(part.inlineData.data, "base64"));',
      '    console.log(`\\nSaved ${file}`);',
      '  }',
      '}', '',
    ];
    L.push(...handle);
    if (stream) L.push(`const stream = await ai.models.generateContentStream(${call});`, 'for await (const chunk of stream) {', '  for (const part of chunk.candidates?.[0]?.content?.parts ?? []) handle(part);', '}');
    else L.push(`const response = await ai.models.generateContent(${call});`, 'for (const part of response.candidates[0].content.parts) handle(part);');
    return L.join('\n');
  }

  function generate(req) { return { curl: curl(req), python: python(req), js: js(req), json: inspectorJSON(req.body) }; }

  // ---------------------------------------------------------------- highlighting
  const KW = /\b(import|from|def|for|in|if|elif|else|with|as|await|const|let|return|async|new|of|function|true|false|True|False|None|print|open|curl|cat|EOF|jq)\b/;
  function esc(s) { return s.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]); }
  function highlight(src, lang) {
    const re = lang === 'json'
      ? /("(?:[^"\\\n]|\\.)*")(\s*:)?|\b(true|false|null)\b|(-?\b\d+(?:\.\d+)?\b)/g
      : /(#[^\n]*|\/\/[^\n]*)|("(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`)|\b(import|from|def|for|in|if|elif|else|with|as|await|const|let|return|async|new|of|function|True|False|None|true|false)\b/g;
    let out = ''; let i = 0; let m;
    while ((m = re.exec(src))) {
      out += esc(src.slice(i, m.index));
      if (lang === 'json') {
        if (m[1]) out += m[2] ? `<span class="tk-key">${esc(m[1])}</span>${esc(m[2])}` : `<span class="tk-str">${esc(m[1])}</span>`;
        else if (m[3]) out += `<span class="tk-kw">${m[3]}</span>`;
        else out += `<span class="tk-num">${m[4]}</span>`;
      } else if (m[1]) {
        // a '#' inside bash URLs/strings is handled by string-first matching; treat shebang-like '#' only at line start or after space
        const prev = src[m.index - 1];
        if (m[1][0] === '#' && prev && !/\s/.test(prev)) { out += esc(m[1][0]); re.lastIndex = m.index + 1; i = m.index + 1; continue; }
        out += `<span class="tk-com">${esc(m[1])}</span>`;
      } else if (m[2]) out += `<span class="tk-str">${esc(m[2])}</span>`;
      else out += `<span class="tk-kw">${m[3]}</span>`;
      i = re.lastIndex;
    }
    return out + esc(src.slice(i));
  }
  void KW;

  // ---------------------------------------------------------------- dialog
  let current = null;
  function open(req, { label = '' } = {}) {
    close();
    const code = generate(req);
    const tabs = [
      { id: 'python', name: 'Python', lang: 'py', file: 'generate.py' },
      { id: 'js', name: 'JavaScript', lang: 'js', file: 'generate.mjs' },
      { id: 'curl', name: 'cURL', lang: 'sh', file: 'request.sh' },
      { id: 'json', name: 'Request JSON', lang: 'json', file: 'request.json', dev: true },
    ];
    let tab = localStorage.getItem('gp3.codeTab') || 'python'; if (!tabs.some(t => t.id === tab)) tab = 'python';
    const scrim = document.createElement('div'); scrim.className = 'scrim gp-scrim code-scrim';
    const bytes = JSON.stringify(req.body).length;
    scrim.innerHTML = `
      <div class="dialog code-dialog" role="dialog" aria-modal="true" aria-label="Get code">
        <div class="dialog-header"><div class="row gap-8"><span class="icon">code</span>Get code</div>
          <button class="btn-icon" data-x aria-label="Close"><span class="icon">close</span></button></div>
        <div class="code-sub t-label t-var">${esc(label)}${label ? ' · ' : ''}<span class="t-code">${esc(req.model)}</span> · ${req.api === 'interactions' ? 'Interactions API' : req.stream ? 'streaming' : 'unary'} · body ${fmtBytes(bytes)} · key shown as <span class="t-code">$GEMINI_API_KEY</span></div>
        <div class="code-tabs" role="tablist">${tabs.map(t => `<button role="tab" data-tab="${t.id}" class="${t.id === tab ? 'on' : ''}">${t.name}${t.dev ? ' <span class="badge neutral">Inspector</span>' : ''}</button>`).join('')}</div>
        <div class="code-wrap"><pre class="code-pre"><code></code></pre></div>
        <div class="code-foot">
          <div class="t-label t-var code-note"></div>
          <div class="row gap-8"><button class="btn outline sm" data-dl><span class="icon">download</span><span data-dl-l>Download</span></button>
          <button class="btn primary sm" data-copy><span class="icon">content_copy</span><span data-copy-l>Copy</span></button></div>
        </div>
      </div>`;
    const codeEl = scrim.querySelector('code'); const note = scrim.querySelector('.code-note');
    function show() {
      const t = tabs.find(x => x.id === tab);
      codeEl.innerHTML = highlight(code[tab], t.lang === 'json' ? 'json' : 'code');
      codeEl.className = 'lang-' + t.lang;
      scrim.querySelectorAll('[data-tab]').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
      note.textContent = tab === 'json' ? 'Exact body sent to the API. Base64 image data and thought signatures are elided here; Download saves the full body.'
        : tab === 'curl' ? 'Images are read from local files with base64. Earlier thought signatures are placeholders.'
          : 'Images are loaded from local files. Set GEMINI_API_KEY in your environment.';
      scrim.querySelector('[data-dl-l]').textContent = 'Download ' + t.file;
      localStorage.setItem('gp3.codeTab', tab);
    }
    scrim.addEventListener('click', (e) => {
      if (e.target === scrim || e.target.closest('[data-x]')) return close();
      const tb = e.target.closest('[data-tab]'); if (tb) { tab = tb.dataset.tab; show(); return; }
      if (e.target.closest('[data-copy]')) {
        const txt = code[tab];
        (navigator.clipboard ? navigator.clipboard.writeText(txt) : Promise.reject()).catch(() => {
          const ta = document.createElement('textarea'); ta.value = txt; document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); } catch (e2) { /* ignore */ } ta.remove();
        }).finally(() => { const l = scrim.querySelector('[data-copy-l]'); l.textContent = 'Copied'; setTimeout(() => { l.textContent = 'Copy'; }, 1400); });
        return;
      }
      if (e.target.closest('[data-dl]')) {
        const t = tabs.find(x => x.id === tab);
        const txt = tab === 'json' ? JSON.stringify(req.body, null, 2) : code[tab];
        GP3.img.download(new Blob([txt], { type: 'text/plain' }), t.file);
      }
    });
    document.body.appendChild(scrim); show();
    requestAnimationFrame(() => scrim.classList.add('in'));
    current = scrim;
    return { close };
  }
  function close() { if (current) { current.remove(); current = null; } }
  function isOpen() { return !!current; }

  GP3.code = { generate, open, close, isOpen, inspectorJSON, highlight };
})();
