import {
  CLIENT_VERSION,
  CONSENT_VERSION,
  combinedSignal,
  deviceReport,
  drainResponse,
  errorCode,
  parseRetryAfterMs,
  tokenHash,
  usageFromMe,
} from "./protocol.mjs";

const USAGE_SUCCESS_TTL_MS = 60_000;
const USAGE_ERROR_TTL_MS = 5_000;
const MAX_USAGE_CACHE = 128;

const usageCache = new Map();
const usageInflight = new Map();

function normalizeBaseUrl(baseUrl) {
  return String(baseUrl || "").trim().replace(/\/+$/, "");
}

function usageKey(baseUrl, token) {
  return `${normalizeBaseUrl(baseUrl)}:${tokenHash(token)}`;
}

function setUsageCache(key, entry) {
  usageCache.delete(key);
  usageCache.set(key, entry);
  if (usageCache.size > MAX_USAGE_CACHE) {
    const oldestKey = usageCache.keys().next().value;
    if (oldestKey !== undefined) usageCache.delete(oldestKey);
  }
}

export function resetUsageCache() {
  usageCache.clear();
  usageInflight.clear();
}

export function invalidateUsageCache(baseUrl, token) {
  if (!token) return;
  const key = usageKey(baseUrl, token);
  usageCache.delete(key);
  usageInflight.delete(key);
}

export async function fetchMe(doFetch, baseUrl, token, timeoutMs = 12_000) {
  const origin = normalizeBaseUrl(baseUrl);
  const response = await doFetch(`${origin}/me`, {
    headers: { authorization: `Bearer ${token}` },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (response.status === 401) {
    await drainResponse(response);
    return { expired: true };
  }
  if (!response.ok) {
    await drainResponse(response);
    return { status: response.status };
  }
  const me = await response.json().catch(() => undefined);
  if (!me || typeof me !== "object" || Array.isArray(me)) return { status: response.status };
  return { me };
}

export async function loadUsage(doFetch, baseUrl, token, now = Date.now()) {
  const key = usageKey(baseUrl, token);
  const cached = usageCache.get(key);
  if (cached && now >= cached.at && now - cached.at < cached.ttl) {
    return cached.value;
  }
  const pending = usageInflight.get(key);
  if (pending) return pending;

  const request = (async () => {
    let value;
    let ttl = USAGE_ERROR_TTL_MS;
    try {
      const result = await fetchMe(doFetch, baseUrl, token);
      if (result.expired) {
        value = { signIn: "expired", error: "FreePI 登录已失效，请重新登录", windows: [] };
      } else if (!result.me) {
        value = { error: `FreePI /me 返回 HTTP ${result.status || 0}`, windows: [] };
      } else {
        value = usageFromMe(result.me, now);
        ttl = USAGE_SUCCESS_TTL_MS;
      }
    } catch {
      value = { error: "连不上 FreePI", windows: [] };
    }
    if (usageInflight.get(key) === request) {
      setUsageCache(key, { at: now, ttl, value });
      usageInflight.delete(key);
    }
    return value;
  })();

  usageInflight.set(key, request);
  return request;
}

export async function accountFromToken(doFetch, baseUrl, token) {
  let result;
  try {
    result = await fetchMe(doFetch, baseUrl, token);
  } catch {
    return { type: "failed", error: "连不上 FreePI，无法验证登录状态" };
  }
  if (result.expired) return { type: "failed", error: "FreePI token 已失效，请重新登录" };
  if (!result.me) return { type: "failed", error: `FreePI 没有接受这个 token（HTTP ${result.status || 0}）` };
  const handle = typeof result.me.handle === "string" && result.me.handle.trim()
    ? result.me.handle.trim()
    : undefined;
  const uid = typeof result.me.user_id === "string" && result.me.user_id.trim()
    ? result.me.user_id.trim()
    : undefined;
  return {
    type: "success",
    key: token,
    accountId: handle || uid,
    uid,
    metadata: { handle, source: "token" },
  };
}

async function postJson(doFetch, url, body, { headers = {}, timeoutMs = 15_000, signal } = {}) {
  return doFetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    redirect: "error",
    signal: combinedSignal(timeoutMs, signal),
  });
}

function httpsUrl(value) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed) return "";
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:" || !url.hostname || url.username || url.password) return "";
    return trimmed;
  } catch {
    return "";
  }
}

function defaultLoginSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted || ms <= 0) {
      resolve();
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function startConnect(doFetch, baseUrl, cliVersion) {
  return postJson(doFetch, `${normalizeBaseUrl(baseUrl)}/auth/connect/start`, {
    consent_version: CONSENT_VERSION,
    client: { os: process.platform, cli_version: cliVersion },
  }, { headers: { "x-freepi-signin-exp": "1" } });
}

export async function beginBrowserLogin(
  doFetch,
  baseUrl,
  {
    sleep = defaultLoginSleep,
    now = Date.now,
    clientVersion = CLIENT_VERSION,
    refreshVersion,
  } = {},
) {
  let activeVersion = clientVersion || CLIENT_VERSION;
  let started = await startConnect(doFetch, baseUrl, activeVersion);
  if (started.status === 426 && typeof refreshVersion === "function") {
    await drainResponse(started);
    const refreshed = await refreshVersion().catch(() => "");
    if (refreshed && refreshed !== activeVersion) {
      activeVersion = refreshed;
      started = await startConnect(doFetch, baseUrl, activeVersion);
    }
  }
  if (!started.ok) {
    await drainResponse(started);
    return { type: "failed", error: `FreePI 浏览器登录失败（HTTP ${started.status}）` };
  }
  const connect = await started.json().catch(() => undefined);
  const url = httpsUrl(connect?.connect_url);
  if (!connect?.session_id || !connect?.poll_secret || !url) {
    return { type: "failed", error: "FreePI 没有返回可用的登录链接" };
  }
  const rawInterval = Number(connect.interval);
  const interval = Number.isFinite(rawInterval) && rawInterval > 0
    ? Math.min(Math.max(rawInterval, 1), 60)
    : 5;
  const rawExpires = Number(connect.expires_in);
  const expiresIn = Number.isFinite(rawExpires) && rawExpires > 0
    ? Math.min(rawExpires, 3600)
    : 1800;
  const deadline = now() + expiresIn * 1000;
  const code = typeof connect.confirm_code === "string" && connect.confirm_code.trim()
    ? `确认页面上的代码是 ${connect.confirm_code.trim()}，`
    : "";

  return {
    url,
    instructions: `浏览器会打开 FreePI 登录页。${code}然后用 GitHub、Google 或邮箱登录并点 Connect。`,
    method: "auto",
    async callback(signal) {
      const abortSignal = signal instanceof AbortSignal ? signal : undefined;
      const token = await pollToken(doFetch, baseUrl, connect, interval, deadline, sleep, now, {
        endpoint: "/auth/connect/poll",
        timeoutMs: 120_000,
        signal: abortSignal,
      });
      if (token.type === "failed") return token;
      const account = await accountFromToken(doFetch, baseUrl, token.token);
      if (account.type !== "success") return account;
      return { ...account, metadata: { ...account.metadata, source: "browser" } };
    },
  };
}

async function pollToken(
  doFetch,
  baseUrl,
  device,
  interval,
  deadline,
  sleep,
  now,
  { endpoint = "/auth/connect/poll", timeoutMs = 120_000, signal } = {},
) {
  let transientFailures = 0;
  let pollInterval = interval;
  while (now() < deadline) {
    if (signal?.aborted) {
      return { type: "failed", error: "浏览器登录已取消" };
    }
    const remainingMs = Math.max(0, deadline - now());
    const requestTimeout = Math.min(timeoutMs, Math.max(1000, remainingMs));
    const startedAt = now();
    let response;
    try {
      response = await postJson(doFetch, `${normalizeBaseUrl(baseUrl)}${endpoint}`, {
        session_id: device.session_id,
        ...(device.poll_secret ? { poll_secret: device.poll_secret } : {}),
        ...deviceReport(),
      }, { timeoutMs: requestTimeout, signal });
    } catch {
      if (signal?.aborted) return { type: "failed", error: "浏览器登录已取消" };
      transientFailures += 1;
      if (transientFailures >= 6) return { type: "failed", error: "轮询 FreePI 登录时网络中断" };
      const backoffMs = Math.min(Math.max(pollInterval, 5) * 1000, Math.max(0, deadline - now()));
      await sleep(backoffMs, signal);
      continue;
    }

    const body = await response.json().catch(() => ({}));
    if (
      response.ok
      && typeof body?.token === "string"
      && body.token.trim()
      && body?.status !== "pending"
    ) {
      return { token: body.token.trim() };
    }

    const code = errorCode(body);
    const status = typeof body?.status === "string" ? body.status.trim().toLowerCase() : "";
    if (response.status === 403 && code === "consent_required") {
      return { type: "failed", error: "FreePI 要求先同意使用条款" };
    }
    if ((response.status === 403 && code === "denied") || code === "access_denied" || status === "denied" || status === "rejected") {
      return { type: "failed", error: "登录授权被拒绝" };
    }
    if (status === "cancelled" || status === "canceled") {
      return { type: "failed", error: "浏览器登录已取消" };
    }
    if (response.status === 410 || code === "expired" || code === "expired_token" || status === "expired") {
      return { type: "failed", error: "登录已过期，请重新打开浏览器登录" };
    }

    if (response.status >= 500) {
      transientFailures += 1;
      if (transientFailures >= 6) {
        return { type: "failed", error: `FreePI 登录服务暂时不可用（HTTP ${response.status}）` };
      }
      const backoffMs = Math.min(Math.max(pollInterval, 5) * 1000, Math.max(0, deadline - now()));
      await sleep(backoffMs, signal);
      continue;
    }

    transientFailures = 0;

    if (code === "slow_down") {
      pollInterval = Math.min(pollInterval + 5, 60);
    } else if (
      response.status >= 400
      && response.status < 500
      && response.status !== 408
      && response.status !== 429
      && code !== "authorization_pending"
      && status !== "pending"
    ) {
      return { type: "failed", error: `FreePI 登录状态异常（HTTP ${response.status}）` };
    }

    const elapsedMs = Math.max(0, now() - startedAt);
    const bodyRetrySec = Number(body?.retry_after);
    const headerRetryMs = parseRetryAfterMs(response.headers?.get("retry-after"), now());
    let waitMs;
    if (body?.retry_after === 0 && elapsedMs >= 1000 && !headerRetryMs) {
      waitMs = 250;
    } else {
      const bodyRetryMs = Number.isFinite(bodyRetrySec) && bodyRetrySec > 0 ? bodyRetrySec * 1000 : 0;
      waitMs = Math.max(pollInterval * 1000, bodyRetryMs, headerRetryMs || 0);
    }
    const clampedWait = Math.min(waitMs, Math.max(0, deadline - now()));
    await sleep(clampedWait, signal);
  }
  return { type: "failed", error: "登录已过期，请重新打开浏览器登录" };
}
