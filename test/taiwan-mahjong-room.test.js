// HTTP-level tests of the Taiwan Mahjong room with the model call replaced (ctx.decide).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { registerGameDefaults } from "../src/platform/model-registry.js";
import { ResultsStore } from "../src/platform/results-store.js";
import * as room from "../src/rooms/taiwan-mahjong.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tw-mahjong-room-"));
const results = new ResultsStore(path.join(dataDir, "results.json"));
let failNext = 0;
const calls = [];
async function decide(request, callbacks = {}) {
  calls.push(request);
  if (failNext > 0) {
    failNext -= 1;
    throw new Error("upstream timeout");
  }
  // Like a real model, the reasoning talks about the seat's own concealed tiles.
  const reasoningSummary = `I hold ${request.input.you.hand.join(" ")}.`;
  callbacks.onStatus?.(`Thinking in ${request.input.phase}`);
  callbacks.onSummaryDelta?.(reasoningSummary);
  return { output: { actionId: 1 }, tableTalk: calls.length % 9 === 0 ? "Pour me another glass." : null, reasoningSummary };
}

// Hand reviews go through the real gateway: this stub answers them without leaving the machine,
// and a test may hold them back until it resolves reviewGate.
process.env.OPENAI_TAIWAN_MAHJONG_API_KEY = "test-key";
const realFetch = globalThis.fetch;
let reviewGate = null;
globalThis.fetch = async (url, init) => {
  const href = String(url);
  if (href.startsWith("http://127.0.0.1")) return realFetch(url, init);
  if (href !== "https://api.openai.com/v1/responses") throw new Error(`blocked ${href}`);
  await reviewGate;
  const event = { type: "response.output_text.delta", delta: JSON.stringify({ review: "About the hand that just finished." }) };
  const chunks = [new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)];
  return { ok: true, body: { getReader: () => ({ read: async () => (chunks.length ? { value: chunks.shift(), done: false } : { done: true }) }) } };
};

registerGameDefaults(room.id, room.defaults);
const app = express();
app.use(express.json());
room.register(app, { rootDir: process.cwd(), dataDir, results, decide });
app.use((error, _request, response, _next) => response.status(error.status ?? 500).json({ error: error.message }));
const server = await new Promise((resolve) => {
  const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
});
const base = `http://127.0.0.1:${server.address().port}/api/taiwan-mahjong`;
test.after(() => server.close());

