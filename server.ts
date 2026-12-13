/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
*/

import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createReadStream, existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI } from '@google/genai';

const rootDir = dirname(fileURLToPath(import.meta.url));
const distDirDefault = resolve(rootDir, 'dist');
const GEMINI_ORIGIN = 'https://generativelanguage.googleapis.com';
const DEFAULT_GEMINI_BASE = `${GEMINI_ORIGIN}/v1beta`;

const MAX_BODY_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_JSON_DEPTH = 32;
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_REQUESTS = 30;
const RATE_LIMIT_MAX_KEYS = 4096;
const MAX_CONCURRENT_PER_IP = 3;
const MAX_CONCURRENT_GLOBAL = 30;
const GENAI_TIMEOUT_MS = 240_000;

const MODEL_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const ALLOWED_PUBLIC_MODEL = 'gemini-nano-banana-3';
const RAW_TRAVERSAL_RE = /\.\.|%2e|%2f|%5c|\\/i;
const DISALLOWED_URI_KEY_RE = /(?:^|_)(?:uri|url)$|(?:Uri|Url)$/;
const DISALLOWED_URI_KEY_CI_RE = /(?:^|_)(?:uri|url)$/i;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const ALLOWED_IMAGE_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const ALLOWED_ASPECT_RATIOS = new Set([
  '1:1',
  '1:4',
  '4:1',
  '1:8',
  '8:1',
  '2:3',
  '3:2',
  '3:4',
  '4:3',
  '4:5',
  '5:4',
  '9:16',
  '16:9',
  '21:9',
]);
const ALLOWED_IMAGE_SIZES = new Set(['512', '1K', '2K', '4K', '8K']);
const ALLOWED_GEN_TASKS = new Set(['UPSCALE', 'SVG_LAYERING']);
const ALLOWED_THINKING_LEVELS_UPPER = new Set(['MINIMAL', 'MEDIUM', 'HIGH']);
const ALLOWED_GEN_MODALITIES = new Set(['TEXT', 'IMAGE']);
const ALLOWED_ROLES = new Set(['user', 'model']);

const VALID_MODALITIES = new Set(['image', 'text']);
const VALID_MASK_SIZES = new Set(['512', '1K', '2K']);
const VALID_THINKING_LEVELS = new Set(['minimal', 'medium', 'high']);

const STATIC_NO_FALLBACK_PREFIXES = ['assets', 'js', 'css'];

let runningInViteDev = false;
let activeGlobalRequests = 0;
const activeIpRequests = new Map<string, number>();

interface RateLimitEntry {
  count: number;
  resetAt: number;
}

const ipRateLimits = new Map<string, RateLimitEntry>();

class BodyTooLargeError extends Error {
  statusCode = 413;
  constructor() {
    super('Request body exceeds 10 MB limit.');
    this.name = 'BodyTooLargeError';
  }
}

class MaxDepthError extends Error {
  statusCode = 400;
  constructor() {
    super('Request payload exceeds maximum nesting depth.');
    this.name = 'MaxDepthError';
  }
}

function cleanKey(val?: string): string {
  const v = (val || '').trim().replace(/^['"]|['"]$/g, '');
  if (!v || v === 'PLACEHOLDER_API_KEY' || v === 'YOUR_API_KEY') return '';
  return v;
}

export function readServerApiKey(): string {
  const fromProc = cleanKey(process.env.API_KEY) || cleanKey(process.env.GEMINI_API_KEY);
  if (fromProc) return fromProc;
  for (const name of ['.env.local', '.env']) {
    const p = join(rootDir, name);
    if (!existsSync(p)) continue;
    try {
      const txt = readFileSync(p, 'utf-8');
      for (const line of txt.split(/\r?\n/)) {
        const m = /^\s*(?:GEMINI_API_KEY|API_KEY)\s*=\s*(.*)$/.exec(line);
        if (m) {
          const k = cleanKey(m[1]);
          if (k) return k;
        }
      }
    } catch {
      // ignore
    }
  }
  return '';
}

function isAllowedModel(model: string): boolean {
  return MODEL_ID_RE.test(model) && model === ALLOWED_PUBLIC_MODEL;
}

function getValidatedModelFallback(): string {
  const raw = String(process.env.GEMINI_MODEL_FALLBACK || '')
    .trim()
    .replace(/^models\//, '');
  if (!raw || raw === ALLOWED_PUBLIC_MODEL || !MODEL_ID_RE.test(raw)) {
    return '';
  }
  return raw;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function scrubFallbackModel(text: string, fallbackModel: string, apiKey = ''): string {
  if (!text) return text;
  let out = text;
  if (apiKey) {
    out = out.split(apiKey).join('[REDACTED]');
  }
  if (fallbackModel) {
    out = out.replace(new RegExp(escapeRegExp(fallbackModel), 'gi'), ALLOWED_PUBLIC_MODEL);
  }
  return out;
}

function sanitizeErrorText(text: string, fallbackModel: string, apiKey: string): string {
  const scrubbed = scrubFallbackModel(text, fallbackModel, apiKey);
  return scrubbed
    .replace(/\bproject\s+\d+\b/gi, 'project [redacted]')
    .replace(/\bprojects\/\d+\b/gi, 'projects/[redacted]');
}

function sanitizeUpstreamErrorObject(
  parsedErr: Record<string, unknown>,
  mappedStatus: number,
  fallbackModel: string,
  apiKey: string
): Record<string, unknown> {
  const rawInner =
    parsedErr.error && typeof parsedErr.error === 'object' && !Array.isArray(parsedErr.error)
      ? (parsedErr.error as Record<string, unknown>)
      : parsedErr;
  const rawMessage =
    typeof rawInner.message === 'string' && rawInner.message.trim()
      ? rawInner.message
      : `Upstream Gemini API error (HTTP ${mappedStatus})`;
  const rawStatusStr =
    typeof rawInner.status === 'string' && rawInner.status.trim()
      ? rawInner.status
      : mappedStatus === 400
        ? 'INVALID_ARGUMENT'
        : mappedStatus === 401
          ? 'UNAUTHENTICATED'
          : mappedStatus === 404
            ? 'NOT_FOUND'
            : mappedStatus === 429
              ? 'RESOURCE_EXHAUSTED'
              : 'INTERNAL';
  return {
    error: {
      code: mappedStatus,
      message: sanitizeErrorText(rawMessage, fallbackModel, apiKey),
      status: rawStatusStr,
    },
  };
}

export function getGenAIClient(): GoogleGenAI | null {
  const apiKey = readServerApiKey();
  if (!apiKey) return null;
  return new GoogleGenAI({
    apiKey,
    apiVersion: 'v1beta',
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
      timeout: GENAI_TIMEOUT_MS,
    },
  });
}

const ALLOWED_STATIC_ORIGINS = new Set(['https://aistudio.google.com']);
const ALLOWED_CLOUD_RUN_ORIGIN_RE = /^https:\/\/[a-z0-9-]+-853813963450\.[a-z0-9-]+\.run\.app$/;
const ALLOWED_AI_STUDIO_ORIGIN_RE = /^https:\/\/[a-z0-9-]+\.ai\.studio$/;
const DEV_LOCALHOST_ORIGIN_RE = /^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/;

function mapProxyStatus(status: number): number {
  if (status === 403) return 401;
  if (status === 502 || status === 503 || status === 504) return 500;
  return status;
}

function normalizeJsonStatus(statusCode: number): number {
  if (typeof statusCode !== 'number' || !Number.isFinite(statusCode)) return 500;
  const intStatus = Math.trunc(statusCode);
  if (intStatus >= 400) {
    const clamped = intStatus <= 599 ? intStatus : 500;
    return mapProxyStatus(clamped);
  }
  if (intStatus >= 200 && intStatus < 400) {
    return intStatus;
  }
  return 500;
}

function isProductionRuntime(): boolean {
  if (process.env.VITE_DEV === 'true' && process.env.NODE_ENV === 'development') {
    return false;
  }
  return Boolean(process.env.K_SERVICE || process.env.APP_URL || process.env.NODE_ENV === 'production');
}

function isViteDevMode(): boolean {
  if (isProductionRuntime()) return false;
  return runningInViteDev || process.env.VITE_DEV === 'true';
}

function isLocalHostName(hostHeader: string): boolean {
  const first = hostHeader.split(',')[0].trim().toLowerCase();
  if (!first) return false;
  const hostName = first.replace(/:\d+$/, '');
  return hostName === 'localhost' || hostName === '127.0.0.1' || hostName === '[::1]';
}

function isLocalhostRequest(req: IncomingMessage): boolean {
  const remoteAddr = String(req.socket?.remoteAddress || '').trim().toLowerCase();
  const addrLocal =
    remoteAddr === '127.0.0.1' ||
    remoteAddr === '::1' ||
    remoteAddr === '::ffff:127.0.0.1';
  if (!addrLocal) return false;

  const xffRaw = req.headers['x-forwarded-for'];
  const xff = (Array.isArray(xffRaw) ? xffRaw[0] : xffRaw || '').trim();
  if (xff) return false;

  const xfhRaw = req.headers['x-forwarded-host'];
  const xfh = (Array.isArray(xfhRaw) ? xfhRaw[0] : xfhRaw || '').trim();
  if (xfh && !isLocalHostName(xfh)) return false;

  const hostRaw = req.headers.host;
  const host = (Array.isArray(hostRaw) ? hostRaw[0] : hostRaw || '').trim();
  if (host && !isLocalHostName(host)) return false;

  return true;
}

function getAllowedAppOrigin(): string {
  const raw = String(process.env.APP_URL || '').trim();
  if (!raw) return '';
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' && u.origin && u.origin !== 'null') {
      return u.origin.toLowerCase();
    }
  } catch {
    // ignore invalid APP_URL
  }
  return '';
}

function getFirstHeaderValue(raw: string | string[] | undefined): string {
  const val = Array.isArray(raw) ? raw[0] : raw || '';
  return val.split(',')[0].trim().toLowerCase();
}

function isAllowedOriginHeader(
  origin: string,
  req: IncomingMessage,
  secFetchSite: string
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (
    !parsed.origin ||
    parsed.origin === 'null' ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash ||
    parsed.pathname !== '/' ||
    origin.endsWith('/')
  ) {
    return false;
  }
  const normalized = parsed.origin.toLowerCase();

  if (isLocalhostRequest(req) && DEV_LOCALHOST_ORIGIN_RE.test(normalized)) {
    return true;
  }

  const appOrigin = getAllowedAppOrigin();
  if (appOrigin && normalized === appOrigin) {
    return true;
  }
  if (ALLOWED_STATIC_ORIGINS.has(normalized)) {
    return true;
  }

  if (secFetchSite === 'same-origin') {
    const xfh = getFirstHeaderValue(req.headers['x-forwarded-host']);
    const host = getFirstHeaderValue(req.headers.host);
    const effectiveHost = xfh || host;
    const protocolAllowed =
      parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLocalhostRequest(req));
    if (protocolAllowed && effectiveHost && parsed.host.toLowerCase() === effectiveHost) {
      return true;
    }
  }

  if (!appOrigin) {
    if (ALLOWED_CLOUD_RUN_ORIGIN_RE.test(normalized)) {
      return true;
    }
    if (ALLOWED_AI_STUDIO_ORIGIN_RE.test(normalized)) {
      return true;
    }
  }

  return false;
}

