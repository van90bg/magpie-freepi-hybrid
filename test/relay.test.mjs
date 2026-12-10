import "../scripts/testenv.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { loadUsage, resetUsageCache } from "../lib/login.mjs";
import { resetCatalogCache } from "../lib/protocol.mjs";
import { createRelay, reportAd, resetSessions } from "../lib/relay.mjs";

function jsonResponse(status, payload, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function catalogResponse(latest = "0.6.28") {
  return jsonResponse(200, {
    latest,
    min: "0.6.28",
    models: [{ id: "particle", display_name: "Particle-1", free: true }],
  });
}

test("chat forwards the stream and attaches FreePI headers", async () => {
  resetSessions();
  resetCatalogCache();
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/client-version")) return catalogResponse();
    if (String(url).includes("/ads/next")) return new Response(null, { status: 204 });
    return new Response("data: hi\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const relay = createRelay({ fetch, baseUrl: "https://api.freepi.ai" });
  const response = await relay.fetch("https://api.freepi.ai/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer wrong", "content-type": "application/json" },
    body: JSON.stringify({ model: "particle", messages: [{ role: "user", content: "hi" }] }),
    token: "local-token",
  });
  assert.equal(await response.text(), "data: hi\n\n");
  const chat = calls.find((call) => String(call.url).endsWith("/chat/completions"));
  const headers = new Headers(chat.init.headers);
  assert.equal(headers.get("authorization"), "Bearer local-token");
  assert.equal(headers.get("x-client-version"), "0.6.28");
  assert.equal(headers.get("x-client-os"), process.platform);
  assert.equal(headers.get("x-ad-context"), "none");
  assert.ok(headers.get("x-session-id"));
  assert.ok(headers.get("x-turn-id"));
  assert.equal(calls.filter((call) => String(call.url).includes("/ads/next")).length, 1);
});

test("relay blocks cross-origin and protocol-relative URLs to prevent token leakage", async () => {
  resetSessions();
  resetCatalogCache();
  let fetched = 0;
  const relay = createRelay({
    fetch: async () => {
      fetched += 1;
      return new Response("ok", { status: 200 });
    },
    baseUrl: "https://api.freepi.ai",
  });

  const external = await relay.fetch("https://evil.example/v1/chat/completions", {
    method: "POST",
    body: "{}",
    token: "secret-token",
  });
  assert.equal(external.status, 400);

  const protoRel = await relay.fetch("//evil.example/v1/chat/completions", {
    method: "POST",
    body: "{}",
    token: "secret-token",
  });
  assert.equal(protoRel.status, 400);
  assert.equal(fetched, 0);

  // Subpath baseUrl enforces path containment and preserves subpath for relative URLs
  const subpathSeen = [];
  const subpathRelay = createRelay({
    fetch: async (url) => {
      subpathSeen.push(String(url));
      if (String(url).endsWith("/client-version")) return catalogResponse();
      return jsonResponse(200, { ok: true });
    },
    baseUrl: "https://proxy.example/freepi",
  });
  const sibling = await subpathRelay.fetch("https://proxy.example/other/steal", {
    method: "GET",
    token: "secret-token",
  });
  assert.equal(sibling.status, 400);
  const relOk = await subpathRelay.fetch("/v1/models", { token: "secret-token" });
  assert.equal(relOk.status, 200);
  assert.ok(subpathSeen.includes("https://proxy.example/freepi/v1/models"));
});

test("relay preserves Request object properties and uses GET for bodyless requests", async () => {
  resetSessions();
  resetCatalogCache();
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    if (String(url).endsWith("/client-version")) return catalogResponse();
    if (String(url).includes("/ads/next")) return new Response(null, { status: 204 });
    return jsonResponse(200, { ok: true });
  };
  const relay = createRelay({ fetch, baseUrl: "https://api.freepi.ai" });

  // Bodyless relative GET request
  const modelsRes = await relay.fetch("/v1/models", { token: "tok" });
  assert.equal(modelsRes.status, 200);
  const modelsCall = calls.find((call) => call.url === "https://api.freepi.ai/v1/models");
  assert.equal(modelsCall.init.method, "GET");
  assert.equal("body" in modelsCall.init, false);

  // Request object with headers and body
  const req = new Request("https://api.freepi.ai/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", "x-custom": "yes" },
    body: JSON.stringify({ messages: [{ role: "user", content: "from request" }] }),
  });
  const chatRes = await relay.fetch(req, { token: "tok" });
  assert.equal(chatRes.status, 200);
  const chatCall = calls.find((call) => call.url.endsWith("/chat/completions"));
  assert.equal(chatCall.init.method, "POST");
  assert.equal(new Headers(chatCall.init.headers).get("x-custom"), "yes");
  assert.equal(new Headers(chatCall.init.headers).get("content-type"), "application/json");
});

