import { createHash } from "node:crypto";

export const PROVIDER = "freepi";
export const SDK = "@ai-sdk/openai-compatible";
export const CLIENT_VERSION = "0.6.28";
export const CONSENT_VERSION = "4";
export const OUTPUT_TOKENS = 32_768;
export const DEFAULT_ORIGIN = "https://api.freepi.ai";
export const MAX_CONCURRENCY = 1;
export const ICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 64 64'%3E%3Crect width='64' height='64' rx='14' fill='%23111827'/%3E%3Ctext x='32' y='44' text-anchor='middle' font-size='32' fill='%23f8fafc' font-family='Georgia,serif'%3E%CF%80%3C/text%3E%3C/svg%3E";

const CONTEXT_WINDOW = 420_000;
const UNKNOWN_WINDOW = 262_144;
const CONTEXT_WINDOWS = {
  particle: 420_000,
  "deepseek-v4-flash": 420_000,
  "deepseek-v4-pro": 420_000,
  "glm-5.3-flash": 420_000,
  "hy4-flash": 420_000,
  "ling-3.1-flash": 420_000,
  "solar-mini-4": 420_000,
  fusion: 420_000,
  "ling-3.0-tiny": 262_144,
  "ling-3.0-flash": 262_144,
  "qwen3.5-35b-darkbloom": 262_144,
  "gpt-oss-20b": 131_072,
  "qwen3.7-flash": 185_000,
  "gpt-6.2-astra": 195_000,
  "deepseek-v4.1-flash-1017-ultrafast": 200_000,
  "deepseek-v4.1-flash-600tps": 200_000,
  "abliterated-large-v2": 200_000,
};

const IMAGE_PREFIXES = ["deepseek-v4.1-flash", "glm-5.3-flash", "kimi-k3.1-pro", "mimo-v2.6-flash"];

