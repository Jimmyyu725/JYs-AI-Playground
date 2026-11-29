// HTTP-level tests of the Hold'em room. Model calls never leave the machine: fetch is replaced
// by a stub that answers the OpenAI Responses endpoint and refuses every other host.
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import { registerGameDefaults } from "../src/platform/model-registry.js";
import * as room from "../src/rooms/holdem.js";

process.env.OPENAI_HOLDEM_API_KEY = "test-key";
const realFetch = globalThis.fetch;
const encoder = new TextEncoder();

function streamed(events) {
  const chunks = events.map((event) => encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
  return { ok: true, body: { getReader: () => ({ read: async () => (chunks.length ? { value: chunks.shift(), done: false } : { done: true }) }) } };
}

// A test may hold hand reviews back until it resolves this.
let reviewGate = null;

/** Checks when it can, folds otherwise, and "reasons" out loud about its own hole cards. */
globalThis.fetch = async (url, init) => {
  const href = String(url);
  if (href.startsWith("http://127.0.0.1")) return realFetch(url, init);
  if (href !== "https://api.openai.com/v1/responses") throw new Error(`blocked ${href}`);
  await new Promise((resolve) => setTimeout(resolve, 1));
  const request = JSON.parse(init.body);
  if (request.text.format.name === "holdem_hand_review") {
    await reviewGate;
    return streamed([{ type: "response.output_text.delta", delta: JSON.stringify({ review: "About the hand that just finished." }) }]);
  }
  const snapshot = JSON.parse(request.input);
  const action = snapshot.legal.actions.includes("check") ? "check" : "fold";
  return streamed([
    { type: "response.reasoning_summary_text.delta", delta: `I hold ${snapshot.actor.holeCards.join(" ")}.` },
    { type: "response.output_text.delta", delta: JSON.stringify({ action, target_total: null, explanation: `I ${action}.`, tableTalk: null }) },
  ]);
};

registerGameDefaults(room.id, room.defaults);
const app = express();
app.use(express.json());
room.register(app, { rootDir: process.cwd(), dataDir: null, results: null });
app.use((error, _request, response, _next) => response.status(error.status ?? 400).json({ error: error.message }));
const server = await new Promise((resolve) => {
  const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
});
const base = `http://127.0.0.1:${server.address().port}/api`;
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
    if (Date.now() - started > timeoutMs) throw new Error(`timed out; phase ${body?.phase}, hand ${body?.handNumber}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

test("the arena deals its own hands: next-hand is refused and the arena carries on", async () => {
  assert.equal((await call("POST", "/game", { gameMode: "arena", opponentCount: 2, arenaHandTarget: 5 })).status, 201);
  await waitFor((state) => state.phase === "hand_over" && state.handNumber === 1);
  const dealt = await call("POST", "/next-hand");
  assert.equal(dealt.status, 409);
  const later = await waitFor((state) => state.handNumber >= 2);
  assert.equal(later.aiError, null);
});

test("a human table never shows the AI seats' reasoning, which names their hole cards", async () => {
  const stream = await subscribe();
  try {
    const { status, body: opened } = await call("POST", "/game", { gameMode: "human", opponentCount: 2 });
    assert.equal(status, 201);
    assert.equal(opened.currentActorSeat, 0, "the human acts first");
    assert.equal((await call("POST", "/action", { action: "fold" })).status, 200);
    const done = await waitFor((state) => state.phase === "hand_over" && state.aiInsights.length > 0);
    const streamed = stream.events.filter((event) => event.type === "ai_stream").map((event) => event.payload);
    assert.ok(streamed.some((payload) => payload.phase === "completed"), "an AI seat acted");
    assert.equal(streamed.filter((payload) => payload.phase === "summary_delta").length, 0);
    assert.doesNotMatch(JSON.stringify(streamed), /I hold/);
    assert.doesNotMatch(JSON.stringify(done.aiInsights), /I hold/);
    assert.doesNotMatch(JSON.stringify(done.players.map((player) => player.lastReasoningSummary)), /I hold/);
    assert.match(done.aiInsights[0].summary, /^I (fold|check)\.$/, "the public rationale stands in");
  } finally {
    await stream.stop();
  }
});

test("arena spectators still read the reasoning live", async () => {
  const stream = await subscribe();
  try {
    assert.equal((await call("POST", "/game", { gameMode: "arena", opponentCount: 2, arenaHandTarget: 1 })).status, 201);
    const done = await waitFor((state) => state.aiInsights.length > 0);
    assert.match(done.aiInsights[0].summary, /^I hold /);
    assert.ok(stream.events.some((event) => event.type === "ai_stream" && event.payload.phase === "summary_delta"));
  } finally {
    await stream.stop();
  }
});

test("a review is labelled with the hand it reviews, even if the next hand is dealt meanwhile", async () => {
  assert.equal((await call("POST", "/game", { gameMode: "human", opponentCount: 2 })).status, 201);
  assert.equal((await call("POST", "/action", { action: "fold" })).status, 200);
  await waitFor((state) => state.phase === "hand_over" && state.handNumber === 1);
  let release;
  reviewGate = new Promise((resolve) => { release = resolve; });
  const review = call("POST", "/review", { seat: 1 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await call("POST", "/next-hand")).body.handNumber, 2);
  release();
  const { status, body } = await review;
  assert.equal(status, 200);
  assert.equal(body.review, "About the hand that just finished.");
  assert.equal(body.handNumber, 1);
});
