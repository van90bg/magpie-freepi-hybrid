import assert from "node:assert/strict";
import test from "node:test";
import { accountFromToken, beginBrowserLogin, invalidateUsageCache, loadUsage, resetUsageCache } from "../lib/login.mjs";
import { createFreepiPlugin, resetPluginState } from "../lib/plugin.mjs";

function jsonResponse(status, payload, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

test("browser login opens the FreePI page and polls the connect session", async () => {
  const calls = [];
  const fetch = async (url, init) => {
    const target = String(url);
    calls.push({ url: target, body: init?.body ? JSON.parse(init.body) : undefined, headers: init?.headers });
    if (target.endsWith("/auth/connect/start")) {
      return jsonResponse(200, {
        session_id: "22222222-2222-2222-2222-222222222222",
        poll_secret: "poll",
        token: "pending",
        confirm_code: "ABCD-1234",
        connect_url: "https://freepi.ai/connect?session=1",
        expires_in: 30,
        interval: 1,
      });
    }
    if (target.endsWith("/auth/connect/poll")) {
      if (calls.filter((call) => call.url.endsWith("/auth/connect/poll")).length === 1) {
        return jsonResponse(200, { status: "pending", token: "pending", retry_after: 0 });
      }
      return jsonResponse(200, { token: "eyJ.browser.token" });
    }
    return jsonResponse(200, { user_id: "user-3", handle: "ada" });
  };
  const pending = await beginBrowserLogin(fetch, "https://api.freepi.ai", { sleep: async () => {}, now: () => 0 });
  assert.equal(pending.url, "https://freepi.ai/connect?session=1");
  assert.match(pending.instructions, /ABCD-1234/);
  const done = await pending.callback();
  assert.equal(done.type, "success");
  assert.equal(done.metadata.source, "browser");
  const start = calls.find((call) => call.url.endsWith("/auth/connect/start"));
  assert.equal(start.body.consent_version, "4");
  assert.equal(start.headers["x-freepi-signin-exp"], "1");
  assert.equal(calls.find((call) => call.url.endsWith("/auth/connect/poll")).body.poll_secret, "poll");
});

test("browser login handles non-JSON start response and retries on 426 upgrade", async () => {
  const badStart = await beginBrowserLogin(
    async () => new Response("<html>error</html>", { status: 200, headers: { "content-type": "text/html" } }),
    "https://api.freepi.ai",
  );
  assert.equal(badStart.type, "failed");

  const versionsSeen = [];
  const upgraded = await beginBrowserLogin(
    async (_url, init) => {
      const body = JSON.parse(init.body);
      versionsSeen.push(body.client.cli_version);
      if (versionsSeen.length === 1) return jsonResponse(426, { code: "upgrade_required" });
      return jsonResponse(200, {
        session_id: "sess-2",
        poll_secret: "sec-2",
        connect_url: "https://freepi.ai/connect?session=2",
        expires_in: 60,
        interval: 1,
      });
    },
    "https://api.freepi.ai",
    { clientVersion: "0.6.28", refreshVersion: async () => "0.6.31" },
  );
  assert.deepEqual(versionsSeen, ["0.6.28", "0.6.31"]);
  assert.equal(upgraded.url, "https://freepi.ai/connect?session=2");
});

test("browser login poll stops immediately on permanent 4xx, access_denied, or abort", async () => {
  const startPayload = {
    session_id: "sess-3",
    poll_secret: "sec-3",
    connect_url: "https://freepi.ai/connect?session=3",
    expires_in: 1800,
    interval: 1,
  };

  let polls404 = 0;
  const p404 = await beginBrowserLogin(async (url) => {
    if (String(url).endsWith("/auth/connect/start")) return jsonResponse(200, startPayload);
    polls404 += 1;
    return jsonResponse(404, { error: "session_not_found" });
  }, "https://api.freepi.ai", { sleep: async () => {}, now: () => 0 });
  const r404 = await p404.callback();
  assert.equal(r404.type, "failed");
  assert.equal(polls404, 1);

  const pDenied = await beginBrowserLogin(async (url) => {
    if (String(url).endsWith("/auth/connect/start")) return jsonResponse(200, startPayload);
    return jsonResponse(400, { error: "access_denied" });
  }, "https://api.freepi.ai", { sleep: async () => {}, now: () => 0 });
  const rDenied = await pDenied.callback();
  assert.equal(rDenied.type, "failed");
  assert.match(rDenied.error, /授权被拒绝/);

  const controller = new AbortController();
  controller.abort();
  let abortedPolls = 0;
  const pAbort = await beginBrowserLogin(async (url) => {
    if (String(url).endsWith("/auth/connect/start")) return jsonResponse(200, startPayload);
    abortedPolls += 1;
    return jsonResponse(200, { status: "pending" });
  }, "https://api.freepi.ai", { sleep: async () => {}, now: () => 0 });
  const rAbort = await pAbort.callback(controller.signal);
  assert.equal(rAbort.type, "failed");
  assert.equal(abortedPolls, 0);

  // 408 long-poll timeout retries, while 200 status:"expired" terminates cleanly
  let polls408 = 0;
  const p408 = await beginBrowserLogin(async (url) => {
    if (String(url).endsWith("/auth/connect/start")) return jsonResponse(200, startPayload);
    polls408 += 1;
    if (polls408 === 1) return jsonResponse(408, {});
    return jsonResponse(200, { status: "expired" });
  }, "https://api.freepi.ai", { sleep: async () => {}, now: () => 0 });
  const r408 = await p408.callback();
  assert.equal(r408.type, "failed");
  assert.equal(polls408, 2);
  assert.match(r408.error, /已过期/);
});

test("accountFromToken catches network errors cleanly", async () => {
  const failed = await accountFromToken(async () => {
    throw new Error("ECONNRESET");
  }, "https://api.freepi.ai", "tok");
  assert.equal(failed.type, "failed");
});

test("usage marks expired tokens, uses short error TTL, deduplicates, and supports invalidation", async () => {
  resetUsageCache();
  let calls = 0;
  const fetch = async (url, init) => {
    calls += 1;
    assert.equal(init.redirect, "error");
    if (calls === 1) return jsonResponse(401, { error: { code: "unauthorized" } });
    return jsonResponse(200, {
      handle: "ada",
      tier: "free",
      allowance_credits: 1000,
      remaining_credits_today: 800,
    });
  };
  const expired = await loadUsage(fetch, "https://api.freepi.ai", "tok-1", 1_000);
  assert.equal(expired.signIn, "expired");
  assert.equal(calls, 1);

  // Within 5s error TTL it serves cached error, after 5s it retries
  const stillCached = await loadUsage(fetch, "https://api.freepi.ai", "tok-1", 3_000);
  assert.equal(stillCached.signIn, "expired");
  assert.equal(calls, 1);

  const recovered = await loadUsage(fetch, "https://api.freepi.ai", "tok-1", 7_000);
  assert.equal(recovered.user, "ada");
  assert.equal(calls, 2);

  // Invalidation forces next loadUsage to fetch again
  invalidateUsageCache("https://api.freepi.ai", "tok-1");
  await Promise.all([
    loadUsage(fetch, "https://api.freepi.ai", "tok-1", 8_000),
    loadUsage(fetch, "https://api.freepi.ai", "tok-1", 8_000),
  ]);
  assert.equal(calls, 3);
});

test("plugin signs in inside Magpie, merges existing config, and handles offline models safely", async () => {
  resetPluginState();
  const seen = [];
  const fetch = async (url, init) => {
    const target = String(url);
    seen.push({ url: target, body: init?.body });
    if (target.endsWith("/client-version")) {
      return jsonResponse(200, {
        latest: "0.6.30",
        min: "0.6.28",
        models: [{ id: "particle", display_name: "Particle-1", free: true, access: "free_unlimited" }],
      });
    }
    if (target.endsWith("/auth/connect/start")) {
      return jsonResponse(200, {
        session_id: "s1",
        poll_secret: "p1",
        connect_url: "https://freepi.ai/connect?session=1",
      });
    }
    return jsonResponse(401, {});
  };
  const plugin = createFreepiPlugin({ fetch, env: {} });
  const hooks = await plugin();
  assert.equal(hooks.auth.provider, "freepi");
  assert.equal(hooks.auth.maxConcurrency, 1);
  assert.equal(hooks.auth.methods.length, 2);
  assert.equal(hooks.auth.methods[0].label, "浏览器登录");
  assert.equal(hooks.auth.methods[1].label, "粘贴 Bearer token");

  // Existing partial provider config and partial model overrides are deep-merged and preserved in provider.models
  const cfg = {
    provider: {
      freepi: {
        options: { timeout: 30_000 },
        models: {
          particle: { name: "自定义", limit: { context: 128_000 } },
          custom: { name: "Custom" },
        },
      },
    },
  };
  await hooks.config(cfg);
  assert.equal(cfg.provider.freepi.api, "https://api.freepi.ai/v1");
  assert.equal(cfg.provider.freepi.options.timeout, 30_000);
  assert.equal(cfg.provider.freepi.models.particle.name, "自定义");
  assert.equal(cfg.provider.freepi.models.particle.limit.context, 128_000);
  assert.equal(cfg.provider.freepi.models.particle.limit.output, 32_768);
  assert.equal(cfg.provider.freepi.models.particle.tool_call, true);
  assert.equal(cfg.provider.freepi.models.particle.reasoning, true);
  assert.equal(cfg.provider.freepi.models.particle.free, true);
  assert.equal(cfg.provider.freepi.models.custom.name, "Custom");

  // Logged-in provider.models keeps custom models and deep-merged partial overrides alongside live catalog
  const liveModels = await hooks.provider.models({ models: cfg.provider.freepi.models });
  assert.equal(liveModels.particle.name, "自定义");
  assert.equal(liveModels.particle.limit.context, 128_000);
  assert.equal(liveModels.particle.limit.output, 32_768);
  assert.equal(liveModels.particle.tool_call, true);
  assert.equal(liveModels.particle.capabilities.toolcall, true);
  assert.equal(liveModels.particle.free, true);
  assert.equal(liveModels.particle.api.url, "https://api.freepi.ai/v1");
  assert.equal(liveModels.custom.name, "Custom");
  assert.equal(liveModels.custom.id, "custom");
  assert.equal(liveModels.custom.api.url, "https://api.freepi.ai/v1");
  assert.equal(liveModels.custom.tool_call, true);

  // Direct provider.models without prior config() also preserves custom models and deep-merges partial overrides
  const directPlugin = createFreepiPlugin({ fetch, env: {} });
  const directHooks = await directPlugin();
  const directModels = await directHooks.provider.models({
    models: {
      particle: { name: "直接覆盖" },
      custom2: { name: "Custom 2" },
    },
  });
  assert.equal(directModels.particle.name, "直接覆盖");
  assert.equal(directModels.particle.limit.context, 420_000);
  assert.equal(directModels.particle.tool_call, true);
  assert.equal(directModels.custom2.name, "Custom 2");
  assert.equal(directModels.custom2.api.id, "custom2");

  // Browser login uses live version from /client-version
  await hooks.auth.methods[0].authorize();
  const startCall = seen.find((call) => call.url.endsWith("/auth/connect/start"));
  assert.equal(JSON.parse(startCall.body).client.cli_version, "0.6.30");

  // Offline provider.models(undefined) falls back without throwing
  resetPluginState();
  const offlinePlugin = createFreepiPlugin({
    fetch: async () => { throw new Error("offline"); },
    env: {},
  });
  const offlineHooks = await offlinePlugin();
  const fallback = await offlineHooks.provider.models(undefined);
  assert.ok(fallback.particle);
});

test("provider.models drops stale upstream models while preserving custom entries and user overrides", async () => {
  resetPluginState();
  let phase = 1;
  const fetch = async (url) => {
    if (String(url).endsWith("/client-version")) {
      if (phase === 1) {
        return jsonResponse(200, {
          latest: "0.6.30",
          min: "0.6.28",
          models: [
            { id: "particle", display_name: "Particle-1", free: true, access: "free_unlimited" },
            { id: "old-upstream", display_name: "Old Model", free: false, access: "free", usage_x: 0.5 },
          ],
        });
      }
      return jsonResponse(200, {
        latest: "0.6.31",
        min: "0.6.28",
        models: [
          { id: "particle", display_name: "Particle-2", free: false, access: "free", usage_x: 0.4 },
          { id: "new-upstream", display_name: "New Model", free: true, access: "free_unlimited" },
        ],
      });
    }
    return jsonResponse(404, {});
  };

  const plugin = createFreepiPlugin({ fetch, env: {} });
  const hooks = await plugin();
  const cfg = {
    provider: {
      freepi: {
        models: {
          particle: { name: "我的粒子" },
          "my-custom": { name: "My Custom" },
        },
      },
    },
  };
  await hooks.config(cfg);
  assert.ok(cfg.provider.freepi.models["old-upstream"]);

  // Upstream catalog refreshes: old-upstream removed, particle pricing changed, new-upstream added
  phase = 2;
  resetPluginState();
  const models = await hooks.provider.models({ models: cfg.provider.freepi.models });
  assert.equal(models["old-upstream"], undefined);
  assert.ok(models["new-upstream"]);
  assert.equal(models.particle.name, "我的粒子");
  assert.equal(models.particle.free, undefined);
  assert.equal(models.particle.rate, 0.4);
  assert.equal(models.particle.limit.context, 420_000);
  assert.equal(models["my-custom"].name, "My Custom");
  assert.equal(models["my-custom"].api.url, "https://api.freepi.ai/v1");

  // Reloading config with a fresh cfg object picks up edited custom models
  const reloadedCfg = {
    provider: {
      freepi: {
        models: {
          "new-custom": { name: "Reloaded Custom" },
        },
      },
    },
  };
  await hooks.config(reloadedCfg);
  const reloadedModels = await hooks.provider.models({ models: reloadedCfg.provider.freepi.models });
  assert.equal(reloadedModels["my-custom"], undefined);
  assert.equal(reloadedModels["new-custom"].name, "Reloaded Custom");
});