// Fallback catalog, snapshotted from GET /client-version on 2026-12-10 (32 models).
// `access` mirrors the upstream field: free_unlimited costs nothing, free is metered by
// the daily credit allowance at `usage_x`, premium_only needs purchased credits. The
// three-entry list this replaced left the picker almost empty whenever the catalog
// endpoint was unreachable.
const FALLBACK = [
  { id: "particle", display_name: "Particle-1", access: "free_unlimited" },
  { id: "deepseek-v4.1-flash", display_name: "DeepSeek V4.1 Flash", access: "free_unlimited" },
  { id: "glm-5.3-flash", display_name: "GLM 5.3 Flash", access: "free_unlimited" },
  { id: "savant-1.4", display_name: "Savant 1.4", access: "free_unlimited" },
  { id: "hy4-flash", display_name: "HY4 Flash", access: "free", usage_x: 0.2 },
  { id: "ling-3.0-flash", display_name: "Ling 3.0 Flash", access: "free", usage_x: 0.2 },
  { id: "gpt-oss-20b", display_name: "GPT-OSS 20B", access: "free", usage_x: 0.3 },
  { id: "ling-3.1-flash", display_name: "Ling 3.1 Flash", access: "free", usage_x: 0.4 },
  { id: "solar-mini-4", display_name: "Solar Mini 4", access: "free", usage_x: 0.4 },
  { id: "qwen3.7-flash", display_name: "Qwen 3.7 Flash", access: "free", usage_x: 0.9 },
  { id: "qwen4-35b-a3b", display_name: "Qwen4 35B A3B", access: "premium_only", usage_x: 0.4 },
  { id: "inkling-2-mini", display_name: "Inkling 2 Mini", access: "premium_only", usage_x: 0.7 },
  { id: "mimo-v2.6-flash", display_name: "MiMo V2.6 Flash", access: "premium_only", usage_x: 0.8 },
  { id: "solar-pro-4", display_name: "Solar Pro 4", access: "premium_only", usage_x: 1.2 },
  { id: "deepseek-v4.1-flash-1017-ultrafast", display_name: "DeepSeek V4.1 Flash 1017 Ultrafast", access: "premium_only", usage_x: 1.6 },
  { id: "qwen3.5-35b-darkbloom", display_name: "Qwen3.5 35B Darkbloom", access: "premium_only", usage_x: 2.1 },
  { id: "amazon-ergo-1.0", display_name: "Amazon Ergo 1.0", access: "premium_only", usage_x: 5.8 },
  { id: "deepseek-v4-pro", display_name: "DeepSeek V4 Pro", access: "premium_only", usage_x: 5.9 },
  { id: "ultra-ultra-fast-credits", display_name: "Ultra Ultra Fast Credits", access: "premium_only", usage_x: 8.5 },
  { id: "glm-5.4", display_name: "GLM 5.4", access: "premium_only", usage_x: 12 },
  { id: "gemini-4-hydrogen", display_name: "Gemini 4 Hydrogen", access: "premium_only", usage_x: 14 },
  { id: "gemini-4-carbon", display_name: "Gemini 4 Carbon", access: "premium_only", usage_x: 19 },
  { id: "abliterated-large-flash", display_name: "Abliterated Large Flash", access: "premium_only", usage_x: 20 },
  { id: "deepseek-v4.1-flash-abliterated", display_name: "DeepSeek V4.1 Flash Abliterated", access: "premium_only", usage_x: 20 },
  { id: "gemma-4-uncensored", display_name: "Gemma 4 Uncensored", access: "premium_only", usage_x: 20 },
  { id: "glm-4.7-flash-heretic", display_name: "GLM 4.7 Flash Heretic", access: "premium_only", usage_x: 20 },
  { id: "uncensored-1.2", display_name: "Uncensored 1.2", access: "premium_only", usage_x: 20 },
  { id: "kimi-k3.1-pro", display_name: "Kimi K3.1 Pro", access: "premium_only", usage_x: 22 },
  { id: "gemini-4-neon", display_name: "Gemini 4 Neon", access: "premium_only", usage_x: 29 },
  { id: "qwen3.6-plus-uncensored", display_name: "Qwen 3.6 Plus Uncensored", access: "premium_only", usage_x: 37 },
  { id: "gpt-6.2-astra", display_name: "GPT-6.2 Astra", access: "premium_only", usage_x: 51 },
  { id: "abliterated-large-v2", display_name: "Abliterated Large V2", access: "premium_only", usage_x: 60 },
];

const CATALOG_TTL_MS = 600_000;
const CATALOG_RETRY_MS = 30_000;
const MAX_CATALOG_ORIGINS = 16;

const utf8Decoder = new TextDecoder();
const utf8Encoder = new TextEncoder();

function normalizeOrigin(raw) {
  const value = raw instanceof URL ? raw.toString() : raw;
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    if (url.username || url.password || url.search || url.hash) return "";
    const path = url.pathname.replace(/\/+$/, "").replace(/\/v1$/i, "").replace(/\/+$/, "");
    return `${url.origin}${path}`;
  } catch {
    return "";
  }
}

export function originOf(options, env = process.env) {
  return normalizeOrigin(options?.baseUrl)
    || normalizeOrigin(env?.FREEPI_BASE_URL)
    || DEFAULT_ORIGIN;
}

export function resolveToken(auth) {
  if (typeof auth?.key === "string" && auth.key.trim()) return auth.key.trim();
  if (typeof auth?.access === "string" && auth.access.trim()) return auth.access.trim();
  return "";
}

export function contextWindowFor(modelId) {
  const normalized = String(modelId || "").trim();
  const id = normalized.slice(normalized.lastIndexOf("/") + 1);
  if (Object.prototype.hasOwnProperty.call(CONTEXT_WINDOWS, id)) return CONTEXT_WINDOWS[id];
  if (id.startsWith("deepseek-v4.1-flash") || id.startsWith("deepseek-v4-flash")) return CONTEXT_WINDOW;
  return UNKNOWN_WINDOW;
}