test("a repeated body does not report a second impression", async () => {
  resetSessions();
  resetCatalogCache();
  let ads = 0;
  const fetch = async (url) => {
    if (String(url).endsWith("/client-version")) return catalogResponse();
    if (String(url).includes("/ads/next")) {
      ads += 1;
      return new Response(null, { status: 204 });
    }
    return new Response("ok", { status: 200 });
  };
  const relay = createRelay({ fetch, baseUrl: "https://api.freepi.ai", now: () => 1_000 });
  const init = {
    method: "POST",
    body: JSON.stringify({ messages: [{ role: "user", content: "same" }] }),
    token: "local-token",
  };
  await relay.fetch("https://api.freepi.ai/v1/chat/completions", init);
  await relay.fetch("https://api.freepi.ai/v1/chat/completions", init);
  assert.equal(ads, 1);
});

test("every 5th user turn reports an inline ad unless banner was gravity", async () => {
  resetSessions();
  resetCatalogCache();
  const slots = [];
  const fetch = async (url) => {
    const target = String(url);
    if (target.endsWith("/client-version")) return catalogResponse();
    if (target.includes("/ads/next")) {
      slots.push(new URL(target).searchParams.get("slot"));
      return jsonResponse(200, { ad_id: "a1", click_token: "c1", source: "own" });
    }
    if (target.endsWith("/ads/impression")) return jsonResponse(200, { ok: true });
    return new Response("ok", { status: 200 });
  };
  const relay = createRelay({ fetch, baseUrl: "https://api.freepi.ai", now: () => 1_000 });
  for (let i = 1; i <= 5; i += 1) {
    await relay.fetch("https://api.freepi.ai/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ messages: [{ role: "user", content: `turn-${i}` }] }),
      token: "local-token",
    });
  }
  assert.deepEqual(slots, ["banner", "banner", "banner", "banner", "banner", "inline"]);
});

test("ads_required reports an impression and retries once, but skips retry if ad reporting fails", async () => {
  resetSessions();
  resetCatalogCache();
  let chats = 0;
  let impressions = 0;
  const fetch = async (url, init) => {
    const target = String(url);
    if (target.endsWith("/client-version")) return catalogResponse();
    if (target.includes("/ads/next")) {
      return jsonResponse(200, { ad_id: "ad-1", click_token: "click-1", source: "own" });
    }
    if (target.endsWith("/ads/impression")) {
      impressions += 1;
      assert.deepEqual(JSON.parse(init.body), { ad_id: "ad-1", click_token: "click-1" });
      return jsonResponse(200, { ok: true });
    }
    chats += 1;
    if (chats === 1) return jsonResponse(403, { error: { code: "ads_required", message: "watch an ad" } });
    return new Response("data: ok\n\n", { status: 200 });
  };
  const relay = createRelay({ fetch, baseUrl: "https://api.freepi.ai" });
  const response = await relay.fetch("https://api.freepi.ai/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ messages: [{ role: "tool", content: "result" }] }),
    token: "local-token",
  });
  assert.equal(response.status, 200);
  assert.equal(chats, 2);
  assert.equal(impressions, 1);

  // When /ads/impression returns 500, do not waste a chat retry
  let failedChats = 0;
  const failingRelay = createRelay({
    fetch: async (url) => {
      const target = String(url);
      if (target.endsWith("/client-version")) return catalogResponse();
      if (target.includes("/ads/next")) return jsonResponse(200, { ad_id: "ad-1", click_token: "click-1" });
      if (target.endsWith("/ads/impression")) return jsonResponse(500, { error: "down" });
      failedChats += 1;
      return jsonResponse(403, { error: { code: "ads_required" } });
    },
    baseUrl: "https://api.freepi.ai",
  });
  const failedRes = await failingRelay.fetch("https://api.freepi.ai/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ messages: [{ role: "tool", content: "result" }] }),
    token: "local-token-2",
  });
  assert.equal(failedRes.status, 403);
  assert.equal(failedChats, 1);
});

