// HTTP-level tests of the Draw & Guess room. Model calls never leave the machine: fetch is
// replaced by a stub that answers the OpenAI Responses endpoint and refuses every other host.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { applyAction, createDrawGuessGame, toSave } from "../src/games/draw-guess/engine.js";
import { encodePng } from "../src/games/draw-guess/png-blur.js";
import { registerGameDefaults } from "../src/platform/model-registry.js";
import { ResultsStore } from "../src/platform/results-store.js";
import * as room from "../src/rooms/draw-guess.js";

process.env.OPENAI_DRAW_GUESS_API_KEY = "test-key";
const realFetch = globalThis.fetch;
const encoder = new TextEncoder();
const picture = encodePng({ width: 64, height: 64, rgb: new Uint8Array(64 * 64 * 3).map((_, index) => (index % 7) * 40) });
// A test sets this to answer decisions: (view, attempt) => { choice, text, tableTalk }.
let answer = null;
let attempts = 0;
globalThis.fetch = async (url, init) => {
  const href = String(url);
  if (href.startsWith("http://127.0.0.1")) return realFetch(url, init);
  if (href === "https://api.openai.com/v1/images/generations") return { ok: true, json: async () => ({ data: [{ b64_json: picture.toString("base64") }] }) };
  if (href !== "https://api.openai.com/v1/responses" || !answer) throw new Error(`blocked ${href}`);
  await new Promise((resolve) => setTimeout(resolve, 1));
  attempts += 1;
  const output = answer(JSON.parse(JSON.parse(init.body).input), attempts);
  const chunks = [encoder.encode(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: JSON.stringify(output) })}\n\n`)];
  return { ok: true, body: { getReader: () => ({ read: async () => (chunks.length ? { value: chunks.shift(), done: false } : { done: true }) }) } };
};

const luna = { model: "gpt-6-luna", reasoningEffort: "low" };
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "draw-guess-routes-"));
const results = new ResultsStore(path.join(dataDir, "results.json"));

/** A finished two-seat arena on disk whose result is already on the ladder, as before a restart. */
function saveFinishedArena() {
  const players = [{ name: "Vesper", characterId: "vesper" }, { name: "Rook", characterId: "rook" }];
  let state = createDrawGuessGame({ seats: players.map((player, seat) => ({ id: `ai-${player.characterId}`, name: player.name, kind: "ai", characterId: player.characterId, seat })), rotations: 1, firstDrawerSeat: 0 }, { now: 1000 });
  let now = 1000;
  const step = (action, wait = 1) => {
    now += wait;
    state = applyAction(state, action, { now }).state;
  };
  for (let turn = 0; turn < 2; turn += 1) {
    step({ type: "choose_word", seat: state.round.drawerSeat, optionIndex: 0 });
    step({ type: "tick" }, state.config.promptTimeoutMs + 1);
    step({ type: "next_round" });
  }
  assert.equal(state.phase, "game_over");
  fs.mkdirSync(path.join(dataDir, "draw-guess"), { recursive: true });
  fs.writeFileSync(path.join(dataDir, "draw-guess", "table.json"), JSON.stringify({
    save: toSave(state),
    mode: "arena",
    imageQuality: "low",
    players: players.map((player) => ({ isHuman: false, name: player.name, characterId: player.characterId, aiConfig: luna })),
    log: [],
    tableTalk: [],
    heldTalk: [],
  }));
  results.recordMatch({ gameId: "draw-guess", mode: "arena", participants: players.map((player) => ({ kind: "ai", ...player, ...luna, place: 1 })) });
}

saveFinishedArena();
registerGameDefaults(room.id, room.defaults);
const app = express();
app.use(express.json());
const hooks = room.register(app, { rootDir: process.cwd(), dataDir, results });
app.use((error, _request, response, _next) => response.status(error.status ?? 500).json({ error: error.message }));
const server = await new Promise((resolve) => {
  const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
});
hooks.onListen();
const base = `http://127.0.0.1:${server.address().port}/api/draw-guess`;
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
    if (Date.now() - started > timeoutMs) throw new Error(`timed out; phase ${body?.view?.phase}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Opens a human-vs-AI table where the AI draws first, answering its model calls with `drawer`. */
async function aiDrawsFirst(drawer) {
  answer = drawer;
  attempts = 0;
  assert.equal((await call("POST", "/game", { mode: "human-vs-ai", aiCount: 1, firstDrawerSeat: 1 })).status, 201);
}

const choose = { choice: 1, text: null, tableTalk: null };
const describe = { choice: 1, text: "A blorpish zingle beside a quaffy flimbor.", tableTalk: null };

test("a finished game restored after a restart is not recorded on the ladder again", async () => {
  const { body: restored } = await call("GET", "/state");
  assert.equal(restored.view.phase, "game_over");
  assert.equal((await call("POST", "/review", { seat: 0 })).status, 502, "the review itself fails: the network is blocked");
  assert.equal((await call("POST", "/arena/pause")).status, 200);
  assert.equal(results.ladder("draw-guess").matchCount, 1);
});

test("the human guesser cannot fetch the sharp picture under another name", async () => {
  await aiDrawsFirst((view) => (view.drawing?.secretWord ? describe : choose));
  const guessing = await waitFor((state) => state.view.phase === "guessing");
  const name = JSON.stringify(guessing.view).match(/\/api\/draw-guess\/image\/([a-z0-9-]+\.png)/)[1];
  const original = fs.readFileSync(path.join(dataDir, "draw-guess", "images", name));
  const blurred = await realFetch(`${base}/image/${name}`);
  assert.equal(blurred.headers.get("cache-control"), "no-store");
  assert.notDeepEqual(Buffer.from(await blurred.arrayBuffer()), original);
  for (const alias of [`x%2F${name}`, `%2F${name}`, `..%2F${name}`]) {
    const response = await realFetch(`${base}/image/${alias}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.notDeepEqual(bytes, original, `${alias} served the sharp original`);
    assert.equal(response.status, 404);
  }
});