export function supportsImage(modelId) {
  const raw = String(modelId || "").trim();
  if (!raw) return false;
  const slash = raw.lastIndexOf("/");
  const base = slash >= 0 ? raw.slice(slash + 1) : raw;
  const candidates = base === raw ? [raw] : [raw, base];
  return candidates.some((id) =>
    IMAGE_PREFIXES.some((prefix) => id === prefix || id.startsWith(`${prefix}-`) || id.startsWith(`${prefix}/`)),
  );
}

export function parseRate(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string" && value.trim()) {
    const rate = Number(value);
    if (Number.isFinite(rate) && rate > 0) return rate;
  }
  return undefined;
}

function positiveInt(value) {
  const parsed = parseFiniteNumber(value);
  return parsed !== undefined && parsed > 0 ? Math.floor(parsed) : undefined;
}

function explicitImageSupport(entry) {
  if (typeof entry.vision === "boolean") return entry.vision;
  if (typeof entry.supports_images === "boolean") return entry.supports_images;
  if (typeof entry.image === "boolean") return entry.image;
  if (Array.isArray(entry.modalities?.input)) {
    return entry.modalities.input.includes("image");
  }
  return undefined;
}

function displayName(entry) {
  const base = (typeof entry.display_name === "string" && entry.display_name.trim()) || entry.id.trim();
  const bits = [base];
  if (typeof entry.note === "string" && entry.note.trim()) bits.push(entry.note.trim());
  const rate = parseRate(entry.usage_x);
  if (rate) bits.push(`${rate}x`);
  return bits.join(" · ");
}

export function normalizeCatalog(json) {
  const list = Array.isArray(json?.models) ? json.models : [];
  const models = [];
  const seen = new Set();
  for (const entry of list) {
    if (!entry || typeof entry.id !== "string" || !entry.id.trim()) continue;
    if (entry.unavailable === true) continue;
    const id = entry.id.trim();
    if (seen.has(id)) continue;
    seen.add(id);
    const context = positiveInt(entry.context_window) || positiveInt(entry.context_length) || contextWindowFor(id);
    const maxOutput = positiveInt(entry.max_output_tokens) || OUTPUT_TOKENS;
    const image = explicitImageSupport(entry) ?? supportsImage(id);
    models.push({
      id,
      name: displayName(entry),
      context,
      output: Math.min(maxOutput, context),
      image,
      free: entry.free === true || entry.access === "free_unlimited",
      rate: parseRate(entry.usage_x),
    });
  }
  return models;
}

export function fallbackEntries() {
  return normalizeCatalog({ models: FALLBACK });
}

export function configModels(entries) {
  return Object.fromEntries(entries.map((model) => [model.id, {
    name: model.name,
    limit: { context: model.context, output: model.output },
    reasoning: true,
    tool_call: true,
    modalities: { input: model.image ? ["text", "image"] : ["text"], output: ["text"] },
    cost: { input: 0, output: 0 },
    ...(model.free ? { free: true } : {}),
    ...(model.rate ? { rate: model.rate } : {}),
  }]));
}

function isPlainObject(value) {
  return value != null && typeof value === "object" && !Array.isArray(value);
}

function isUnsafeKey(key) {
  return key === "__proto__" || key === "constructor" || key === "prototype";
}

export function mergeModel(base, override) {
  if (!isPlainObject(override)) return base;
  if (!isPlainObject(base)) return cloneValue(override);
  const merged = cloneValue(base);
  for (const [key, value] of Object.entries(override)) {
    if (isUnsafeKey(key) || value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(merged[key])) {
      merged[key] = mergeModel(merged[key], value);
    } else {
      merged[key] = cloneValue(value);
    }
  }
  if (
    isPlainObject(merged.limit)
    && typeof merged.limit.context === "number"
    && typeof merged.limit.output === "number"
    && merged.limit.context > 0
    && override.limit?.output === undefined
    && merged.limit.output > merged.limit.context
  ) {
    merged.limit.output = merged.limit.context;
  }
  return merged;
}

function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue);
  if (!isPlainObject(value)) return value;
  const copy = {};
  for (const [key, item] of Object.entries(value)) {
    if (isUnsafeKey(key)) continue;
    copy[key] = cloneValue(item);
  }
  return copy;
}

