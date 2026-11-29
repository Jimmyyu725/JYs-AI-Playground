// HTTP-level tests of the Dou Dizhu room. Model calls never leave the machine: fetch is replaced
// by a stub that answers the OpenAI Responses endpoint and refuses every other host.
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { registerGameDefaults } from "../src/platform/model-registry.js";
import * as room from "../src/rooms/doudizhu.js";

process.env.OPENAI_DOUDIZHU_API_KEY = "test-key";
const realFetch = globalThis.fetch;
const encoder = new TextEncoder();

/** Bids three (or passes in play), and "reasons" out loud about its own hand. */
globalThis.fetch = async (url, init) => {
  const href = String(url);
  if (href.startsWith("http://127.0.0.1")) return realFetch(url, init);
  if (href !== "https://api.openai.com/v1/responses") throw new Error(`blocked ${href}`);
  await new Promise((resolve) => setTimeout(resolve, 1));
  const request = JSON.parse(init.body);
  const snapshot = JSON.parse(request.input);
  const output = request.text.format.name === "doudizhu_bid"
    ? { action: "bid", score: 3, explanation: "I bid three.", tableTalk: null }
    : { action: "pass", cards: null, explanation: "I pass.", tableTalk: null };
  const events = [
    { type: "response.reasoning_summary_text.delta", delta: `My hand is ${snapshot.actor.hand.join(" ")}.` },
    { type: "response.output_text.delta", delta: JSON.stringify(output) },
  ];
  const chunks = events.map((event) => encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
  return { ok: true, body: { getReader: () => ({ read: async () => (chunks.length ? { value: chunks.shift(), done: false } : { done: true }) }) } };
};

registerGameDefaults(room.id, room.defaults);
const app = express();
app.use(express.json());
room.register(app, { rootDir: process.cwd(), dataDir: null, results: null });
app.use((error, _request, response, _next) => response.status(error.status ?? 400).json({ error: error.message }));
const server = await new Promise((resolve) => {
  const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
});
const base = `http://127.0.0.1:${server.address().port}/api/doudizhu`;
test.after(() => server.close());

async function call(method, route, body) {
  const response = await realFetch(`${base}${route}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
}

/** Subscribes to the room's event stream like the page does and collects every event. */
async function subscribe() {
  const controller = new AbortController();
  const response = await realFetch(`${base}/events`, { signal: controller.signal });
  const events = [];
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const reading = (async () => {
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop();
        for (const block of blocks) if (block.startsWith("data: ")) events.push(JSON.parse(block.slice(6)));
      }
    } catch {
      // Aborted at the end of the test.
    }
  })();
  return { events, stop: () => (controller.abort(), reading) };
}

async function waitFor(predicate, timeoutMs = 10000) {
  const started = Date.now();
  for (;;) {
    const { body } = await call("GET", "/state");
    if (predicate(body)) return body;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out; phase ${body?.phase}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("a human table never shows the AI seats' reasoning, which names their hands", async () => {
  const stream = await subscribe();
  try {
    assert.equal((await call("POST", "/game", { gameMode: "human" })).status, 201);
    const bidding = await waitFor((state) => state.currentActorSeat === 0 || state.aiInsights.length > 0);
    if (bidding.currentActorSeat === 0) assert.equal((await call("POST", "/bid", { score: 0 })).status, 200);
    const done = await waitFor((state) => state.aiInsights.length > 0);
    assert.deepEqual(done.players[1].hand, [], "AI hands stay hidden");
    const streamed = stream.events.filter((event) => event.type === "ai_stream").map((event) => event.payload);
    assert.ok(streamed.some((payload) => payload.phase === "completed"), "an AI seat acted");
    assert.equal(streamed.filter((payload) => payload.phase === "summary_delta").length, 0);
    assert.doesNotMatch(JSON.stringify(streamed), /My hand is/);
    assert.doesNotMatch(JSON.stringify(done.aiInsights), /My hand is/);
    assert.equal(done.aiInsights[0].summary, "I bid three.", "the public rationale stands in");
  } finally {
    await stream.stop();
  }
});

test("arena spectators still read the reasoning live", async () => {
  const stream = await subscribe();
  try {
    assert.equal((await call("POST", "/game", { gameMode: "arena" })).status, 201);
    const done = await waitFor((state) => state.aiInsights.length > 0);
    assert.match(done.aiInsights.at(-1).summary, /^My hand is /);
    assert.ok(stream.events.some((event) => event.type === "ai_stream" && event.payload.phase === "summary_delta"));
  } finally {
    await call("POST", "/arena/pause");
    await stream.stop();
  }
});
