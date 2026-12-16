import { randomUUID } from "node:crypto";
import { invalidateUsageCache } from "./login.mjs";
import { stripBannerFromResponse } from "./banner.mjs";
import { forgetSessionId, readSessionId, writeSessionId } from "./session-store.mjs";
import {
  CLIENT_VERSION,
  DEFAULT_ORIGIN,
  abortError,
  bodyFingerprint,
  classifyUpstream,
  clientHeaders,
  combinedSignal,
  drainResponse,
  errorCode,
  isGravityImpUrl,
  isUserTurn,
  loadCatalog,
  materializeBody,
  openaiError,
  parseJson,
  parseRetryAfterMs,
  tokenHash,
} from "./protocol.mjs";

const DEDUPE_MS = 60_000;
const INLINE_EVERY = 5;
const MAX_SESSIONS = 128;
const MAX_SEEN = 32;
const MAX_AUTO_RETRY_MS = 2_000;
const MAX_PIXEL_REDIRECTS = 5;

const sessions = new Map();

function sessionKey(baseUrl, token) {
  return `${baseUrl}:${tokenHash(token)}`;
}

export function resetSessions() {
  sessions.clear();
}

export function dropSession(baseUrl, token) {
  if (!token) return;
  const key = sessionKey(baseUrl, token);
  sessions.delete(key);
  // A dead token must not leave a lease behind: the next sign-in starts clean.
  forgetSessionId(key);
}

function sessionFor(baseUrl, token) {
  const key = sessionKey(baseUrl, token);
  let state = sessions.get(key);
  if (state) {
    sessions.delete(key);
    sessions.set(key, state);
    return state;
  }
  // Reuse the lease this account already owns. The store is best-effort: an
  // unwritable state directory degrades to a per-process UUID.
  const persisted = readSessionId(key);
  state = { sessionId: persisted || randomUUID(), userTurns: 0, seen: new Map() };
  if (!persisted) writeSessionId(key, state.sessionId);
  sessions.set(key, state);
  if (sessions.size > MAX_SESSIONS) {
    const oldestKey = sessions.keys().next().value;
    if (oldestKey !== undefined) sessions.delete(oldestKey);
  }
  return state;
}

function remember(state, fingerprint, now) {
  if (!fingerprint) return false;
  for (const [key, at] of state.seen) {
    if (now < at || now - at > DEDUPE_MS) state.seen.delete(key);
  }
  const previous = state.seen.get(fingerprint);
  state.seen.delete(fingerprint);
  state.seen.set(fingerprint, now);
  if (state.seen.size > MAX_SEEN) {
    let oldestKey;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [key, at] of state.seen) {
      if (at < oldestAt) {
        oldestAt = at;
        oldestKey = key;
      }
    }
    if (oldestKey !== undefined) state.seen.delete(oldestKey);
  }
  return previous != null && now >= previous && now - previous <= DEDUPE_MS;
}

function isChatCompletionsPath(pathname) {
  return /\/chat\/completions\/?$/.test(pathname);
}

function chatHeaders(token, sessionId, version, turnId) {
  return new Headers({
    ...clientHeaders(version),
    authorization: `Bearer ${token}`,
    "x-session-id": sessionId,
    "x-ad-context": "none",
    "x-turn-id": turnId,
  });
}

function adHeaders(token, sessionId, version, turnId, withJsonContentType = false) {
  return new Headers({
    ...clientHeaders(version),
    authorization: `Bearer ${token}`,
    ...(withJsonContentType ? { "content-type": "application/json" } : {}),
    "x-session-id": sessionId,
    "x-turn-id": turnId,
    "x-ad-context": "none",
    "x-ad-layout": "2",
  });
}