export function toProviderOverride(override) {
  if (!isPlainObject(override)) return undefined;
  const result = cloneValue(override);
  const caps = isPlainObject(result.capabilities) ? { ...result.capabilities } : {};
  let hasCapOverride = isPlainObject(result.capabilities);

  if (typeof result.reasoning === "boolean" && caps.reasoning === undefined) {
    caps.reasoning = result.reasoning;
    hasCapOverride = true;
  }
  if (typeof result.tool_call === "boolean" && caps.toolcall === undefined) {
    caps.toolcall = result.tool_call;
    hasCapOverride = true;
  }
  if (Array.isArray(result.modalities?.input)) {
    const hasImage = result.modalities.input.includes("image");
    const hasText = result.modalities.input.includes("text");
    caps.input = {
      text: hasText,
      image: hasImage,
      ...(isPlainObject(caps.input) ? caps.input : {}),
    };
    if (caps.attachment === undefined) caps.attachment = hasImage;
    hasCapOverride = true;
  }
  if (Array.isArray(result.modalities?.output)) {
    caps.output = {
      text: result.modalities.output.includes("text"),
      ...(isPlainObject(caps.output) ? caps.output : {}),
    };
    hasCapOverride = true;
  }
  if (hasCapOverride) {
    result.capabilities = caps;
  }
  return result;
}