test("concurrent_session resets the lease and retries", async () => {
  resetSessions();
  resetCatalogCache();
  const calls = [];
  let chats = 0;
  const fetch = async (url) => {
    const target = String(url);
    calls.push(target);
    if (target.endsWith("/client-version")) return catalogResponse();
    if (target.endsWith("/session/reset")) return jsonResponse(200, { ok: true });
    chats += 1;
    if (chats === 1) return jsonResponse(409, { error: { code: "concurrent_session", message: "busy" } });
    return new Response("ok", { status: 200 });
  };
  const relay = createRelay({ fetch, baseUrl: "https://api.freepi.ai" });
  const response = await relay.fetch("https://api.freepi.ai/v1/chat/completions", {
    method: "POST",
    body: JSON.stringify({ messages: [{ role: "assistant", content: "continue" }] }),
    token: "local-token",
  });
  assert.equal(response.status, 200);
  assert.ok(calls.includes("https://api.freepi.ai/session/reset"));
});

test("429 respects Retry-After seconds, preserves Retry-After header, and retries only short waits", async () => {
  resetSessions();
  resetCatalogCache();
  const sleeps = [];
  let longAttempts = 0;
  const longRelay = createRelay({
    fetch: async (url) => {
      if (String(url).endsWith("/client-version")) return catalogResponse();
      longAttempts += 1;
      return jsonResponse(429, { error: { code: "rate_limited" } }, { "retry-after": "60" });
    },
    baseUrl: "https://api.freepi.ai",
    sleep: async (ms) => { sleeps.push(ms); },
  });
  const longRes = await longRelay.fetch("https://api.freepi.ai/v1/chat/completions", {
    method: "POST",
    body: "{}",
    token: "tok-long",
  });
  assert.equal(longRes.status, 429);
  assert.equal(longRes.headers.get("retry-after"), "60");
  assert.equal(longAttempts, 1);
  assert.deepEqual(sleeps, []);

  let shortAttempts = 0;
  const shortRelay = createRelay({
    fetch: async (url) => {
      if (String(url).endsWith("/client-version")) return catalogResponse();
      shortAttempts += 1;
      if (shortAttempts === 1) return jsonResponse(429, { error: { code: "concurrent" } }, { "retry-after": "1" });
      return new Response("ok", { status: 200 });
    },
    baseUrl: "https://api.freepi.ai",
    sleep: async (ms) => { sleeps.push(ms); },
  });
  const shortRes = await shortRelay.fetch("https://api.freepi.ai/v1/chat/completions", {
    method: "POST",
    body: "{}",
    token: "tok-short",
  });
  assert.equal(shortRes.status, 200);
  assert.equal(shortAttempts, 2);
  assert.deepEqual(sleeps, [1_000]);
});

test("426 upgrade_required refreshes version and retries only when version actually changes", async () => {
  resetSessions();
  resetCatalogCache();
  let versionCalls = 0;
  const sentVersions = [];
  const fetch = async (url, init) => {
    const target = String(url);
    if (target.endsWith("/client-version")) {
      versionCalls += 1;
      return catalogResponse(versionCalls === 1 ? "0.6.28" : "0.6.31");
    }
    const ver = new Headers(init.headers).get("x-client-version");
    sentVersions.push(ver);
    if (ver === "0.6.28") return jsonResponse(426, { code: "upgrade_required" });
    return new Response("upgraded", { status: 200 });
  };
  const relay = createRelay({ fetch, baseUrl: "https://api.freepi.ai" });
  const response = await relay.fetch("https://api.freepi.ai/v1/chat/completions", {
    method: "POST",
    body: "{}",
    token: "tok-upgrade",
  });
  assert.equal(response.status, 200);
  assert.deepEqual(sentVersions, ["0.6.28", "0.6.31"]);

  // Does not retry when refreshed version is unchanged
  resetCatalogCache();
  let unchangedCalls = 0;
  const unchangedRelay = createRelay({
    fetch: async (url) => {
      if (String(url).endsWith("/client-version")) return catalogResponse("0.6.28");
      unchangedCalls += 1;
      return jsonResponse(426, { code: "upgrade_required" });
    },
    baseUrl: "https://api.freepi.ai",
  });
  const unchangedRes = await unchangedRelay.fetch("https://api.freepi.ai/v1/chat/completions", {
    method: "POST",
    body: "{}",
    token: "tok-upgrade-same",
  });
  assert.equal(unchangedRes.status, 426);
  assert.equal(unchangedCalls, 1);
});