test("a drawer whose last answer leaks the word in table talk does not show the word to the human guesser", async () => {
  let word = null;
  await aiDrawsFirst((view) => {
    if (!view.drawing?.secretWord) return choose;
    word = view.drawing.secretWord;
    return { ...describe, tableTalk: `Nobody will ever guess my ${word}!` };
  });
  const paused = await waitFor((state) => state.aiError);
  assert.equal(attempts, 4, "one choice, then three rejected descriptions");
  assert.equal(paused.view.phase, "prompting");
  const leaks = new RegExp(`\\b${word}\\b`, "i");
  assert.doesNotMatch(paused.aiError.message, leaks);
  for (const entry of paused.log) assert.doesNotMatch(entry.text, leaks);
});

const modules = {
  express: import.meta.resolve("express"),
  registry: new URL("../src/platform/model-registry.js", import.meta.url).href,
  results: new URL("../src/platform/results-store.js", import.meta.url).href,
  png: new URL("../src/games/draw-guess/png-blur.js", import.meta.url).href,
  room: new URL("../src/rooms/draw-guess.js", import.meta.url).href,
};

// Runs in a child process so a starved event loop fails the test by timeout instead of hanging it.
const deadlineScenario = `
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const modules = ${JSON.stringify(modules)};
const { default: express } = await import(modules.express);
const { registerGameDefaults } = await import(modules.registry);
const { ResultsStore } = await import(modules.results);
const { encodePng } = await import(modules.png);
const room = await import(modules.room);

process.env.OPENAI_DRAW_GUESS_API_KEY = "test-key";
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;
const realFetch = globalThis.fetch;
let release = null;
globalThis.fetch = async (url, init) => {
  const href = String(url);
  if (href.startsWith("http://127.0.0.1")) return realFetch(url, init);
  if (href !== "https://api.openai.com/v1/responses") throw new Error("blocked " + href);
  await new Promise((resolve) => { release = resolve; });
  const text = "data: " + JSON.stringify({ type: "response.output_text.delta", delta: JSON.stringify({ choice: 1, text: "apple", tableTalk: null }) }) + "\\n\\n";
  let sent = false;
  return { ok: true, body: { getReader: () => ({ read: async () => (sent ? { done: true } : (sent = true, { value: new TextEncoder().encode(text), done: false })) }) } };
};

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "draw-guess-deadline-"));
registerGameDefaults(room.id, room.defaults);
const app = express();
app.use(express.json());
const hooks = room.register(app, { rootDir: process.cwd(), dataDir, results: new ResultsStore(path.join(dataDir, "results.json")) });
const server = await new Promise((resolve) => { const listening = app.listen(0, "127.0.0.1", () => resolve(listening)); });
hooks.onListen();
const base = "http://127.0.0.1:" + server.address().port + "/api/draw-guess";
const post = async (route, body, type = "application/json") => (await realFetch(base + route, { method: "POST", headers: { "Content-Type": type }, body: type === "application/json" ? JSON.stringify(body) : body })).json();

await post("/game", { mode: "human-vs-ai", aiCount: 1, firstDrawerSeat: 0, roundSeconds: 45 });
await post("/action", { type: "choose_word", optionIndex: 0 });
await post("/sketch", encodePng({ width: 16, height: 16, rgb: new Uint8Array(16 * 16 * 3).fill(90) }), "image/png");
while (!release) await new Promise((resolve) => setTimeout(resolve, 5));
// The guesser's answer lands just after the round's deadline, before the next tick ends the round.
offset = 45_000 + 50;
release();
for (;;) {
  await new Promise((resolve) => setTimeout(resolve, 50));
  const state = await (await realFetch(base + "/state")).json();
  if (state.view.phase !== "guessing") {
    console.log("phase " + state.view.phase);
    process.exit(0);
  }
}
`;

test("an AI answer that lands after the guessing deadline does not starve the event loop", () => {
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", deadlineScenario], { cwd: new URL("..", import.meta.url), encoding: "utf8", timeout: 20_000 });
  assert.equal(run.signal, null, `the room stopped answering (killed by ${run.signal}); stderr: ${run.stderr}`);
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /phase round_over/);
});