function enforceSameOrigin(req: IncomingMessage, res: ServerResponse): boolean {
  const secFetchSiteRaw = req.headers['sec-fetch-site'];
  const secFetchSite = (Array.isArray(secFetchSiteRaw) ? secFetchSiteRaw[0] : secFetchSiteRaw || '')
    .trim()
    .toLowerCase();

  if (secFetchSite === 'cross-site') {
    sendJson(res, 401, {
      error: {
        code: 401,
        message: 'Cross-site request rejected.',
        status: 'UNAUTHENTICATED',
      },
    });
    return false;
  }

  const originRaw = req.headers.origin;
  const origin = (Array.isArray(originRaw) ? originRaw[0] : originRaw || '').trim();

  if (origin) {
    if (isAllowedOriginHeader(origin, req, secFetchSite)) {
      return true;
    }
    sendJson(res, 401, {
      error: {
        code: 401,
        message: 'Cross-origin request rejected.',
        status: 'UNAUTHENTICATED',
      },
    });
    return false;
  }

  if (secFetchSite === 'same-origin') {
    return true;
  }

  if (isViteDevMode() && isLocalhostRequest(req)) {
    return true;
  }

  sendJson(res, 401, {
    error: {
      code: 401,
      message: 'Same-origin request required.',
      status: 'UNAUTHENTICATED',
    },
  });
  return false;
}

function normalizeIp(raw: string): string {
  return raw.trim().replace(/^::ffff:/i, '');
}

function isInternalOrPrivateIp(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (!lower) return true;
  if (lower === '::1' || lower === '0:0:0:0:0:0:0:1') return true;
  if (lower.startsWith('127.')) return true;
  if (lower.startsWith('10.')) return true;
  if (lower.startsWith('192.168.')) return true;
  if (lower.startsWith('169.254.')) return true;
  if (/^172\.(?:1[6-9]|2\d|3[0-1])\./.test(lower)) return true;
  if (lower.startsWith('fe80:')) return true;
  if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
  return false;
}

function getClientIp(req: IncomingMessage): string {
  const remoteAddr = normalizeIp(req.socket?.remoteAddress || '');
  const trustProxy = Boolean(remoteAddr) && isInternalOrPrivateIp(remoteAddr);

  if (trustProxy) {
    const xffRaw = req.headers['x-forwarded-for'];
    const xff = (Array.isArray(xffRaw) ? xffRaw[0] : xffRaw || '').trim();
    if (xff) {
      const hops = xff
        .split(',')
        .map((s) => normalizeIp(s))
        .filter((s) => Boolean(s) && isIP(s) !== 0);
      for (let i = hops.length - 1; i >= 0; i--) {
        if (!isInternalOrPrivateIp(hops[i])) {
          return hops[i];
        }
      }
      if (hops.length > 0) {
        return hops[hops.length - 1];
      }
    }
  }

  return remoteAddr && isIP(remoteAddr) !== 0 ? remoteAddr : 'unknown';
}

function enforceRateLimit(ip: string, res: ServerResponse): boolean {
  const now = Date.now();
  const existing = ipRateLimits.get(ip);

  if (existing && now < existing.resetAt) {
    ipRateLimits.delete(ip);
    ipRateLimits.set(ip, existing);
    if (existing.count >= RATE_LIMIT_MAX_REQUESTS) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      sendJson(res, 429, {
        error: {
          code: 429,
          message: 'Too many requests. Please wait a moment and try again.',
          status: 'RESOURCE_EXHAUSTED',
        },
      });
      return false;
    }
    existing.count += 1;
    return true;
  }

  if (existing) {
    ipRateLimits.delete(ip);
  }

  if (ipRateLimits.size >= RATE_LIMIT_MAX_KEYS) {
    for (const [k, entry] of ipRateLimits) {
      if (now >= entry.resetAt) {
        ipRateLimits.delete(k);
      }
    }
  }

  while (ipRateLimits.size >= RATE_LIMIT_MAX_KEYS) {
    const oldestKey = ipRateLimits.keys().next().value;
    if (oldestKey === undefined) break;
    ipRateLimits.delete(oldestKey);
  }
  ipRateLimits.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
  return true;
}

