import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyUpstream,
  configModels,
  contextWindowFor,
  errorCode,
  isGravityImpUrl,
  isUserTurn,
  loadCatalog,
  materializeBody,
  mergeModel,
  normalizeCatalog,
  originOf,
  parseRate,
  parseRetryAfterMs,
  pickVersion,
  resetCatalogCache,
  resolveToken,
  supportsImage,
  usageFromMe,
} from "../lib/protocol.mjs";

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("requests use the token Magpie saved", () => {
  assert.equal(resolveToken({ type: "api", key: " saved " }), "saved");
  assert.equal(resolveToken({ type: "oauth", access: "access-token" }), "access-token");
  assert.equal(resolveToken({}), "");
});

test("originOf normalizes valid URLs and falls back safely", () => {
  assert.equal(originOf({ baseUrl: "https://proxy.example/v1/" }, {}), "https://proxy.example");
  assert.equal(originOf({ baseUrl: "HTTPS://PROXY.EXAMPLE/freepi/v1/" }, {}), "https://proxy.example/freepi");
  assert.equal(originOf({ baseUrl: "   " }, { FREEPI_BASE_URL: "http://127.0.0.1:8080/V1/" }), "http://127.0.0.1:8080");
  assert.equal(originOf({ baseUrl: "https://api.freepi.ai/v1?x=1" }, {}), "https://api.freepi.ai");
  assert.equal(originOf({ baseUrl: "https://user:pass@api.freepi.ai" }, {}), "https://api.freepi.ai");
  assert.equal(originOf({ baseUrl: "ftp://bad.example" }, { FREEPI_BASE_URL: "not-a-url" }), "https://api.freepi.ai");
});

test("context windows follow the 0.6.28 client", () => {
  assert.equal(contextWindowFor("particle"), 420_000);
  assert.equal(contextWindowFor("freepi/particle"), 420_000);
  assert.equal(contextWindowFor("deepseek-v4.1-flash"), 420_000);
  assert.equal(contextWindowFor("deepseek-v4.1-flash-1017-ultrafast"), 200_000);
  assert.equal(contextWindowFor("gpt-oss-20b"), 131_072);
  assert.equal(contextWindowFor("qwen3.7-flash"), 185_000);
  assert.equal(contextWindowFor("not-a-real-model"), 262_144);
});

test("supportsImage handles bare, variant, and provider-prefixed model IDs", () => {
  assert.equal(supportsImage("deepseek-v4.1-flash"), true);
  assert.equal(supportsImage("deepseek-v4.1-flash-1017-ultrafast"), true);
  assert.equal(supportsImage("deepseek-v4.1-flash/fast"), true);
  assert.equal(supportsImage("freepi/deepseek-v4.1-flash"), true);
  assert.equal(supportsImage("freepi/glm-5.3-flash-preview"), true);
  assert.equal(supportsImage("particle"), false);
  assert.equal(supportsImage("evil-deepseek-v4.1-flash"), false);
});

test("catalog keeps unlimited models as free, keeps credit-rated access:free as non-free, and respects explicit metadata", () => {
  const entries = normalizeCatalog({
    latest: "0.6.28",
    min: "0.6.28",
    models: [
      { id: "particle", display_name: "Particle-1", free: true, access: "free_unlimited", usage_x: null },
      { id: "solar-pro-4", display_name: "Solar Pro 4", access: "premium_only", usage_x: "1.2", note: "premium credits" },
      { id: "gpt-oss-20b", display_name: "GPT OSS 20B", free: false, access: "free", usage_x: 0.3, context_window: 128_000, max_output_tokens: 16_384, vision: true },
      { id: "gone", display_name: "Gone", unavailable: true, access: "free" },
      { id: "particle", display_name: "duplicate" },
    ],
  });
  assert.deepEqual(entries.map((model) => model.id), ["particle", "solar-pro-4", "gpt-oss-20b"]);
  assert.equal(entries[0].free, true);
  assert.equal(entries[0].image, false);
  assert.equal(entries[1].rate, 1.2);
  assert.equal(entries[1].free, false);
  assert.match(entries[1].name, /Solar Pro 4 · premium credits · 1\.2x/);
  assert.equal(entries[2].free, false);
  assert.equal(entries[2].rate, 0.3);
  assert.equal(entries[2].context, 128_000);
  assert.equal(entries[2].output, 16_384);
  assert.equal(entries[2].image, true);
  assert.equal(parseRate(null), undefined);
  assert.equal(pickVersion({ latest: "0.6.30", min: "0.6.28" }), "0.6.30");
  assert.equal(pickVersion({ latest: "0.6.20", min: "0.6.28" }), "0.6.28");
  const config = configModels(entries);
  assert.equal(config.particle.free, true);
  assert.equal(config.particle.tool_call, true);
  assert.equal(config["solar-pro-4"].rate, 1.2);
  assert.equal(config["gpt-oss-20b"].free, undefined);
  assert.equal(config["gpt-oss-20b"].rate, 0.3);
});

test("usage window is remaining credits or USD out of the daily allowance", () => {
  const usage = usageFromMe({
    handle: "ada",
    tier: "established",
    allowance_credits: 15_000,
    remaining_credits_today: 6_000,
    refill_at: "2026-12-02T00:00:00.000Z",
  });
  assert.equal(usage.user, "ada");
  assert.equal(usage.plan, "established");
  assert.equal(usage.windows[0].amount, 9_000);
  assert.equal(usage.windows[0].limit, 15_000);
  assert.equal(usage.windows[0].display, "6000 / 15000 积分");
  assert.equal(usage.windows[0].resetsAt, "2026-12-02T00:00:00.000Z");

  const usdUsage = usageFromMe({
    handle: "  ",
    tier: "",
    cap_usd_today: "10",
    remaining_usd_today: "3.3",
    refill_at: 1_796_169_600,
  });
  assert.equal(usdUsage.user, undefined);
  assert.equal(usdUsage.plan, undefined);
  assert.equal(usdUsage.windows[0].amount, 6.7);
  assert.equal(usdUsage.windows[0].display, "3.30 / 10.00 USD");
  assert.equal(usdUsage.windows[0].resetsAt, "2026-12-02T00:00:00.000Z");
});