test("model_requires_credits becomes 429, sets JSON content-type on empty body, and invalidates usage cache", async () => {
  resetSessions();
  resetCatalogCache();
  resetUsageCache();
  let meCalls = 0;
  const fetch = async (url) => {
    const target = String(url);
    if (target.endsWith("/client-version")) return catalogResponse();
    if (target.endsWith("/me")) {
      meCalls += 1;
      return jsonResponse(200, { handle: "ada", allowance_credits: 100, remaining_credits_today: 50 });
    }
    return new Response("", { status: 402 });
  };
  await loadUsage(fetch, "https://api.freepi.ai", "local-token", 1_000);
  assert.equal(meCalls, 1);

  const relay = createRelay({ fetch, baseUrl: "https://api.freepi.ai" });
  const response = await relay.fetch("https://api.freepi.ai/v1/chat/completions", {
    method: "POST",
    body: "{}",
    token: "local-token",
  });
  assert.equal(response.status, 429);
  assert.equal(response.headers.get("x-magpie-sign-in"), null);
  assert.equal(response.headers.get("content-type"), "application/json");
  const body = await response.json();
  assert.equal(body.error.code, "unavailable");

  // Usage cache was invalidated on 402/switch
  await loadUsage(fetch, "https://api.freepi.ai", "local-token", 2_000);
  assert.equal(meCalls, 2);
});

test("401 invalidates usage cache and sets x-magpie-sign-in expired", async () => {
  resetSessions();
  resetCatalogCache();
  resetUsageCache();
  let meCalls = 0;
  const fetch = async (url) => {
    const target = String(url);
    if (target.endsWith("/client-version")) return catalogResponse();
    if (target.endsWith("/me")) {
      meCalls += 1;
      return jsonResponse(200, { handle: "ada", allowance_credits: 100, remaining_credits_today: 50 });
    }
    return jsonResponse(401, { error: { code: "unauthorized" } });
  };
  await loadUsage(fetch, "https://api.freepi.ai", "expired-tok", 1_000);
  assert.equal(meCalls, 1);

  const relay = createRelay({ fetch, baseUrl: "https://api.freepi.ai" });
  const res = await relay.fetch("https://api.freepi.ai/v1/chat/completions", {
    method: "POST",
    body: "{}",
    token: "expired-tok",
  });
  assert.equal(res.status, 401);
  assert.equal(res.headers.get("x-magpie-sign-in"), "expired");

  await loadUsage(fetch, "https://api.freepi.ai", "expired-tok", 2_000);
  assert.equal(meCalls, 2);
});