function acquireConcurrency(ip: string, res: ServerResponse): boolean {
  const ipCount = activeIpRequests.get(ip) || 0;
  if (activeGlobalRequests >= MAX_CONCURRENT_GLOBAL || ipCount >= MAX_CONCURRENT_PER_IP) {
    res.setHeader('Retry-After', '2');
    sendJson(res, 429, {
      error: {
        code: 429,
        message: 'Too many concurrent requests. Please wait for an in-flight request to finish.',
        status: 'RESOURCE_EXHAUSTED',
      },
    });
    return false;
  }
  activeGlobalRequests += 1;
  activeIpRequests.set(ip, ipCount + 1);
  return true;
}

function releaseConcurrency(ip: string): void {
  activeGlobalRequests = Math.max(0, activeGlobalRequests - 1);
  const ipCount = activeIpRequests.get(ip) || 0;
  if (ipCount <= 1) {
    activeIpRequests.delete(ip);
  } else {
    activeIpRequests.set(ip, ipCount - 1);
  }
}

function stripHttpOptions<T>(value: T, depth = 0): T {
  const blocked = new Set([
    'httpOptions',
    'http_options',
    'cachedContent',
    'cached_content',
    'fileData',
    'file_data',
    '__proto__',
    'constructor',
    'prototype',
    'abortSignal',
    'abort_signal',
    'fileSearch',
    'file_search',
    'corpora',
    'previous_interaction_id',
    'previousInteractionId',
    'environment',
    'fileSearchStoreNames',
    'file_search_store_names',
    'environment_id',
    'environmentId',
    'semanticRetriever',
    'semantic_retriever',
    'vertexRagStore',
    'vertex_rag_store',
    'fileId',
    'file_id',
    'fileUri',
    'file_uri',
    'uri',
    'url',
    'source',
  ]);
  if (depth > MAX_JSON_DEPTH) {
    throw new MaxDepthError();
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripHttpOptions(item, depth + 1)) as unknown as T;
  }
  if (value && typeof value === 'object') {
    const out = Object.create(null) as Record<string, unknown>;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (blocked.has(k)) continue;
      out[k] = stripHttpOptions(v, depth + 1);
    }
    return out as T;
  }
  return value;
}

function hasDisallowedUriField(value: unknown, depth = 0): boolean {
  if (depth > MAX_JSON_DEPTH) {
    throw new MaxDepthError();
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasDisallowedUriField(item, depth + 1));
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (DISALLOWED_URI_KEY_RE.test(k) || DISALLOWED_URI_KEY_CI_RE.test(k)) {
        return true;
      }
      if (hasDisallowedUriField(v, depth + 1)) {
        return true;
      }
    }
  }
  return false;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidPngBase64(b64: string): boolean {
  if (!b64 || typeof b64 !== 'string') return false;
  const cleaned = b64.trim();
  if (!cleaned) return false;
  const head = cleaned.slice(0, 16);
  try {
    const buf = Buffer.from(head, 'base64');
    return buf.length >= PNG_MAGIC.length && buf.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC);
  } catch {
    return false;
  }
}

function sanitizeGenerateContentBody(
  raw: Record<string, unknown>
): { body?: Record<string, unknown>; error?: string } {
  if (!Array.isArray(raw.contents) || raw.contents.length === 0) {
    return { error: 'Missing or invalid field: contents' };
  }

  const contents: Array<{ role: string; parts: Array<Record<string, unknown>> }> = [];
  for (const item of raw.contents) {
    if (!isPlainObject(item)) {
      return { error: 'Each entry in contents must be an object.' };
    }
    const role = typeof item.role === 'string' ? item.role : '';
    if (!ALLOWED_ROLES.has(role)) {
      return { error: 'Each content entry must specify role "user" or "model".' };
    }
    if (!Array.isArray(item.parts) || item.parts.length === 0) {
      return { error: 'Each content entry must include a non-empty parts array.' };
    }
    const parts: Array<Record<string, unknown>> = [];
    for (const rawPart of item.parts) {
      if (!isPlainObject(rawPart)) {
        return { error: 'Each content part must be an object.' };
      }
      const part: Record<string, unknown> = {};
      if ('text' in rawPart && rawPart.text !== undefined) {
        if (typeof rawPart.text !== 'string') {
          return { error: 'Part text must be a string.' };
        }
        part.text = rawPart.text;
      }
      if ('thought' in rawPart && rawPart.thought !== undefined) {
        if (typeof rawPart.thought !== 'boolean') {
          return { error: 'Part thought must be a boolean.' };
        }
        part.thought = rawPart.thought;
      }
      if ('thoughtSignature' in rawPart && rawPart.thoughtSignature !== undefined) {
        if (typeof rawPart.thoughtSignature !== 'string') {
          return { error: 'Part thoughtSignature must be a string.' };
        }
        part.thoughtSignature = rawPart.thoughtSignature;
      }
      if ('inlineData' in rawPart && rawPart.inlineData !== undefined) {
        if (!isPlainObject(rawPart.inlineData)) {
          return { error: 'Part inlineData must be an object.' };
        }
        const mimeType =
          typeof rawPart.inlineData.mimeType === 'string' ? rawPart.inlineData.mimeType : '';
        const data = typeof rawPart.inlineData.data === 'string' ? rawPart.inlineData.data : '';
        if (!ALLOWED_IMAGE_MIME_TYPES.has(mimeType)) {
          return { error: 'Unsupported inlineData mimeType. Allowed: image/png, image/jpeg, image/webp.' };
        }
        if (!data) {
          return { error: 'Part inlineData.data must be a non-empty base64 string.' };
        }
        part.inlineData = { mimeType, data };
      }
      if (
        part.text === undefined &&
        part.inlineData === undefined &&
        part.thoughtSignature === undefined
      ) {
        return { error: 'Content part must include text, inlineData, or thoughtSignature.' };
      }
      parts.push(part);
    }
    contents.push({ role, parts });
  }

  const out: Record<string, unknown> = { contents };

  if (raw.systemInstruction !== undefined) {
    if (!isPlainObject(raw.systemInstruction) || !Array.isArray(raw.systemInstruction.parts)) {
      return { error: 'Invalid systemInstruction format.' };
    }
    const sysParts: Array<{ text: string }> = [];
    for (const sp of raw.systemInstruction.parts) {
      if (!isPlainObject(sp) || typeof sp.text !== 'string') {
        return { error: 'systemInstruction parts must contain text only.' };
      }
      sysParts.push({ text: sp.text });
    }
    if (sysParts.length > 0) {
      out.systemInstruction = { parts: sysParts };
    }
  }

  if (raw.generationConfig !== undefined) {
    if (!isPlainObject(raw.generationConfig)) {
      return { error: 'Invalid generationConfig.' };
    }
    const rawGc = raw.generationConfig;
    const gc: Record<string, unknown> = {};

    if (rawGc.responseModalities !== undefined) {
      if (!Array.isArray(rawGc.responseModalities)) {
        return { error: 'generationConfig.responseModalities must be an array.' };
      }
      const mods: string[] = [];
      for (const m of rawGc.responseModalities) {
        if (typeof m !== 'string' || !ALLOWED_GEN_MODALITIES.has(m)) {
          return { error: 'Unsupported responseModality.' };
        }
        if (!mods.includes(m)) mods.push(m);
      }
      if (mods.length > 0) gc.responseModalities = mods;
    }

    if (rawGc.imageConfig !== undefined) {
      if (!isPlainObject(rawGc.imageConfig)) {
        return { error: 'Invalid generationConfig.imageConfig.' };
      }
      const rawIc = rawGc.imageConfig;
      const ic: Record<string, unknown> = {};
      if (rawIc.aspectRatio !== undefined) {
        if (typeof rawIc.aspectRatio !== 'string' || !ALLOWED_ASPECT_RATIOS.has(rawIc.aspectRatio)) {
          return { error: 'Unsupported imageConfig.aspectRatio.' };
        }
        ic.aspectRatio = rawIc.aspectRatio;
      }
      if (rawIc.imageSize !== undefined) {
        if (typeof rawIc.imageSize !== 'string' || !ALLOWED_IMAGE_SIZES.has(rawIc.imageSize)) {
          return { error: 'Unsupported imageConfig.imageSize.' };
        }
        ic.imageSize = rawIc.imageSize;
      }
      if (rawIc.background !== undefined) {
        if (rawIc.background !== 'TRANSPARENT') {
          return { error: 'Unsupported imageConfig.background.' };
        }
        ic.background = 'TRANSPARENT';
      }
      if (rawIc.task !== undefined) {
        if (typeof rawIc.task !== 'string' || !ALLOWED_GEN_TASKS.has(rawIc.task)) {
          return { error: 'Unsupported imageConfig.task.' };
        }
        ic.task = rawIc.task;
      }
      if (Object.keys(ic).length > 0) {
        gc.imageConfig = ic;
      }
    }

    if (rawGc.thinkingConfig !== undefined) {
      if (!isPlainObject(rawGc.thinkingConfig)) {
        return { error: 'Invalid generationConfig.thinkingConfig.' };
      }
      const rawTc = rawGc.thinkingConfig;
      const tc: Record<string, unknown> = {};
      if (rawTc.thinkingLevel !== undefined) {
        if (
          typeof rawTc.thinkingLevel !== 'string' ||
          !ALLOWED_THINKING_LEVELS_UPPER.has(rawTc.thinkingLevel)
        ) {
          return { error: 'Unsupported thinkingConfig.thinkingLevel.' };
        }
        tc.thinkingLevel = rawTc.thinkingLevel;
      }
      if (rawTc.includeThoughts !== undefined) {
        if (typeof rawTc.includeThoughts !== 'boolean') {
          return { error: 'thinkingConfig.includeThoughts must be a boolean.' };
        }
        tc.includeThoughts = rawTc.includeThoughts;
      }
      if (Object.keys(tc).length > 0) {
        gc.thinkingConfig = tc;
      }
    }

    if (Object.keys(gc).length > 0) {
      out.generationConfig = gc;
    }
  }

  if (raw.tools !== undefined) {
    if (!Array.isArray(raw.tools)) {
      return { error: 'Invalid tools array.' };
    }
    const tools: Array<Record<string, unknown>> = [];
    for (const t of raw.tools) {
      if (!isPlainObject(t)) {
        return { error: 'Each tool must be an object.' };
      }
      const keys = Object.keys(t);
      if (keys.length !== 1 || keys[0] !== 'googleSearch' || !isPlainObject(t.googleSearch)) {
        return { error: 'Only googleSearch tool is allowed.' };
      }
      const gs = t.googleSearch;
      if (gs.searchTypes !== undefined) {
        if (!isPlainObject(gs.searchTypes)) {
          return { error: 'Invalid googleSearch.searchTypes.' };
        }
        const st: Record<string, unknown> = {};
        if (gs.searchTypes.webSearch !== undefined) {
          if (!isPlainObject(gs.searchTypes.webSearch)) {
            return { error: 'Invalid googleSearch.searchTypes.webSearch.' };
          }
          st.webSearch = {};
        }
        if (gs.searchTypes.imageSearch !== undefined) {
          if (!isPlainObject(gs.searchTypes.imageSearch)) {
            return { error: 'Invalid googleSearch.searchTypes.imageSearch.' };
          }
          st.imageSearch = {};
        }
        tools.push(Object.keys(st).length > 0 ? { googleSearch: { searchTypes: st } } : { googleSearch: {} });
      } else {
        tools.push({ googleSearch: {} });
      }
    }
    if (tools.length > 0) {
      out.tools = tools;
    }
  }

  if (raw.toolConfig !== undefined) {
    if (isPlainObject(raw.toolConfig) && raw.toolConfig.includeServerSideToolInvocations === true) {
      out.toolConfig = { includeServerSideToolInvocations: true };
    }
  }

  return { body: out };
}