function toProviderModel(model, api) {
  return {
    id: model.id,
    name: model.name,
    api: { id: model.id, url: api, npm: SDK },
    limit: { context: model.context, output: model.output },
    capabilities: {
      input: { text: true, image: model.image },
      output: { text: true },
      attachment: model.image,
      reasoning: true,
      toolcall: true,
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    tool_call: true,
    ...(model.free ? { free: true } : {}),
    ...(model.rate ? { rate: model.rate } : {}),
  };
}

export function defaultProviderModel(id, api) {
  const context = contextWindowFor(id);
  return toProviderModel({
    id,
    name: id,
    context,
    output: Math.min(OUTPUT_TOKENS, context),
    image: supportsImage(id),
    free: false,
    rate: undefined,
  }, api);
}

export function providerModels(entries, api) {
  return Object.fromEntries(entries.map((model) => [model.id, toProviderModel(model, api)]));
}

export function pickVersion(json) {
  const latest = semver(json?.latest);
  const min = semver(json?.min);
  if (latest && (!min || compareSemver(latest, min) >= 0)) return latest;
  if (min) return min;
  return "";
}

function semver(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return /^\d+\.\d+\.\d+$/.test(trimmed) ? trimmed : "";
}

function compareSemver(left, right) {
  const a = left.split(".").map(Number);
  const b = right.split(".").map(Number);
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

const catalogCache = new Map();

export function resetCatalogCache() {
  catalogCache.clear();
}

function catalogSlot(baseUrl) {
  const key = String(baseUrl || DEFAULT_ORIGIN).trim().replace(/\/+$/, "") || DEFAULT_ORIGIN;
  let slot = catalogCache.get(key);
  if (!slot) {
    if (catalogCache.size >= MAX_CATALOG_ORIGINS) {
      const oldestKey = catalogCache.keys().next().value;
      if (oldestKey !== undefined) catalogCache.delete(oldestKey);
    }
    slot = { at: 0, failedAt: 0, version: CLIENT_VERSION, entries: null, inflight: null };
    catalogCache.set(key, slot);
  }
  return slot;
}

export async function loadCatalog(doFetch, baseUrl, { force = false, now = Date.now, timeoutMs = 8000 } = {}) {
  const origin = String(baseUrl || DEFAULT_ORIGIN).trim().replace(/\/+$/, "") || DEFAULT_ORIGIN;
  const slot = catalogSlot(origin);
  const nowMs = now();
  if (!force && slot.entries && nowMs >= slot.at && nowMs - slot.at < CATALOG_TTL_MS) {
    return { version: slot.version, entries: [...slot.entries], live: true };
  }
  if (!force && slot.failedAt && nowMs >= slot.failedAt && nowMs - slot.failedAt < CATALOG_RETRY_MS) {
    return {
      version: slot.version,
      entries: slot.entries ? [...slot.entries] : fallbackEntries(),
      live: false,
    };
  }
  if (!force && slot.inflight) {
    const shared = await slot.inflight;
    return { ...shared, entries: [...shared.entries] };
  }
  const request = (async () => {
    try {
      const res = await doFetch(`${origin}/client-version`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        await drainResponse(res);
        throw new Error(`HTTP ${res.status}`);
      }
      const json = await res.json();
      const nextVersion = pickVersion(json);
      if (nextVersion) slot.version = nextVersion;
      const entries = normalizeCatalog(json);
      if (entries.length === 0) throw new Error("empty catalog");
      slot.entries = entries;
      slot.at = now();
      slot.failedAt = 0;
      return { version: slot.version, entries: [...entries], live: true };
    } catch {
      slot.failedAt = now();
      if (slot.entries) {
        return { version: slot.version, entries: [...slot.entries], live: false };
      }
      return { version: slot.version || CLIENT_VERSION, entries: fallbackEntries(), live: false };
    } finally {
      if (slot.inflight === request) slot.inflight = null;
    }
  })();
  if (!force) slot.inflight = request;
  const result = await request;
  return { ...result, entries: [...result.entries] };
}

export function clientHeaders(version) {
  const headers = {
    "x-client-version": version || CLIENT_VERSION,
    "x-client-os": process.platform,
    "x-client-arch": process.arch,
  };
  try {
    const info = Intl.DateTimeFormat().resolvedOptions();
    if (info.timeZone) headers["x-client-timezone"] = info.timeZone;
    if (info.locale) headers["x-client-locale"] = info.locale;
  } catch {
    // Locale is optional identity, not required for the completion itself.
  }
  return headers;
}

export function deviceReport() {
  try {
    const info = Intl.DateTimeFormat().resolvedOptions();
    return {
      ...(info.timeZone ? { timezone: info.timeZone } : {}),
      ...(info.locale ? { locale: info.locale } : {}),
    };
  } catch {
    return {};
  }
}

export async function materializeBody(body) {
  if (body == null) return { text: "" };
  if (typeof body === "string") return { text: body, payload: body };
  if (body instanceof URLSearchParams) {
    const text = body.toString();
    return { text, payload: text };
  }
  if (body instanceof Uint8Array) {
    return { text: utf8Decoder.decode(body), payload: body };
  }
  if (ArrayBuffer.isView(body)) {
    const bytes = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    return { text: utf8Decoder.decode(bytes), payload: bytes };
  }
  if (body instanceof ArrayBuffer) {
    const bytes = new Uint8Array(body);
    return { text: utf8Decoder.decode(bytes), payload: bytes };
  }
  if (typeof body.getReader === "function") {
    const bytes = new Uint8Array(await new Response(body).arrayBuffer());
    return { text: utf8Decoder.decode(bytes), payload: bytes };
  }
  if (typeof body.arrayBuffer === "function") {
    const bytes = new Uint8Array(await body.arrayBuffer());
    return { text: utf8Decoder.decode(bytes), payload: bytes };
  }
  if (typeof body[Symbol.asyncIterator] === "function") {
    const chunks = [];
    let total = 0;
    for await (const chunk of body) {
      const bytes = typeof chunk === "string"
        ? utf8Encoder.encode(chunk)
        : chunk instanceof Uint8Array
          ? chunk
          : ArrayBuffer.isView(chunk)
            ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : chunk instanceof ArrayBuffer
              ? new Uint8Array(chunk)
              : utf8Encoder.encode(String(chunk));
      chunks.push(bytes);
      total += bytes.byteLength;
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { text: utf8Decoder.decode(merged), payload: merged };
  }
  return { text: "", payload: body };
}

export function parseJson(text) {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function isUserTurn(json) {
  const messages = json?.messages;
  if (!Array.isArray(messages) || messages.length === 0) return false;
  return messages[messages.length - 1]?.role === "user";
}

export function bodyFingerprint(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function errorCode(json) {
  if (!json || typeof json !== "object") return "";
  const code = json.code
    || json.error?.code
    || json.error?.type
    || (typeof json.error === "string" ? json.error : "");
  return typeof code === "string" ? code : "";
}

export function classifyUpstream(status, code) {
  if (status === 401) return "auth";
  if (code === "ads_required") return "ads";
  if (status === 409 || code === "concurrent_session") return "session";
  if (status === 426 || code === "upgrade_required") return "upgrade";
  if (status === 403 && ["model_requires_credits", "premium_allowance", "reward_required"].includes(code)) {
    return "switch";
  }
  if (status === 402) return "switch";
  if (status === 429) return "concurrent";
  return "pass";
}

export function parseRetryAfterMs(raw, now = Date.now()) {
  if (typeof raw === "number") {
    return Number.isFinite(raw) && raw >= 0 ? Math.round(raw * 1000) : undefined;
  }
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined;
  }
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - now);
  }
  return undefined;
}

export function isGravityImpUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return false;
  try {
    const url = new URL(raw.trim());
    return url.protocol === "https:"
      && !url.username
      && !url.password
      && /(^|\.)trygravity\.(ai|com)$/i.test(url.hostname);
  } catch {
    return false;
  }
}

export function nextUtcMidnight(now = Date.now()) {
  const date = new Date(now);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1)).toISOString();
}

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function usageFromMe(me, now = Date.now()) {
  if (!me || typeof me !== "object" || Array.isArray(me)) return { windows: [] };
  const credits = creditWindow(me, now);
  const window = credits || usdWindow(me, now);
  return {
    plan: nonEmptyString(me.tier),
    user: nonEmptyString(me.handle),
    windows: window ? [window] : [],
  };
}

