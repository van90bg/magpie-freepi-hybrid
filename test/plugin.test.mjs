import "../scripts/testenv.mjs";
import assert from "node:assert/strict";
import test from "node:test";

import { createFreepiPlugin, resetPluginState } from "../lib/plugin.mjs";

function catalogResponse(models) {
  return new Response(JSON.stringify({
    latest: "0.6.28",
    min: "0.6.28",
    models,
  }), { status: 200, headers: { "content-type": "application/json" } });
}

test("plugin offers both sign-in paths and keeps the browser one first", async () => {
  const plugin = createFreepiPlugin({ fetch: async () => catalogResponse([]) });
  const out = await plugin({});
  const methods = out.auth.methods;
  assert.equal(methods.length, 2);
  assert.equal(methods[0].label, "浏览器登录");
  assert.equal(methods[1].label, "粘贴 Bearer token");
  assert.equal(methods[1].prompts[0].key, "token");
});

test("pasted token is normalized and verified against /me", async () => {
  const calls = [];
  const fetch = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith("/me")) {
      return new Response(JSON.stringify({ handle: "demo-user", tier: "free" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return catalogResponse([]);
  };
  const plugin = createFreepiPlugin({ fetch });
  const out = await plugin({});
  const authorize = out.auth.methods[1].authorize;
  const started = await authorize({ token: "Bearer  abcdefghijklmnopqrstuvwxyz " });
  const done = await started.callback();
  assert.equal(done.type, "success");
  assert.equal(done.key, "abcdefghijklmnopqrstuvwxyz");
  assert.equal(done.accountId, "demo-user");
  assert.equal(done.metadata.source, "token");
  assert.ok(calls.some((url) => url.endsWith("/me")));
});

test("config merges a user's own model override instead of dropping it", async () => {
  resetPluginState();
  const fetch = async () => catalogResponse([{ id: "particle", display_name: "Particle-1", free: true }]);
  const plugin = createFreepiPlugin({ fetch });
  const out = await plugin({});
  const cfg = {
    provider: {
      freepi: {
        models: {
          particle: { name: "My Particle", limit: { context: 64000, output: 8192 } },
          mine: { name: "Mine" },
        },
      },
    },
  };
  await out.config(cfg);
  const models = cfg.provider.freepi.models;
  assert.equal(models.particle.name, "My Particle");
  assert.equal(models.particle.limit.context, 64000);
  assert.equal(models.particle.limit.output, 8192);
  assert.equal(models.mine.name, "Mine");
});

test("usage window falls back to the next UTC midnight", async () => {
  resetPluginState();
  const fetch = async (url) => {
    if (String(url).endsWith("/me")) {
      return new Response(JSON.stringify({ handle: "h", allowance_credits: 4000, remaining_credits_today: 3868 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return catalogResponse([]);
  };
  const plugin = createFreepiPlugin({ fetch });
  const out = await plugin({});
  const usage = await out.auth.usage(async () => ({ key: "tok" }));
  assert.equal(usage.windows.length, 1);
  assert.equal(usage.windows[0].amount, 132);
  assert.equal(usage.windows[0].limit, 4000);
  assert.match(usage.windows[0].resetsAt, /T00:00:00\.000Z$/);
});

test("options.direct bypasses magpie's proxy chain", async () => {
  resetPluginState();
  const seen = [];
  const fetch = async (_url, init) => {
    seen.push(init?.proxy);
    return catalogResponse([{ id: "particle", display_name: "Particle-1", free: true }]);
  };
  const plugin = createFreepiPlugin({ fetch });
  const out = await plugin({ magpie: { options: { direct: true } } });
  await out.provider.models({ models: {} });
  assert.equal(seen.at(-1), false, "direct must send proxy: false");
});

test("the account card counts banner impressions reported by this process", async () => {
  resetPluginState();
  const fetch = async (url) => {
    const target = String(url);
    if (target.endsWith("/client-version")) {
      return catalogResponse([{ id: "particle", display_name: "Particle-1", free: true }]);
    }
    if (target.includes("/ads/next")) {
      return new Response(JSON.stringify({ ad_id: "ad-1", click_token: "click-1", source: "house" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (target.endsWith("/ads/impression")) {
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }
    if (target.endsWith("/me")) {
      return new Response(JSON.stringify({ handle: "h", allowance_credits: 100, remaining_credits_today: 90 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("data: ok\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const plugin = createFreepiPlugin({ fetch });
  const out = await plugin({});
  const loader = await out.auth.loader(async () => ({ type: "oauth", access: "tok-impressions" }));
  await loader.fetch("https://api.freepi.ai/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "particle", messages: [{ role: "user", content: "hi" }] }),
  });
  const usage = await out.auth.usage(async () => ({ type: "oauth", access: "tok-impressions" }));
  const aside = usage.windows.find((window) => window.name === "曝光");
  assert.ok(aside, "expected an impression aside window");
  assert.equal(aside.display, "1 banner");
});