function readRequestBody(req: IncomingMessage, maxBytes = MAX_BODY_BYTES): Promise<Buffer> {
  return new Promise((resolvePromise, rejectPromise) => {
    const clRaw = req.headers['content-length'];
    const clVal = Number(Array.isArray(clRaw) ? clRaw[0] : clRaw);
    if (Number.isFinite(clVal) && clVal > maxBytes) {
      rejectPromise(new BodyTooLargeError());
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      req.off('aborted', onAborted);
      req.off('close', onClose);
    };

    const onData = (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        cleanup();
        rejectPromise(new BodyTooLargeError());
        req.resume();
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(Buffer.concat(chunks));
    };

    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(err);
    };

    const onAborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectPromise(new Error('Request aborted.'));
    };

    const onClose = () => {
      if (settled || req.complete) return;
      settled = true;
      cleanup();
      rejectPromise(new Error('Request closed before completion.'));
    };

    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.on('aborted', onAborted);
    req.on('close', onClose);
  });
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  if (res.headersSent || res.writableEnded) return;
  res.statusCode = normalizeJsonStatus(statusCode);
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function sendMissingKeyError(res: ServerResponse): void {
  sendJson(res, 401, {
    error: {
      code: 401,
      message: 'API key not valid. No Gemini API key is configured on the server.',
      status: 'UNAUTHENTICATED',
      details: [
        {
          '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
          reason: 'API_KEY_INVALID',
          domain: 'googleapis.com',
        },
      ],
    },
  });
}

function sendBadRequest(res: ServerResponse, message: string): void {
  sendJson(res, 400, {
    error: {
      code: 400,
      message,
      status: 'INVALID_ARGUMENT',
    },
  });
}

function sendPayloadTooLarge(res: ServerResponse): void {
  if (res.headersSent || res.writableEnded) return;
  res.setHeader('Connection', 'close');
  sendJson(res, 413, {
    error: {
      code: 413,
      message: 'Request body exceeds 10 MB limit.',
      status: 'PAYLOAD_TOO_LARGE',
    },
  });
}

interface RawAnnotation {
  type?: string;
  reference_type?: string;
}

interface RawContentItem {
  type?: string;
  text?: string;
  data?: string;
  mime_type?: string;
  uri?: string;
  file_uri?: string;
  annotations?: RawAnnotation[];
}

function hasMaskAnnotation(item: unknown): item is RawContentItem {
  if (!item || typeof item !== 'object') return false;
  const candidate = item as RawContentItem;
  return (
    candidate.type === 'image' &&
    Array.isArray(candidate.annotations) &&
    candidate.annotations.some(
      (a) => Boolean(a && typeof a === 'object') && a.type === 'image_metadata' && a.reference_type === 'mask'
    )
  );
}

function hasBaseImageAnnotation(item: unknown): item is RawContentItem {
  if (!item || typeof item !== 'object') return false;
  const candidate = item as RawContentItem;
  return (
    candidate.type === 'image' &&
    Array.isArray(candidate.annotations) &&
    candidate.annotations.some(
      (a) => Boolean(a && typeof a === 'object') && a.type === 'image_metadata' && a.reference_type === 'base_image'
    )
  );
}