function creditWindow(me, now) {
  return quotaWindow("今日额度", me.allowance_credits, me.remaining_credits_today, "积分", me.refill_at, now);
}

function usdWindow(me, now) {
  return quotaWindow("今日额度", me.cap_usd_today, me.remaining_usd_today, "USD", me.refill_at, now);
}

function quotaWindow(name, rawCap, rawRemaining, unit, refillAt, now) {
  const cap = parseFiniteNumber(rawCap);
  const remaining = parseFiniteNumber(rawRemaining);
  if (cap === undefined || remaining === undefined || cap <= 0) return;
  const limit = cap;
  const left = Math.max(0, Math.min(cap, remaining));
  const rawAmount = Math.max(0, limit - left);
  const amount = Math.round(rawAmount * 100) / 100;
  const shownLeft = unit === "USD" ? left.toFixed(2) : String(Math.round(left));
  const shownLimit = unit === "USD" ? limit.toFixed(2) : String(Math.round(limit));
  return {
    name,
    amount,
    limit,
    unit,
    span: 86_400,
    resetsAt: validTime(refillAt) || nextUtcMidnight(now),
    display: `${shownLeft} / ${shownLimit} ${unit === "积分" ? "积分" : "USD"}`,
  };
}

function parseFiniteNumber(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function validTime(value) {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  if (typeof value !== "string" || !value.trim()) return "";
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : "";
}

export function jsonResponse(status, payload, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function openaiError(status, code, message, headers = {}) {
  return jsonResponse(status, { error: { message, type: code, code } }, headers);
}

export function tokenHash(token) {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

export function abortError(signal) {
  if (signal?.reason instanceof Error) return signal.reason;
  const message = typeof signal?.reason === "string" && signal.reason
    ? signal.reason
    : "The operation was aborted.";
  return new DOMException(message, "AbortError");
}

export function combinedSignal(timeoutMs, signal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([timeout, signal]);
  return signal;
}

export async function drainResponse(response) {
  try {
    await response?.body?.cancel();
  } catch {
    // Ignore cancel errors on already-consumed or closed bodies.
  }
}
