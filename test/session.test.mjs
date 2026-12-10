import "../scripts/testenv.mjs"

import assert from "node:assert/strict"
import test from "node:test"

import { resetCatalogCache } from "../lib/protocol.mjs"
import { createRelay, dropSession, resetSessions } from "../lib/relay.mjs"

function catalog() {
  return new Response(JSON.stringify({ latest: "0.6.28", min: "0.6.28", models: [{ id: "particle", free: true }] }), {
    status: 200,
    headers: { "content-type": "application/json" },
  })
}

function relayWithSpy() {
  const calls = []
  const fetch = async (url, init = {}) => {
    const target = String(url)
    calls.push({ url: target, headers: new Headers(init.headers) })
    if (target.endsWith("/client-version")) return catalog()
    if (target.includes("/ads/next")) return new Response(null, { status: 204 })
    return new Response("data: ok\n\n", { status: 200, headers: { "content-type": "text/event-stream" } })
  }
  return { relay: createRelay({ fetch, baseUrl: "https://api.freepi.ai" }), calls }
}

async function chat(relay, token) {
  return relay.fetch("https://api.freepi.ai/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "particle", messages: [{ role: "user", content: "hi" }] }),
    token,
  })
}

test("each account gets its own session id, so conversations never rotate accounts", async () => {
  resetSessions()
  resetCatalogCache()
  const { relay, calls } = relayWithSpy()
  await chat(relay, "token-account-one")
  await chat(relay, "token-account-two")

  const ids = calls
    .filter((call) => call.url.endsWith("/chat/completions"))
    .map((call) => call.headers.get("x-session-id"))

  assert.equal(ids.length, 2)
  assert.notEqual(ids[0], ids[1], "two free-pi accounts must not share x-session-id")
  for (const id of ids) assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u)
})

test("the same account keeps its session id across requests", async () => {
  resetSessions()
  resetCatalogCache()
  const { relay, calls } = relayWithSpy()
  await chat(relay, "token-account-one")
  await chat(relay, "token-account-one")

  const ids = calls
    .filter((call) => call.url.endsWith("/chat/completions"))
    .map((call) => call.headers.get("x-session-id"))
  assert.equal(ids[0], ids[1])
})

test("chat carries the 0.6.28 client headers the version gate reads", async () => {
  resetSessions()
  resetCatalogCache()
  const { relay, calls } = relayWithSpy()
  await chat(relay, "token-account-one")
  const chatCall = calls.find((call) => call.url.endsWith("/chat/completions"))
  assert.equal(chatCall.headers.get("x-client-version"), "0.6.28")
  assert.equal(chatCall.headers.get("x-ad-context"), "none")
  assert.equal(chatCall.headers.get("authorization"), "Bearer token-account-one")
  assert.ok(chatCall.headers.get("x-turn-id"))
})

test("the session lease survives a host restart, so one account stays one client", async () => {
  resetSessions()
  resetCatalogCache()
  const first = relayWithSpy()
  await chat(first.relay, "token-account-one")
  const before = first.calls.filter((call) => call.url.endsWith("/chat/completions")).at(-1).headers.get("x-session-id")

  // Host restarted: the in-memory map is gone, the state file is not.
  resetSessions()
  const second = relayWithSpy()
  await chat(second.relay, "token-account-one")
  const after = second.calls.filter((call) => call.url.endsWith("/chat/completions")).at(-1).headers.get("x-session-id")

  assert.equal(after, before, "a restart must reuse the lease, not mint a second client")
})

test("a dead account's lease is forgotten, so the next sign-in starts clean", async () => {
  resetSessions()
  resetCatalogCache()
  const first = relayWithSpy()
  await chat(first.relay, "token-dead")
  const before = first.calls.filter((call) => call.url.endsWith("/chat/completions")).at(-1).headers.get("x-session-id")

  dropSession("https://api.freepi.ai", "token-dead")
  resetSessions()
  const second = relayWithSpy()
  await chat(second.relay, "token-dead")
  const after = second.calls.filter((call) => call.url.endsWith("/chat/completions")).at(-1).headers.get("x-session-id")

  assert.notEqual(after, before)
})