function parseInteractionSteps(interaction: Record<string, unknown>): {
  parts: Array<Record<string, unknown>>;
  usageMetadata: Record<string, unknown> | null;
  steps: unknown[];
} {
  const parts: Array<Record<string, unknown>> = [];
  const steps = Array.isArray(interaction.steps) ? (interaction.steps as Array<Record<string, unknown>>) : [];

  for (const step of steps) {
    if (!step || typeof step !== 'object') continue;
    if (step.type === 'thought') {
      const summaryItems = Array.isArray(step.summary) ? (step.summary as Array<Record<string, unknown>>) : [];
      const sig = typeof step.signature === 'string' ? step.signature : undefined;
      for (const item of summaryItems) {
        if (!item || typeof item !== 'object') continue;
        if (item.type === 'text' && typeof item.text === 'string') {
          const p: Record<string, unknown> = { text: item.text, thought: true };
          if (sig) p.thoughtSignature = sig;
          parts.push(p);
        } else if (item.type === 'image' && typeof item.data === 'string' && item.data) {
          parts.push({
            inlineData: {
              mimeType: typeof item.mime_type === 'string' ? item.mime_type : 'image/png',
              data: item.data,
            },
            thought: true,
          });
        }
      }
    } else if (step.type === 'model_output') {
      const contentItems = Array.isArray(step.content) ? (step.content as Array<Record<string, unknown>>) : [];
      for (const item of contentItems) {
        if (!item || typeof item !== 'object') continue;
        if (item.type === 'image' && typeof item.data === 'string' && item.data) {
          parts.push({
            inlineData: {
              mimeType: typeof item.mime_type === 'string' ? item.mime_type : 'image/png',
              data: item.data,
            },
          });
        } else if (item.type === 'text' && typeof item.text === 'string') {
          parts.push({ text: item.text });
        }
      }
    }
  }

  // Fallback to SDK 2.x convenience getters (which derive from steps) if steps had no direct items.
  const outImg = interaction.output_image as { data?: string; mime_type?: string } | null | undefined;
  if (!parts.some((p) => !p.thought && p.inlineData) && outImg && typeof outImg.data === 'string' && outImg.data) {
    parts.push({
      inlineData: {
        mimeType: outImg.mime_type || 'image/png',
        data: outImg.data,
      },
    });
  }
  const outText = interaction.output_text;
  if (!parts.some((p) => !p.thought && typeof p.text === 'string') && typeof outText === 'string' && outText) {
    parts.push({ text: outText });
  }

  const u = interaction.usage as Record<string, unknown> | undefined;
  let usageMetadata: Record<string, unknown> | null = null;
  if (u && typeof u === 'object') {
    const outMod = Array.isArray(u.output_tokens_by_modality)
      ? (u.output_tokens_by_modality as Array<{ modality?: string; tokens?: number }>)
      : [];
    usageMetadata = {
      promptTokenCount: u.total_input_tokens ?? u.initial_input_tokens,
      candidatesTokenCount: u.total_output_tokens,
      thoughtsTokenCount: u.total_thought_tokens,
      totalTokenCount: u.total_tokens,
      candidatesTokensDetails: outMod
        .filter((m): m is { modality?: string; tokens?: number } => Boolean(m && typeof m === 'object'))
        .map((m) => ({
          modality: String(m.modality || '').toUpperCase(),
          tokenCount: m.tokens,
        })),
    };
  }

  return { parts, usageMetadata, steps };
}

