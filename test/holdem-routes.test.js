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

/** Checks when it can, folds otherwise, and "reasons" out loud about its own hole cards. */
globalThis.fetch = async (url, init) => {
  const href = String(url);
  if (href.startsWith("http://127.0.0.1")) return realFetch(url, init);
  if (href !== "https://api.openai.com/v1/responses") throw new Error(`blocked ${href}`);
  const snapshot = JSON.parse(JSON.parse(init.body).input);
  const action = snapshot.legal.actions.includes("check") ? "check" : "fold";
  const events = [
    { type: "response.reasoning_summary_text.delta", delta: `I hold ${snapshot.actor.holeCards.join(" ")}.` },
    { type: "response.output_text.delta", delta: JSON.stringify({ action, target_total: null, explanation: `I ${action}.`, tableTalk: null }) },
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