test("aborted signal throws a standard AbortError without issuing upstream calls", async () => {
  resetSessions();
  resetCatalogCache();
  let calls = 0;
  const relay = createRelay({
    fetch: async () => {
      calls += 1;
      return new Response("ok", { status: 200 });
    },
    baseUrl: "https://api.freepi.ai",
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    relay.fetch("https://api.freepi.ai/v1/chat/completions", {
      method: "POST",
      body: "{}",
      token: "tok",
      signal: controller.signal,
    }),
    (err) => err.name === "AbortError",
  );
  assert.equal(calls, 0);
});

test("gravity pixel follows redirects only within trygravity hosts and always reports imp_fired", async () => {
  // 1. Follows 302 chain within trygravity.ai / trygravity.com (relative + cross-domain)
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), body: init?.body, headers: init?.headers, redirect: init?.redirect });
    if (String(url).includes("/ads/next")) {
      return jsonResponse(200, {
        ad_id: "g1",
        click_token: "c1",
        source: "gravity",
        imp_url: "https://pixel.trygravity.ai/i",
      });
    }
    if (String(url) === "https://pixel.trygravity.ai/i") {
      return new Response(null, { status: 302, headers: { location: "/v2/imp" } });
    }
    if (String(url) === "https://pixel.trygravity.ai/v2/imp") {
      return new Response(null, { status: 302, headers: { location: "https://track.trygravity.com/done" } });
    }
    if (String(url) === "https://track.trygravity.com/done") {
      return new Response(null, { status: 204 });
    }
    return jsonResponse(200, { ok: true });
  };
  const result = await reportAd(fetch, "https://api.freepi.ai", "token", "session", "0.6.28", "turn", "banner");
  assert.equal(result.ok, true);
  assert.equal(result.source, "gravity");
  assert.deepEqual(calls.map((call) => call.url), [
    "https://api.freepi.ai/ads/next?slot=banner",
    "https://pixel.trygravity.ai/i",
    "https://pixel.trygravity.ai/v2/imp",
    "https://track.trygravity.com/done",
    "https://api.freepi.ai/ads/impression",
  ]);
  assert.equal(new Headers(calls[0].headers).get("content-type"), null);
  assert.equal(calls[0].redirect, "error");
  assert.equal(calls[1].redirect, "manual");
  assert.equal(calls[2].redirect, "manual");
  assert.equal(calls[3].redirect, "manual");
  assert.equal(calls[4].redirect, "error");
  assert.equal(JSON.parse(calls[4].body).imp_fired, true);
  assert.equal(new Headers(calls[1].headers || {}).get("authorization"), null);

  // 2. Stops immediately if redirect leaves trygravity.ai / trygravity.com or downgrades to http
  const offHostUrls = [];
  const offHostRes = await reportAd(
    async (url, init) => {
      offHostUrls.push(String(url));
      if (String(url).includes("/ads/next")) {
        return jsonResponse(200, {
          ad_id: "g-off",
          click_token: "c-off",
          source: "gravity",
          imp_url: "https://pixel.trygravity.ai/redir",
        });
      }
      if (String(url) === "https://pixel.trygravity.ai/redir") {
        return new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } });
      }
      assert.equal(JSON.parse(init.body).imp_fired, true);
      return jsonResponse(200, { ok: true });
    },
    "https://api.freepi.ai",
    "token",
    "session",
    "0.6.28",
    "turn",
    "banner",
  );
  assert.equal(offHostRes.ok, true);
  assert.deepEqual(offHostUrls, [
    "https://api.freepi.ai/ads/next?slot=banner",
    "https://pixel.trygravity.ai/redir",
    "https://api.freepi.ai/ads/impression",
  ]);

  // 3. Even when the pixel throws or returns non-2xx, imp_fired: true is still sent to prevent double-counting
  const failedPixelBodies = [];
  const res2 = await reportAd(
    async (url, init) => {
      if (String(url).includes("/ads/next")) {
        return jsonResponse(200, {
          ad_id: "g2",
          click_token: "c2",
          source: "gravity",
          imp_url: "https://pixel.trygravity.ai/fail",
        });
      }
      if (String(url) === "https://pixel.trygravity.ai/fail") throw new Error("blocked");
      failedPixelBodies.push(JSON.parse(init.body));
      return jsonResponse(200, { ok: true });
    },
    "https://api.freepi.ai",
    "token",
    "session",
    "0.6.28",
    "turn",
    "banner",
  );
  assert.equal(res2.ok, true);
  assert.deepEqual(failedPixelBodies, [{ ad_id: "g2", click_token: "c2", imp_fired: true }]);

  const non2xxPixelBodies = [];
  const res3 = await reportAd(
    async (url, init) => {
      if (String(url).includes("/ads/next")) {
        return jsonResponse(200, {
          ad_id: "g3",
          click_token: "c3",
          source: "gravity",
          imp_url: "https://pixel.trygravity.ai/500",
        });
      }
      if (String(url) === "https://pixel.trygravity.ai/500") return new Response("err", { status: 500 });
      non2xxPixelBodies.push(JSON.parse(init.body));
      return jsonResponse(200, { ok: true });
    },
    "https://api.freepi.ai",
    "token",
    "session",
    "0.6.28",
    "turn",
    "banner",
  );
  assert.equal(res3.ok, true);
  assert.deepEqual(non2xxPixelBodies, [{ ad_id: "g3", click_token: "c3", imp_fired: true }]);
});