async function call(method, route, body) {
  const response = await fetch(`${base}${route}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: response.status, body: await response.json() };
}

/** Subscribes to the room's event stream like the page does and collects every event. */
async function subscribe() {
  const controller = new AbortController();
  const response = await fetch(`${base}/events`, { signal: controller.signal });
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

async function waitFor(predicate, timeoutMs = 15000) {
  const started = Date.now();
  for (;;) {
    const { body } = await call("GET", "/state");
    if (predicate(body)) return body;
    if (Date.now() - started > timeoutMs) throw new Error(`timed out; phase ${body?.phase}, toAct ${body?.seatsToAct}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const luna = { model: "gpt-6-luna", reasoningEffort: "low" };

test("an unknown model is a 400, not a crash", async () => {
  const { status, body } = await call("POST", "/game", { mode: "arena", aiPlayers: [{ model: "gpt-0" }] });
  assert.equal(status, 400);
  assert.match(body.error, /Unsupported model/);
});

test("an arena hand plays to the end through the AI loop and lands on the ladder once", async () => {
  const { status, body } = await call("POST", "/game", { mode: "arena", length: "single", aiPlayers: [luna, luna, luna, { ...luna, characterId: "hana" }] });
  assert.equal(status, 201);
  assert.equal(body.players[3].character.id, "hana");
  assert.equal(new Set(body.players.map((player) => player.character.id)).size, 4, "four distinct characters");
  const done = await waitFor((state) => state.phase === "gameOver");
  assert.equal(done.scores.reduce((sum, score) => sum + score, 0), 0);
  assert.equal(done.standings.length, 4);
  const ladder = results.ladder("taiwan-mahjong");
  assert.equal(ladder.matchCount, 1);
  assert.equal(ladder.recentMatches[0].mode, "arena");
  await call("GET", "/state");
  assert.equal(results.ladder("taiwan-mahjong").matchCount, 1, "a finished table is recorded once");
  // Saves are written in order in the background; the last one holds the finished table.
  let saved = null;
  for (let attempt = 0; attempt < 100 && saved?.state?.phase !== "gameOver"; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    saved = JSON.parse(fs.readFileSync(path.join(dataDir, "taiwan-mahjong-table.json"), "utf8"));
  }
  assert.equal(saved.state.phase, "gameOver", "the table is saved for resume");
});

test("a human table waits for the human, rejects illegal moves, and pauses on an AI failure until retried", async () => {
  const { body: opened } = await call("POST", "/game", { mode: "human-vs-ai", humanName: "Jay", aiPlayers: [luna, luna, luna] });
  assert.equal(opened.humanSeat, 0);
  assert.equal(opened.players[0].name, "Jay");
  assert.equal(opened.players[1].hand, null, "opponents' hands stay hidden");
  assert.deepEqual(opened.seatsToAct, [0]);

  const illegal = await call("POST", "/action", { action: { type: "discard", tile: "ZZ" } });
  assert.equal(illegal.status, 400);
  assert.equal((await call("POST", "/next-hand")).status, 409);
  assert.equal((await call("POST", "/review", { seat: 1 })).status, 409);

  failNext = 1;
  const discard = opened.humanActions.find((action) => action.type === "discard");
  assert.equal((await call("POST", "/action", { action: discard })).status, 200);
  const paused = await waitFor((state) => state.aiError);
  assert.match(paused.aiError.message, /upstream timeout/);
  assert.equal((await call("POST", "/retry-ai")).status, 200);
  const back = await waitFor((state) => state.seatsToAct.includes(0) || ["handOver", "gameOver"].includes(state.phase));
  assert.equal(back.aiError, null);
});

test("a human table never shows the AI seats' reasoning, which names their concealed tiles", async () => {
  const stream = await subscribe();
  try {
    const { body: opened } = await call("POST", "/game", { mode: "human-vs-ai", aiPlayers: [luna, luna, luna] });
    // Play the human seat (pass on claims, discard otherwise) to the end of the hand; the
    // insights reach the human only then.
    let state = opened;
    while (!["handOver", "gameOver"].includes(state.phase)) {
      if (state.humanActions.length) {
        assert.equal(state.players[1].hand, null, "opponents' hands stay hidden");
        assert.deepEqual(state.aiInsights, [], "no AI insight during the hand");
        const action = state.humanActions.find((option) => option.type === "pass") ?? state.humanActions.find((option) => option.type === "discard") ?? state.humanActions[0];
        assert.equal((await call("POST", "/action", { action })).status, 200);
      }
      state = await waitFor((next) => next.humanActions.length > 0 || ["handOver", "gameOver"].includes(next.phase));
    }
    assert.ok(state.aiInsights.length > 0, "the AI seats acted");
    assert.equal(stream.events.filter((event) => event.type === "ai_stream" && event.payload.phase === "summary_delta").length, 0);
    assert.equal(stream.events.filter((event) => event.type === "ai_move").length, 0, "action labels go to arena spectators only");
    const statuses = stream.events.filter((event) => event.type === "ai_stream" && event.payload.phase === "status").map((event) => event.payload.status);
    assert.ok(statuses.includes("Thinking in discard"), "own turns still report their status");
    assert.ok(!statuses.some((status) => /claim|robKong/.test(status)), "no event names a seat asked in a claim window");
    assert.doesNotMatch(JSON.stringify(state.aiInsights), /I hold/);
  } finally {
    await stream.stop();
  }
});

test("arena spectators still read the reasoning live", async () => {
  const stream = await subscribe();
  try {
    assert.equal((await call("POST", "/game", { mode: "arena", length: "single", aiPlayers: [luna, luna, luna, luna] })).status, 201);
    const played = await waitFor((state) => state.aiInsights.length > 0);
    assert.match(played.aiInsights[0].summary, /^I hold /);
    assert.ok(stream.events.some((event) => event.type === "ai_stream" && event.payload.phase === "summary_delta"));
    assert.ok(stream.events.some((event) => event.type === "ai_move"));
  } finally {
    await call("POST", "/arena/pause");
    await stream.stop();
  }
});

test("a review is labelled with the hand it reviews, even if the next hand is dealt meanwhile", async () => {
  assert.equal((await call("POST", "/game", { mode: "arena", length: "short", aiPlayers: [luna, luna, luna, luna] })).status, 201);
  await waitFor((state) => state.phase === "handOver" && state.handNumber === 1);
  assert.equal((await call("POST", "/arena/pause")).status, 200);
  let release;
  reviewGate = new Promise((resolve) => { release = resolve; });
  const review = call("POST", "/review", { seat: 0 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal((await call("POST", "/next-hand")).body.handNumber, 2);
  release();
  const { status, body } = await review;
  assert.equal(status, 200);
  assert.equal(body.review, "About the hand that just finished.");
  assert.equal(body.handNumber, 1);
});