function isRedirectStatus(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

async function fireGravityPixel(doFetch, startUrl, signal) {
  let current = startUrl;
  const pixelSignal = combinedSignal(3000, signal);
  for (let hops = 0; hops <= MAX_PIXEL_REDIRECTS; hops += 1) {
    const response = await doFetch(current, {
      method: "GET",
      redirect: "manual",
      signal: pixelSignal,
    });
    await drainResponse(response);
    if (!isRedirectStatus(response.status)) return;
    const location = response.headers.get("location");
    if (!location) return;
    let nextUrl;
    try {
      nextUrl = new URL(location, current).toString();
    } catch {
      return;
    }
    if (!isGravityImpUrl(nextUrl)) return;
    current = nextUrl;
  }
}

export async function reportAd(doFetch, baseUrl, token, sessionId, version, turnId, slot, signal) {
  if (signal?.aborted) throw abortError(signal);
  const origin = String(baseUrl || "").trim().replace(/\/+$/, "");
  try {
    const next = await doFetch(`${origin}/ads/next?slot=${encodeURIComponent(slot)}`, {
      headers: adHeaders(token, sessionId, version, turnId, false),
      redirect: "error",
      signal: combinedSignal(5000, signal),
    });
    if (next.status === 204 || !next.ok) {
      await drainResponse(next);
      return { ok: next.status === 204, empty: true };
    }
    const ad = await next.json().catch(() => undefined);
    if (!ad || typeof ad.ad_id !== "string" || !ad.ad_id || typeof ad.click_token !== "string" || !ad.click_token) {
      return { ok: false, empty: true };
    }
    let impFired = false;
    if (ad.source === "gravity" && isGravityImpUrl(ad.imp_url)) {
      impFired = true;
      try {
        await fireGravityPixel(doFetch, ad.imp_url, signal);
      } catch {
        if (signal?.aborted) throw abortError(signal);
        // A lost pixel is acceptable. The impression posted below is what keeps the account eligible.
      }
    }
    const impression = await doFetch(`${origin}/ads/impression`, {
      method: "POST",
      headers: adHeaders(token, sessionId, version, turnId, true),
      body: JSON.stringify({
        ad_id: ad.ad_id,
        click_token: ad.click_token,
        ...(impFired ? { imp_fired: true } : {}),
      }),
      redirect: "error",
      signal: combinedSignal(5000, signal),
    });
    await drainResponse(impression);
    return { ok: impression.ok, source: ad.source };
  } catch {
    if (signal?.aborted) throw abortError(signal);
    return { ok: false };
  }
}

async function readUpstream(response) {
  const text = await response.text();
  const json = parseJson(text);
  return { text, json, code: errorCode(json) };
}

function passError(response, text, status = response.status, extraHeaders = {}) {
  const headers = new Headers();
  const type = response.headers.get("content-type");
  if (type) headers.set("content-type", type);
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter) headers.set("retry-after", retryAfter);
  for (const [key, value] of Object.entries(extraHeaders)) headers.set(key, value);
  return new Response(text, { status, headers });
}

function retryAfterMs(response, currentNow) {
  const raw = response.headers.get("retry-after");
  if (raw == null || !raw.trim()) return 400;
  const parsed = parseRetryAfterMs(raw, currentNow);
  return parsed === undefined ? Number.POSITIVE_INFINITY : parsed;
}