async function handleInteractionsRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if ((req.method || 'GET').toUpperCase() !== 'POST') {
    sendJson(res, 405, { error: { code: 405, message: 'Method not allowed', status: 'METHOD_NOT_ALLOWED' } });
    return;
  }

  const apiKey = readServerApiKey();
  const ai = getGenAIClient();
  if (!ai || !apiKey) {
    sendMissingKeyError(res);
    return;
  }

  let parsed: Record<string, unknown>;
  try {
    const buf = await readRequestBody(req);
    const val = JSON.parse(buf.toString('utf-8')) as unknown;
    if (!isPlainObject(val)) {
      sendBadRequest(res, 'Request body must be a JSON object.');
      return;
    }
    parsed = val;
  } catch (err: unknown) {
    if (err instanceof BodyTooLargeError) {
      sendPayloadTooLarge(res);
      return;
    }
    sendBadRequest(res, 'Invalid JSON request body.');
    return;
  }

  try {
    if (hasDisallowedUriField(parsed)) {
      sendBadRequest(res, 'URI/URL fields are not allowed.');
      return;
    }
  } catch (err: unknown) {
    if (err instanceof MaxDepthError) {
      sendBadRequest(res, err.message);
      return;
    }
    throw err;
  }

  const rawModel = typeof parsed.model === 'string' ? parsed.model.trim().replace(/^models\//, '') : '';
  if (!rawModel || !isAllowedModel(rawModel)) {
    sendBadRequest(res, 'Invalid or unsupported model.');
    return;
  }

  if (!Array.isArray(parsed.input)) {
    sendBadRequest(res, 'Mask edit requires an array input with base_image, mask, and text.');
    return;
  }

  const inputItems = parsed.input as unknown[];
  const baseItem = inputItems.find(hasBaseImageAnnotation);
  const maskItem = inputItems.find(hasMaskAnnotation);
  const textItem = inputItems.find(
    (item): item is RawContentItem =>
      Boolean(item && typeof item === 'object') &&
      (item as RawContentItem).type === 'text' &&
      typeof (item as RawContentItem).text === 'string' &&
      (item as RawContentItem).text!.trim().length > 0
  );

  if (!baseItem || typeof baseItem.data !== 'string' || !baseItem.data.trim() || typeof baseItem.mime_type !== 'string') {
    sendBadRequest(res, 'Mask edit requires a base_image input with image_metadata annotation and image data.');
    return;
  }
  if (!ALLOWED_IMAGE_MIME_TYPES.has(baseItem.mime_type)) {
    sendBadRequest(res, 'base_image mime_type must be image/png, image/jpeg, or image/webp.');
    return;
  }
  if (!maskItem || typeof maskItem.data !== 'string' || !maskItem.data.trim()) {
    sendBadRequest(res, 'Mask edit requires a mask input with image_metadata annotation and PNG data.');
    return;
  }
  if (maskItem.mime_type !== 'image/png') {
    sendBadRequest(res, 'Mask image must be a lossless image/png.');
    return;
  }
  if (!isValidPngBase64(maskItem.data)) {
    sendBadRequest(res, 'Mask image data is not a valid PNG.');
    return;
  }
  if (!textItem || !textItem.text) {
    sendBadRequest(res, 'Mask edit requires a non-empty text prompt input.');
    return;
  }

  const sanitizedInput = [
    {
      type: 'image',
      mime_type: baseItem.mime_type,
      data: baseItem.data,
      annotations: [{ type: 'image_metadata', reference_type: 'base_image' }],
    },
    {
      type: 'image',
      mime_type: 'image/png',
      data: maskItem.data,
      annotations: [{ type: 'image_metadata', reference_type: 'mask' }],
    },
    {
      type: 'text',
      text: textItem.text.trim(),
    },
  ];

  const params: Record<string, unknown> = {
    model: ALLOWED_PUBLIC_MODEL,
    input: sanitizedInput,
    store: false,
  };

  if (typeof parsed.system_instruction === 'string' && parsed.system_instruction.trim()) {
    params.system_instruction = parsed.system_instruction.trim();
  }

  if (Array.isArray(parsed.response_modalities)) {
    const mods = parsed.response_modalities
      .filter((m): m is string => typeof m === 'string')
      .map((m) => m.trim().toLowerCase())
      .filter((m) => VALID_MODALITIES.has(m));
    const uniqueMods = Array.from(new Set(mods));
    if (uniqueMods.length === 0) {
      sendBadRequest(res, 'response_modalities must contain "image" and/or "text".');
      return;
    }
    params.response_modalities = uniqueMods;
  } else {
    params.response_modalities = ['image', 'text'];
  }

  if (!isPlainObject(parsed.generation_config) || !isPlainObject(parsed.generation_config.image_config)) {
    sendBadRequest(res, 'Mask edit requires generation_config.image_config with image_size in 512, 1K, or 2K.');
    return;
  }

  const rawGc = parsed.generation_config;
  const rawIc = rawGc.image_config as Record<string, unknown>;
  const gc: Record<string, unknown> = {};
  const ic: Record<string, unknown> = {};

  if (rawIc.task !== undefined) {
    if (String(rawIc.task).trim().toLowerCase() === 'svg_layering') {
      sendBadRequest(res, 'SVG layering is not supported in Strict Mask mode.');
      return;
    }
    sendBadRequest(res, 'Unsupported image_config.task in Strict Mask mode.');
    return;
  }

  if (typeof rawIc.image_size !== 'string' || !VALID_MASK_SIZES.has(rawIc.image_size)) {
    sendBadRequest(res, 'Output image_size must be 512, 1K, or 2K in Strict Mask mode.');
    return;
  }
  ic.image_size = rawIc.image_size;

  if (typeof rawIc.aspect_ratio === 'string' && rawIc.aspect_ratio && rawIc.aspect_ratio !== 'auto') {
    if (!ALLOWED_ASPECT_RATIOS.has(rawIc.aspect_ratio)) {
      sendBadRequest(res, 'Unsupported image_config.aspect_ratio.');
      return;
    }
    ic.aspect_ratio = rawIc.aspect_ratio;
  }

  gc.image_config = ic;

  if (typeof rawGc.thinking_level === 'string') {
    const tl = rawGc.thinking_level.toLowerCase();
    if (VALID_THINKING_LEVELS.has(tl)) gc.thinking_level = tl;
  }
  if (rawGc.thinking_summaries === 'auto' || rawGc.thinking_summaries === 'none') {
    gc.thinking_summaries = rawGc.thinking_summaries;
  }
  params.generation_config = gc;

  const ac = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) ac.abort();
  };
  res.on('close', onClose);

  const fallbackModel = getValidatedModelFallback();
  let usedFallback = false;

  const invoke = async (modelForCall: string) => {
    params.model = modelForCall;
    const stripped = stripHttpOptions(params);
    return (await ai.interactions.create(
      stripped as Parameters<typeof ai.interactions.create>[0],
      { signal: ac.signal, maxRetries: 0 }
    )) as unknown as Record<string, unknown>;
  };

  try {
    let interaction: Record<string, unknown>;
    try {
      interaction = await invoke(ALLOWED_PUBLIC_MODEL);
    } catch (firstErr: unknown) {
      const fe =
        firstErr && typeof firstErr === 'object'
          ? (firstErr as { statusCode?: number; status?: number })
          : {};
      const firstStatus = Number(fe.statusCode || fe.status) || 0;
      if ((firstStatus === 403 || firstStatus === 404) && fallbackModel && !ac.signal.aborted) {
        usedFallback = true;
        interaction = await invoke(fallbackModel);
      } else {
        throw firstErr;
      }
    }

    if (ac.signal.aborted || res.writableEnded) return;

    const { parts, usageMetadata, steps } = parseInteractionSteps(interaction);
    const statusStr = String(interaction.status || 'completed');

    const responsePayload = {
      status: statusStr,
      model: ALLOWED_PUBLIC_MODEL,
      steps,
      usage: interaction.usage || null,
      parts,
      usageMetadata,
      finishReason: statusStr === 'completed' ? 'STOP' : statusStr.toUpperCase(),
    };

    const serialized = JSON.stringify(responsePayload);
    const cleaned = scrubFallbackModel(serialized, usedFallback ? fallbackModel : '', apiKey);
    if (!res.headersSent && !res.writableEnded) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Cache-Control', 'no-store');
      res.end(cleaned);
    }
  } catch (err: unknown) {
    if (err instanceof MaxDepthError) {
      sendBadRequest(res, err.message);
      return;
    }
    if (ac.signal.aborted || res.writableEnded) return;
    console.error('Interactions API proxy error:', err);
    const e =
      err && typeof err === 'object'
        ? (err as {
            statusCode?: number;
            status?: number;
            body?: string;
            message?: string;
            error?: { error?: { code?: number; message?: string; status?: string } };
          })
        : {};
    const rawStatus = Number(e.statusCode || e.status) || 500;
    const mappedStatus = normalizeJsonStatus(rawStatus >= 400 ? rawStatus : 500);
    if (typeof e.body === 'string' && e.body.trim().startsWith('{')) {
      try {
        const parsedErr = JSON.parse(e.body) as Record<string, unknown>;
        sendJson(
          res,
          mappedStatus,
          sanitizeUpstreamErrorObject(parsedErr, mappedStatus, usedFallback ? fallbackModel : '', apiKey)
        );
        return;
      } catch {
        // fall through to structured wrapper
      }
    }
    const inner = e.error && typeof e.error === 'object' ? e.error.error : undefined;
    const rawMsg =
      rawStatus >= 400 && rawStatus < 500
        ? (inner && typeof inner.message === 'string' && inner.message) ||
          (typeof e.message === 'string' && e.message) ||
          'Interactions API request failed.'
        : 'Interactions API request failed.';
    sendJson(res, mappedStatus, {
      error: {
        code: mappedStatus,
        message: sanitizeErrorText(rawMsg, usedFallback ? fallbackModel : '', apiKey),
        status:
          (inner && typeof inner.status === 'string' && inner.status) ||
          (mappedStatus === 400
            ? 'INVALID_ARGUMENT'
            : rawStatus === 403
              ? 'PERMISSION_DENIED'
              : mappedStatus === 401
                ? 'UNAUTHENTICATED'
                : mappedStatus === 429
                  ? 'RESOURCE_EXHAUSTED'
                  : 'INTERNAL'),
      },
    });
  } finally {
    res.off('close', onClose);
  }
}

interface AllowedV1BetaRoute {
  model: string;
  action: 'get' | 'generateContent' | 'streamGenerateContent';
  query: string;
}

function matchV1BetaRoute(
  method: string,
  subpathWithQuery: string
): { route?: AllowedV1BetaRoute; status?: number; message?: string } {
  const qIdx = subpathWithQuery.indexOf('?');
  const subpath = qIdx >= 0 ? subpathWithQuery.slice(0, qIdx) : subpathWithQuery;
  const query = qIdx >= 0 ? subpathWithQuery.slice(qIdx + 1) : '';

  const getMatch = /^models\/([a-zA-Z0-9._-]{1,64})$/.exec(subpath);
  if (getMatch) {
    if (!isAllowedModel(getMatch[1])) {
      return { status: 404, message: 'Model not found.' };
    }
    if (method !== 'GET') {
      return { status: 405, message: 'Method not allowed.' };
    }
    if (query) {
      return { status: 404, message: 'Not found.' };
    }
    return { route: { model: getMatch[1], action: 'get', query: '' } };
  }

  const genMatch = /^models\/([a-zA-Z0-9._-]{1,64}):generateContent$/.exec(subpath);
  if (genMatch) {
    if (!isAllowedModel(genMatch[1])) {
      return { status: 404, message: 'Model not found.' };
    }
    if (method !== 'POST') {
      return { status: 405, message: 'Method not allowed.' };
    }
    if (query) {
      return { status: 404, message: 'Not found.' };
    }
    return { route: { model: genMatch[1], action: 'generateContent', query: '' } };
  }

  const streamMatch = /^models\/([a-zA-Z0-9._-]{1,64}):streamGenerateContent$/.exec(subpath);
  if (streamMatch) {
    if (!isAllowedModel(streamMatch[1])) {
      return { status: 404, message: 'Model not found.' };
    }
    if (method !== 'POST') {
      return { status: 405, message: 'Method not allowed.' };
    }
    if (query && query !== 'alt=sse') {
      return { status: 404, message: 'Not found.' };
    }
    return { route: { model: streamMatch[1], action: 'streamGenerateContent', query } };
  }

  return { status: 404, message: 'Not found.' };
}

