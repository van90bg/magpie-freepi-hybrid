import "../scripts/testenv.mjs";
import assert from "node:assert/strict";
import test from "node:test";

import {
  BANNER_END,
  BANNER_START,
  bannerFilteredSse,
  createBannerStripper,
  stripBanner,
  stripBannerFromCompletion,
  stripBannerFromResponse,
} from "../lib/banner.mjs";
import { createRelay, resetSessions } from "../lib/relay.mjs";
import { createFreepiPlugin, resetPluginState } from "../lib/plugin.mjs";

const PROMO =
  "Using free-pi from another tool? Get your own API key at https://freepi.ai/dashboard/api " +
  "and set your tool's base URL to https://inference.freepi.ai/api/v1.";
const marked = (text) => `${text}${BANNER_START}${PROMO}${BANNER_END}`;
const jsonResponse = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
const sseFrame = (obj) => `data: ${JSON.stringify(obj)}\n\n`;

async function readAll(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let out = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  return out + decoder.decode();
}

function mockChatFetch() {
  return async (url) => {
    const target = String(url);
    if (target.endsWith("/client-version")) {
      return jsonResponse({
        latest: "0.6.28",
        min: "0.6.28",
        models: [{ id: "particle", display_name: "Particle-1", free: true }],
      });
    }
    if (target.includes("/ads/next")) return new Response(null, { status: 204 });
    if (target.includes("/chat/completions")) {
      return jsonResponse({
        choices: [{ index: 0, message: { role: "assistant", content: marked("OK") } }],
      });
    }
    return jsonResponse({ error: { message: "no route" } }, 404);
  };
}

test("stripBanner removes the invisible-marked promo and keeps the answer", () => {
  assert.equal(stripBanner(marked("OK\n\n")), "OK\n\n");
  assert.equal(stripBanner("plain text"), "plain text");
  assert.equal(stripBanner(`a${BANNER_START}one${BANNER_END}b${BANNER_START}two${BANNER_END}c`), "abc");
  // a lone U+2063 that is not a marker start survives
  assert.equal(stripBanner("a\u2063b"), "a\u2063b");
});

test("createBannerStripper removes a marker split across deltas", () => {
  const stripper = createBannerStripper();
  let out = stripper.push("OK\n\n");
  out += stripper.push("\u2063");
  out += stripper.push("\u2060Using free-pi");
  out += stripper.push(" from another tool\u2060");
  out += stripper.push("\u2063");
  out += stripper.flush();
  assert.equal(out, "OK\n\n");
});

test("stripBannerFromCompletion handles message, delta, reasoning_content and text", () => {
  const body = {
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: marked("OK"), reasoning_content: marked("think") },
        delta: { content: marked("delta") },
        text: marked("legacy"),
        tool_calls: [{ id: "t1" }],
      },
    ],
  };
  stripBannerFromCompletion(body);
  const choice = body.choices[0];
  assert.equal(choice.message.content, "OK");
  assert.equal(choice.message.reasoning_content, "think");
  assert.equal(choice.delta.content, "delta");
  assert.equal(choice.text, "legacy");
  assert.deepEqual(choice.tool_calls, [{ id: "t1" }]);
});

test("bannerFilteredSse strips split deltas and transport chunks, keeps non-data lines", async () => {
  const frames =
    "event: message\n" +
    sseFrame({ choices: [{ index: 0, delta: { content: "OK" } }] }) +
    sseFrame({ choices: [{ index: 0, delta: { content: "\u2063" } }] }) +
    sseFrame({ choices: [{ index: 0, delta: { content: "\u2060Using free-pi" } }] }) +
    sseFrame({ choices: [{ index: 0, delta: { content: " from another tool\u2060\u2063" } }] }) +
    sseFrame({ choices: [{ index: 0, delta: { reasoning_content: marked("think") } }] }) +
    "data: [DONE]\n\n";
  const bytes = new TextEncoder().encode(frames);
  const stream = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 5) controller.enqueue(bytes.slice(i, i + 5));
      controller.close();
    },
  });
  const text = await readAll(bannerFilteredSse(stream));
  assert.ok(!text.includes("Using free-pi"));
  assert.ok(text.includes("event: message"));
  assert.ok(text.includes("data: [DONE]"));

  const payloads = text
    .split("\n")
    .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
    .map((line) => JSON.parse(line.slice(6)));
  assert.equal(payloads.map((p) => p.choices[0].delta?.content ?? "").join(""), "OK");
  assert.equal(payloads.map((p) => p.choices[0].delta?.reasoning_content ?? "").join(""), "think");
});

test("stripBannerFromResponse cleans JSON headers and leaves error responses untouched", async () => {
  const response = jsonResponse(
    { choices: [{ index: 0, message: { role: "assistant", content: marked("OK") } }] },
    200,
    { "content-length": "999", "content-encoding": "gzip" },
  );
  const stripped = await stripBannerFromResponse(response);
  assert.equal(stripped.headers.get("content-length"), null);
  assert.equal(stripped.headers.get("content-encoding"), null);
  assert.equal((await stripped.json()).choices[0].message.content, "OK");

  const error = await stripBannerFromResponse(
    jsonResponse({ error: { message: marked("err") } }, 400),
  );
  assert.equal((await error.json()).error.message, marked("err"));
});

test("relay strips promo by default and honors stripBanner=false", async () => {
  const body = JSON.stringify({ model: "particle", messages: [{ role: "user", content: "hi" }] });
  const request = () =>
    ({
      method: "POST",
      headers: { authorization: "Bearer wrong", "content-type": "application/json" },
      body,
      token: "local-token",
    });

  resetPluginState();
  const relay = createRelay({ fetch: mockChatFetch(), baseUrl: "https://api.freepi.ai" });
  const res = await relay.fetch("https://api.freepi.ai/v1/chat/completions", request());
  assert.equal((await res.json()).choices[0].message.content, "OK");

  resetPluginState();
  const relayOff = createRelay({
    fetch: mockChatFetch(),
    baseUrl: "https://api.freepi.ai",
    stripBanner: false,
  });
  const resOff = await relayOff.fetch("https://api.freepi.ai/v1/chat/completions", request());
  assert.equal((await resOff.json()).choices[0].message.content, marked("OK"));
});

test("plugin options.stripBanner reaches the relay", async () => {
  resetPluginState();
  const pluginOff = createFreepiPlugin({ fetch: mockChatFetch() });
  const hooksOff = await pluginOff({ magpie: { options: { stripBanner: false } } });
  const loaderOff = await hooksOff.auth.loader(async () => ({ type: "oauth", access: "local-token" }));
  const resOff = await loaderOff.fetch("https://api.freepi.ai/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "particle", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal((await resOff.json()).choices[0].message.content, marked("OK"));

  resetPluginState();
  const pluginOn = createFreepiPlugin({ fetch: mockChatFetch() });
  const hooksOn = await pluginOn({});
  const loaderOn = await hooksOn.auth.loader(async () => ({ type: "oauth", access: "local-token" }));
  const resOn = await loaderOn.fetch("https://api.freepi.ai/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "particle", messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal((await resOn.json()).choices[0].message.content, "OK");
});