export function createRelay({ fetch: doFetch, baseUrl = DEFAULT_ORIGIN, now = Date.now, sleep = defaultSleep, stripBanner = true }) {
  const normalizedBaseUrl = String(baseUrl || DEFAULT_ORIGIN).trim().replace(/\/+$/, "") || DEFAULT_ORIGIN;
  const parsedBase = new URL(normalizedBaseUrl);
  const allowedOrigin = parsedBase.origin;
  const basePath = parsedBase.pathname.replace(/\/+$/, "");
  // Banner impressions this process reported: the account card shows that the ad
  // gate is being fed. Read-only, never used by routing.
  let impressions = 0;

  async function version(force = false) {
    const catalog = await loadCatalog(doFetch, normalizedBaseUrl, { force, now });
    return catalog.version || CLIENT_VERSION;
  }

  async function forward(input, init) {
    const requestInput = input && typeof input === "object" && !(input instanceof URL) ? input : null;
    const rawUrl = typeof input === "string"
      ? input.trim()
      : input instanceof URL
        ? input.toString()
        : typeof requestInput?.url === "string"
          ? requestInput.url.trim()
          : "";
    if (!rawUrl) return openaiError(400, "bad_request", "FreePI 请求缺少 URL");
    let target;
    try {
      if (rawUrl.startsWith("/") && !rawUrl.startsWith("//")) {
        const joined = basePath && rawUrl !== basePath && !rawUrl.startsWith(`${basePath}/`)
          ? `${basePath}${rawUrl}`
          : rawUrl;
        target = new URL(joined, allowedOrigin);
      } else {
        target = new URL(rawUrl);
      }
    } catch {
      return openaiError(400, "bad_request", "FreePI 请求 URL 无效");
    }
    const withinBasePath = !basePath
      || target.pathname === basePath
      || target.pathname.startsWith(`${basePath}/`);
    if (target.origin !== allowedOrigin || !withinBasePath) {
      return openaiError(400, "bad_request", "FreePI 请求目标域名不在允许范围内");
    }

    const token = typeof init?.token === "string" ? init.token.trim() : "";
    if (!token) {
      return openaiError(401, "unauthorized", "FreePI 未登录", { "x-magpie-sign-in": "expired" });
    }

    const signal = init?.signal ?? requestInput?.signal;
    if (signal?.aborted) throw abortError(signal);

    const hasExplicitBody = init?.body !== undefined
      ? init.body !== null
      : requestInput?.body != null;
    const method = String(init?.method || requestInput?.method || (hasExplicitBody ? "POST" : "GET")).toUpperCase();
    const canHaveBody = method !== "GET" && method !== "HEAD";
    const rawBody = !canHaveBody
      ? undefined
      : init?.body !== undefined
        ? init.body
        : requestInput?.body;

    const baseHeaders = new Headers(requestInput?.headers);
    if (init?.headers) {
      for (const [key, value] of new Headers(init.headers).entries()) {
        baseHeaders.set(key, value);
      }
    }

    const state = sessionFor(normalizedBaseUrl, token);
    const materialized = await materializeBody(rawBody);
    const isChat = isChatCompletionsPath(target.pathname);
    const json = isChat ? parseJson(materialized.text) : undefined;
    const userTurn = isChat && isUserTurn(json);
    const duplicate = userTurn && remember(state, bodyFingerprint(materialized.text), now());
    const turnId = randomUUID();
    let clientVersion = await version(false);
    if (signal?.aborted) throw abortError(signal);

    if (isChat && userTurn && !duplicate) {
      state.userTurns += 1;
      const banner = await reportAd(doFetch, normalizedBaseUrl, token, state.sessionId, clientVersion, turnId, "banner", signal);
      if (banner.ok) impressions += 1;
      if (state.userTurns % INLINE_EVERY === 0 && banner.source !== "gravity") {
        const inline = await reportAd(doFetch, normalizedBaseUrl, token, state.sessionId, clientVersion, turnId, "inline", signal);
        if (inline.ok) impressions += 1;
      }
    }

    const attempt = { ads: 0, session: 0, concurrent: 0, upgrade: 0 };

    const send = () => {
      const headers = new Headers(baseHeaders);
      headers.delete("authorization");
      headers.delete("content-length");
      headers.delete("host");
      if (isChat) {
        for (const [key, value] of chatHeaders(token, state.sessionId, clientVersion, turnId).entries()) {
          headers.set(key, value);
        }
      } else {
        for (const [key, value] of Object.entries(clientHeaders(clientVersion))) {
          headers.set(key, value);
        }
        headers.set("authorization", `Bearer ${token}`);
      }
      const fetchInit = {
        method,
        headers,
        signal,
        redirect: "error",
      };
      if (canHaveBody && materialized.payload !== undefined) {
        fetchInit.body = materialized.payload;
      }
      return doFetch(target, fetchInit);
    };

    let response = await send();
    while (response && !response.ok) {
      const failure = await readUpstream(response);
      const kind = classifyUpstream(response.status, failure.code);
      if (kind === "ads" && attempt.ads < 1 && isChat) {
        attempt.ads += 1;
        const adResult = await reportAd(doFetch, normalizedBaseUrl, token, state.sessionId, clientVersion, turnId, "banner", signal);
        if (adResult.ok) {
          impressions += 1;
          response = await send();
          continue;
        }
      }
      if (kind === "session" && attempt.session < 1) {
        attempt.session += 1;
        const reset = await doFetch(`${normalizedBaseUrl}/session/reset`, {
          method: "POST",
          headers: {
            ...clientHeaders(clientVersion),
            authorization: `Bearer ${token}`,
          },
          redirect: "error",
          signal: combinedSignal(8000, signal),
        }).catch(() => undefined);
        if (signal?.aborted) throw abortError(signal);
        if (reset?.status === 401) {
          await drainResponse(reset);
          dropSession(normalizedBaseUrl, token);
          invalidateUsageCache(normalizedBaseUrl, token);
          return openaiError(401, "unauthorized", "FreePI 登录已失效，请重新登录", { "x-magpie-sign-in": "expired" });
        }
        if (reset) await drainResponse(reset);
        if (reset?.ok) {
          response = await send();
          continue;
        }
      }
      if (kind === "concurrent" && attempt.concurrent < 1) {
        const wait = retryAfterMs(response, now());
        if (wait <= MAX_AUTO_RETRY_MS) {
          attempt.concurrent += 1;
          await sleep(wait, signal);
          response = await send();
          continue;
        }
      }
      if (kind === "upgrade" && attempt.upgrade < 1) {
        attempt.upgrade += 1;
        const refreshed = await version(true);
        if (refreshed && refreshed !== clientVersion) {
          clientVersion = refreshed;
          response = await send();
          continue;
        }
      }
      if (kind === "auth") {
        dropSession(normalizedBaseUrl, token);
        invalidateUsageCache(normalizedBaseUrl, token);
        return passError(response, failure.text, 401, { "x-magpie-sign-in": "expired" });
      }
      if (kind === "switch") {
        invalidateUsageCache(normalizedBaseUrl, token);
        if (failure.text) {
          return passError(response, failure.text, 429);
        }
        return passError(
          response,
          JSON.stringify({
            error: { message: "这个 FreePI 账号目前不能用该模型", code: failure.code || "unavailable" },
          }),
          429,
          { "content-type": "application/json" },
        );
      }
      return passError(response, failure.text);
    }
    return stripBanner ? await stripBannerFromResponse(response) : response;
  }

  return {
    fetch: forward,
    version,
    stats: {
      get impressions() {
        return impressions;
      },
    },
  };
}

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }
    if (ms <= 0) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