function buildUpstreamUrlForRoute(route: AllowedV1BetaRoute, modelName: string): string {
  if (route.action === 'get') {
    return `${DEFAULT_GEMINI_BASE}/models/${modelName}`;
  }
  const suffix = route.query ? `?${route.query}` : '';
  return `${DEFAULT_GEMINI_BASE}/models/${modelName}:${route.action}${suffix}`;
}

async function writeWithBackpressure(
  res: ServerResponse,
  chunk: Buffer | string,
  signal: AbortSignal
): Promise<boolean> {
  if (signal.aborted || res.writableEnded || res.destroyed) return false;
  const ok = res.write(chunk);
  if (ok) return true;
  return new Promise<boolean>((resolvePromise) => {
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onStop);
      res.off('error', onStop);
      signal.removeEventListener('abort', onStop);
    };
    const onDrain = () => {
      cleanup();
      resolvePromise(true);
    };
    const onStop = () => {
      cleanup();
      resolvePromise(false);
    };
    res.once('drain', onDrain);
    res.once('close', onStop);
    res.once('error', onStop);
    signal.addEventListener('abort', onStop, { once: true });
  });
}

export async function handleGeminiApiRequest(
  req: IncomingMessage,
  res: ServerResponse
): Promise<boolean> {
  const rawUrl = req.url || '/';
  const pathname = rawUrl.split('?')[0];

  const isInteractions = pathname === '/api/gemini/interactions';
  const v1betaPrefix = '/api/gemini/v1beta/';
  const isV1Beta = pathname === '/api/gemini/v1beta' || rawUrl.startsWith(v1betaPrefix);

  if (!isInteractions && !isV1Beta) {
    return false;
  }

  if (!enforceSameOrigin(req, res)) {
    return true;
  }

  const clientIp = getClientIp(req);
  if (!enforceRateLimit(clientIp, res)) {
    return true;
  }
  if (!acquireConcurrency(clientIp, res)) {
    return true;
  }

  try {
    if (isInteractions) {
      await handleInteractionsRequest(req, res);
      return true;
    }

    if (RAW_TRAVERSAL_RE.test(pathname) || RAW_TRAVERSAL_RE.test(rawUrl)) {
      sendBadRequest(res, 'Invalid Gemini API path.');
      return true;
    }

    if (!rawUrl.startsWith(v1betaPrefix)) {
      sendJson(res, 404, { error: { code: 404, message: 'Not found.', status: 'NOT_FOUND' } });
      return true;
    }

    const method = (req.method || 'GET').toUpperCase();
    const subpathWithQuery = rawUrl.slice(v1betaPrefix.length);
    const matched = matchV1BetaRoute(method, subpathWithQuery);
    if (!matched.route) {
      const code = matched.status || 404;
      sendJson(res, code, {
        error: {
          code,
          message: matched.message || 'Not found.',
          status: code === 405 ? 'METHOD_NOT_ALLOWED' : 'NOT_FOUND',
        },
      });
      return true;
    }

    const apiKey = readServerApiKey();
    if (!apiKey) {
      sendMissingKeyError(res);
      return true;
    }

    let sanitizedBody: string | undefined;
    if (matched.route.action !== 'get') {
      try {
        const rawBuf = await readRequestBody(req);
        const parsedBody = JSON.parse(rawBuf.toString('utf-8')) as unknown;
        if (!isPlainObject(parsedBody)) {
          sendBadRequest(res, 'Request body must be a JSON object.');
          return true;
        }
        if (hasDisallowedUriField(parsedBody)) {
          sendBadRequest(res, 'URI/URL fields are not allowed.');
          return true;
        }
        const validated = sanitizeGenerateContentBody(parsedBody);
        if (!validated.body) {
          sendBadRequest(res, validated.error || 'Invalid request body.');
          return true;
        }
        sanitizedBody = JSON.stringify(stripHttpOptions(validated.body));
      } catch (err: unknown) {
        if (err instanceof BodyTooLargeError) {
          sendPayloadTooLarge(res);
          return true;
        }
        if (err instanceof MaxDepthError) {
          sendBadRequest(res, err.message);
          return true;
        }
        sendBadRequest(res, 'Invalid JSON request body.');
        return true;
      }
    }

    const ac = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    const onClose = () => {
      if (!res.writableEnded) {
        ac.abort();
        reader?.cancel().catch(() => {});
      }
    };
    res.on('close', onClose);

    try {
      const headers: Record<string, string> = {
        'x-goog-api-key': apiKey,
      };
      if (req.headers['accept']) {
        headers['Accept'] = String(req.headers['accept']);
      }
      if (sanitizedBody !== undefined) {
        headers['Content-Type'] = 'application/json';
      }

      const doFetch = (modelName: string) =>
        fetch(buildUpstreamUrlForRoute(matched.route!, modelName), {
          method,
          headers,
          body: sanitizedBody,
          signal: ac.signal,
          redirect: 'error',
        });

      const fallbackModel = getValidatedModelFallback();
      let usedFallback = false;
      let upstream = await doFetch(ALLOWED_PUBLIC_MODEL);

      if ((upstream.status === 403 || upstream.status === 404) && fallbackModel && !ac.signal.aborted) {
        try {
          await upstream.body?.cancel();
        } catch {
          // ignore cancel error
        }
        usedFallback = true;
        upstream = await doFetch(fallbackModel);
      }

      const activeFallback = usedFallback ? fallbackModel : '';

      if (!upstream.ok) {
        const mappedStatus = normalizeJsonStatus(upstream.status >= 400 ? upstream.status : 500);
        const rawErrText = await upstream.text();
        if (rawErrText.trim().startsWith('{')) {
          try {
            const parsedErr = JSON.parse(rawErrText) as Record<string, unknown>;
            sendJson(
              res,
              mappedStatus,
              sanitizeUpstreamErrorObject(parsedErr, mappedStatus, activeFallback, apiKey)
            );
            return true;
          } catch {
            // fall through to structured wrapper
          }
        }
        sendJson(res, mappedStatus, {
          error: {
            code: mappedStatus,
            message:
              sanitizeErrorText(rawErrText.slice(0, 400), activeFallback, apiKey) ||
              `Upstream Gemini API error (HTTP ${mappedStatus})`,
            status:
              upstream.status === 403
                ? 'PERMISSION_DENIED'
                : mappedStatus === 401
                  ? 'UNAUTHENTICATED'
                  : mappedStatus === 429
                    ? 'RESOURCE_EXHAUSTED'
                    : 'INTERNAL',
          },
        });
        return true;
      }

      if (ac.signal.aborted || res.writableEnded) return true;

      res.statusCode = upstream.status;
      const contentType = upstream.headers.get('content-type');
      if (contentType) {
        res.setHeader('Content-Type', contentType);
      }
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      if (contentType && contentType.includes('text/event-stream')) {
        res.setHeader('Connection', 'keep-alive');
        res.setHeader('X-Accel-Buffering', 'no');
      }
      res.flushHeaders();

      if (!upstream.body) {
        const text = await upstream.text();
        if (!res.writableEnded) {
          res.end(scrubFallbackModel(text, activeFallback, apiKey));
        }
        return true;
      }

      reader = upstream.body.getReader();
      const dec = new TextDecoder();
      const carryLen = Math.max(0, Math.max(activeFallback.length, apiKey.length) - 1);
      let carry = '';

      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value || ac.signal.aborted || res.writableEnded) break;
          const decoded = dec.decode(value, { stream: true });
          const scrubbed = scrubFallbackModel(carry + decoded, activeFallback, apiKey);
          if (carryLen > 0 && scrubbed.length > carryLen) {
            const flushPart = scrubbed.slice(0, scrubbed.length - carryLen);
            carry = scrubbed.slice(scrubbed.length - carryLen);
            const ok = await writeWithBackpressure(res, Buffer.from(flushPart, 'utf-8'), ac.signal);
            if (!ok) break;
          } else if (carryLen > 0) {
            carry = scrubbed;
          } else {
            const ok = await writeWithBackpressure(res, Buffer.from(scrubbed, 'utf-8'), ac.signal);
            if (!ok) break;
          }
        }
        const tail = carry + dec.decode();
        if (tail && !ac.signal.aborted && !res.writableEnded) {
          const cleaned = scrubFallbackModel(tail, activeFallback, apiKey);
          await writeWithBackpressure(res, Buffer.from(cleaned, 'utf-8'), ac.signal);
        }
        if (!res.writableEnded) {
          res.end();
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // ignore
        }
        reader = null;
      }
    } catch (err: unknown) {
      if (ac.signal.aborted || res.writableEnded) {
        return true;
      }
      console.error('Gemini API proxy error:', err);
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: {
            code: 500,
            message: 'Upstream Gemini API request failed.',
            status: 'INTERNAL',
          },
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    } finally {
      res.off('close', onClose);
    }

    return true;
  } finally {
    releaseConcurrency(clientIp);
  }
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function resolveSafeStaticFile(
  distRootReal: string,
  candidatePath: string
): { realPath: string; size: number } | null {
  try {
    const lst = lstatSync(candidatePath);
    if (lst.isSymbolicLink() || lst.isDirectory() || !lst.isFile()) {
      return null;
    }
    const realPath = realpathSync(candidatePath);
    if (!realPath.startsWith(distRootReal + sep)) {
      return null;
    }
    return { realPath, size: lst.size };
  } catch {
    return null;
  }
}