test("user turn is the last chat message", () => {
  assert.equal(isUserTurn({ messages: [{ role: "user", content: "hi" }] }), true);
  assert.equal(isUserTurn({ messages: [{ role: "user", content: "hi" }, { role: "tool", content: "ok" }] }), false);
});

test("errorCode extracts structured and OAuth-style string error codes", () => {
  assert.equal(errorCode({ code: "ads_required" }), "ads_required");
  assert.equal(errorCode({ error: { code: "concurrent_session" } }), "concurrent_session");
  assert.equal(errorCode({ error: { type: "rate_limit" } }), "rate_limit");
  assert.equal(errorCode({ error: "access_denied" }), "access_denied");
  assert.equal(errorCode(null), "");
});

test("parseRetryAfterMs follows RFC 9110 seconds and HTTP-date", () => {
  const now = Date.parse("2026-12-01T12:00:00.000Z");
  assert.equal(parseRetryAfterMs("0", now), 0);
  assert.equal(parseRetryAfterMs("0.5", now), 500);
  assert.equal(parseRetryAfterMs("2", now), 2_000);
  assert.equal(parseRetryAfterMs("60", now), 60_000);
  assert.equal(parseRetryAfterMs("-5", now), undefined);
  assert.equal(parseRetryAfterMs("Tue, 01 Dec 2026 12:00:02 GMT", now), 2_000);
  assert.equal(parseRetryAfterMs("Tue, 01 Dec 2026 11:59:00 GMT", now), 0);
  assert.equal(parseRetryAfterMs("not-a-retry-after", now), undefined);
});

test("upstream errors map onto magpie failover", () => {
  assert.equal(classifyUpstream(403, "ads_required"), "ads");
  assert.equal(classifyUpstream(409, "concurrent_session"), "session");
  assert.equal(classifyUpstream(429, "concurrent"), "concurrent");
  assert.equal(classifyUpstream(403, "model_requires_credits"), "switch");
  assert.equal(classifyUpstream(402, "quota"), "switch");
  assert.equal(classifyUpstream(401, "unauthorized"), "auth");
  assert.equal(classifyUpstream(426, "upgrade_required"), "upgrade");
  assert.equal(classifyUpstream(404, "model_not_found"), "pass");
});

test("gravity pixels only fire for trygravity hosts without credentials", () => {
  assert.equal(isGravityImpUrl("https://pixel.trygravity.ai/imp"), true);
  assert.equal(isGravityImpUrl("https://evil.example/trygravity.ai"), false);
  assert.equal(isGravityImpUrl("http://trygravity.ai/imp"), false);
  assert.equal(isGravityImpUrl("https://user:pass@pixel.trygravity.ai/imp"), false);
});

test("request bodies can be streams, DataViews, URLSearchParams, or async iterables", async () => {
  const stream = new Blob([JSON.stringify({ messages: [{ role: "user", content: "hi" }] })]).stream();
  const body = await materializeBody(stream);
  assert.equal(isUserTurn(JSON.parse(body.text)), true);

  const bytes = new TextEncoder().encode('{"ok":true}');
  const viewBody = await materializeBody(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  assert.equal(viewBody.text, '{"ok":true}');

  const paramsBody = await materializeBody(new URLSearchParams({ a: "1", b: "2" }));
  assert.equal(paramsBody.text, "a=1&b=2");

  async function* chunks() {
    yield '{"messages":[';
    yield new TextEncoder().encode('{"role":"user","content":"yo"}]}');
  }
  const iterBody = await materializeBody(chunks());
  assert.equal(isUserTurn(JSON.parse(iterBody.text)), true);
});

test("loadCatalog isolates per origin, deduplicates in-flight calls, and keeps version on empty models", async () => {
  resetCatalogCache();
  let calls = 0;
  const fetch = async (url) => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (String(url).startsWith("https://a.example")) {
      return jsonResponse(200, {
        latest: "0.7.0",
        min: "0.6.28",
        models: [{ id: "model-a", display_name: "Model A", free: true }],
      });
    }
    return jsonResponse(200, {
      latest: "0.7.5",
      min: "0.7.5",
      models: [],
    });
  };

  const [first, second] = await Promise.all([
    loadCatalog(fetch, "https://a.example"),
    loadCatalog(fetch, "https://a.example"),
  ]);
  assert.equal(calls, 1);
  assert.equal(first.version, "0.7.0");
  assert.equal(second.entries[0].id, "model-a");

  const emptyModels = await loadCatalog(fetch, "https://b.example");
  assert.equal(calls, 2);
  assert.equal(emptyModels.live, false);
  assert.equal(emptyModels.version, "0.7.5");
  assert.ok(emptyModels.entries.length > 0);
});

test("mergeModel clamps output to shrunken context and ignores unsafe prototype keys", () => {
  const merged = mergeModel(
    { name: "Particle-1", limit: { context: 420_000, output: 32_768 }, tool_call: true },
    JSON.parse('{"limit":{"context":16384},"__proto__":{"polluted":true}}'),
  );
  assert.equal(merged.limit.context, 16_384);
  assert.equal(merged.limit.output, 16_384);
  assert.equal(merged.tool_call, true);
  assert.equal(({}).polluted, undefined);
});