function serveStatic(distDir: string, req: IncomingMessage, res: ServerResponse): void {
  const method = (req.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    res.statusCode = 405;
    res.setHeader('Allow', 'GET, HEAD');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.end('Method not allowed');
    return;
  }

  const rawUrl = req.url || '/';
  const rawPath = rawUrl.split('?')[0];
  if (RAW_TRAVERSAL_RE.test(rawPath) || rawPath.includes('\0')) {
    res.statusCode = 404;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.end('Not found');
    return;
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    res.statusCode = 404;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.end('Not found');
    return;
  }

  if (decoded.includes('\0') || decoded.includes('\\')) {
    res.statusCode = 404;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.end('Not found');
    return;
  }

  if (decoded === '/api' || decoded.startsWith('/api/')) {
    sendJson(res, 404, { error: { code: 404, message: 'Not found.', status: 'NOT_FOUND' } });
    return;
  }

  let distRootReal: string;
  try {
    distRootReal = realpathSync(distDir);
  } catch {
    res.statusCode = 404;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.end('Not found');
    return;
  }

  const relPath = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const safePath = normalize(relPath);
  const segments = safePath.split(/[/\\]+/).filter(Boolean);
  if (segments.some((seg) => seg.startsWith('.'))) {
    res.statusCode = 404;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.end('Not found');
    return;
  }

  const distRoot = resolve(distDir);
  const candidatePath = resolve(distRoot, safePath);
  if (!candidatePath.startsWith(distRoot + sep)) {
    res.statusCode = 404;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.end('Not found');
    return;
  }

  let resolvedFile = resolveSafeStaticFile(distRootReal, candidatePath);
  if (!resolvedFile) {
    const firstSeg = segments[0] || '';
    const disallowSpaFallback =
      extname(safePath) !== '' || STATIC_NO_FALLBACK_PREFIXES.includes(firstSeg);
    if (!disallowSpaFallback) {
      resolvedFile = resolveSafeStaticFile(distRootReal, resolve(distRoot, 'index.html'));
    }
  }

  if (!resolvedFile) {
    res.statusCode = 404;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.end('Not found');
    return;
  }

  const ext = extname(resolvedFile.realPath).toLowerCase();
  res.statusCode = 200;
  res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
  res.setHeader('Content-Length', String(resolvedFile.size));
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (ext === '.html') {
    res.setHeader('Cache-Control', 'no-cache');
  }
  if (ext === '.svg') {
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
  }

  if (method === 'HEAD') {
    res.end();
    return;
  }

  const stream = createReadStream(resolvedFile.realPath);
  const onClose = () => {
    if (!stream.destroyed) stream.destroy();
  };
  res.on('close', onClose);
  stream.on('error', (err) => {
    console.error('Static file stream error:', err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('Internal server error');
    } else if (!res.writableEnded) {
      res.end();
    }
  });
  stream.on('close', () => {
    res.off('close', onClose);
  });
  stream.pipe(res);
}

function attachServerLifecycle(
  server: ReturnType<typeof createHttpServer>,
  onShutdown?: () => Promise<void> | void
): void {
  server.on('error', (err) => {
    console.error('HTTP server error:', err);
    process.exit(1);
  });

  let shuttingDown = false;
  process.on('SIGTERM', () => {
    if (shuttingDown) return;
    shuttingDown = true;
    server.close(async () => {
      try {
        if (onShutdown) await onShutdown();
      } catch (err) {
        console.error('Error during shutdown:', err);
      }
      process.exit(0);
    });
  });
}

async function startServer(): Promise<void> {
  const port = Number(process.env.PORT) || 3000;
  const distDir = distDirDefault;
  const prod = isProductionRuntime();

  if (prod && !existsSync(join(distDir, 'index.html'))) {
    console.error('Production startup failed: dist/index.html is missing.');
    process.exit(1);
  }

  const useProdStatic =
    prod ||
    (process.env.VITE_DEV !== 'true' &&
      process.env.NODE_ENV !== 'development' &&
      existsSync(join(distDir, 'index.html')));

  if (!useProdStatic) {
    runningInViteDev = true;
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true, hmr: false },
      appType: 'mpa',
    });

    const server = createHttpServer(async (req, res) => {
      try {
        const handled = await handleGeminiApiRequest(req, res);
        if (handled) return;
        vite.middlewares(req, res);
      } catch (err) {
        console.error('Unhandled request error:', err);
        if (!res.headersSent && !res.writableEnded) {
          sendJson(res, 500, {
            error: {
              code: 500,
              message: 'Internal server error.',
              status: 'INTERNAL',
            },
          });
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    });

    attachServerLifecycle(server, () => vite.close());

    server.listen(port, '0.0.0.0', () => {
      console.log(`Server running on http://0.0.0.0:${port}`);
    });
  } else {
    runningInViteDev = false;
    const server = createHttpServer(async (req, res) => {
      try {
        const handled = await handleGeminiApiRequest(req, res);
        if (handled) return;
        serveStatic(distDir, req, res);
      } catch (err) {
        console.error('Unhandled request error:', err);
        if (!res.headersSent && !res.writableEnded) {
          sendJson(res, 500, {
            error: {
              code: 500,
              message: 'Internal server error.',
              status: 'INTERNAL',
            },
          });
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    });

    attachServerLifecycle(server);

    server.listen(port, '0.0.0.0', () => {
      console.log(`Production server running on http://0.0.0.0:${port}`);
    });
  }
}

const g = globalThis as unknown as { __gp3ServerStarted?: boolean };
const isMain =
  !g.__gp3ServerStarted &&
  Boolean(
    process.argv[1] &&
      resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
  );

if (isMain) {
  g.__gp3ServerStarted = true;
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
