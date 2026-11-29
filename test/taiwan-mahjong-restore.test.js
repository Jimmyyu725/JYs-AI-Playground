// Restoring a saved Taiwan Mahjong table after a server restart, with the model call replaced (ctx.decide).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import { registerGameDefaults } from "../src/platform/model-registry.js";
import { ResultsStore } from "../src/platform/results-store.js";
import * as room from "../src/rooms/taiwan-mahjong.js";

const luna = { model: "gpt-6-luna", reasoningEffort: "low" };
const decide = async () => ({ output: { actionId: 1 }, tableTalk: null });
registerGameDefaults(room.id, room.defaults);
const servers = [];
test.after(() => servers.forEach((server) => server.close()));

/** Starts the room the way server.js does; a second call on the same data dir is a restart. */
async function start(dataDir) {
  const results = new ResultsStore(path.join(dataDir, "results.json"));
  const app = express();
  app.use(express.json());
  const hooks = room.register(app, { rootDir: process.cwd(), dataDir, results, decide });
  app.use((error, _request, response, _next) => response.status(error.status ?? 500).json({ error: error.message }));
  const server = await new Promise((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  servers.push(server);
  await hooks.onListen();
  const base = `http://127.0.0.1:${server.address().port}/api/taiwan-mahjong`;
  async function call(method, route, body) {
    const response = await fetch(`${base}${route}`, { method, headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() };
  }
  async function waitFor(predicate, timeoutMs = 15000) {
    const started = Date.now();
    for (;;) {
      const { body } = await call("GET", "/state");
      if (predicate(body)) return body;
      if (Date.now() - started > timeoutMs) throw new Error(`timed out; phase ${body?.phase}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  return { results, call, waitFor };
}

/** Waits until the background save holds the given phase. */
async function savedPhase(dataDir, phase) {
  const file = path.join(dataDir, "taiwan-mahjong-table.json");
  for (let attempt = 0; attempt < 250; attempt += 1) {
    try {
      const saved = JSON.parse(fs.readFileSync(file, "utf8"));
      if (saved?.state?.phase === phase) return saved;
    } catch {
      // Not written yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`the save never reached ${phase}`);
}

test("a finished table restored after a restart is not recorded on the ladder again", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tw-mahjong-restore-"));
  const before = await start(dataDir);
  assert.equal((await before.call("POST", "/game", { mode: "arena", length: "single", aiPlayers: [luna, luna, luna, { ...luna, reasoningEffort: "high" }] })).status, 201);
  await before.waitFor((state) => state.phase === "gameOver");
  assert.equal(before.results.ladder("taiwan-mahjong").matchCount, 1);
  await savedPhase(dataDir, "gameOver");

  const after = await start(dataDir);
  assert.equal((await after.call("GET", "/state")).body.phase, "gameOver");
  assert.equal((await after.call("POST", "/arena/pause")).status, 200);
  assert.equal((await after.call("POST", "/arena/resume")).status, 200);
  assert.equal(after.results.ladder("taiwan-mahjong").matchCount, 1);
});

test("an arena saved between hands comes back paused, and resuming deals the next hand", async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "tw-mahjong-restore-"));
  const before = await start(dataDir);
  assert.equal((await before.call("POST", "/game", { mode: "arena", length: "short", aiPlayers: [luna, luna, luna, luna] })).status, 201);
  await before.waitFor((state) => state.phase === "handOver" && state.handNumber === 1);
  assert.equal((await savedPhase(dataDir, "handOver")).arenaPaused, false);

  const after = await start(dataDir);
  const restored = (await after.call("GET", "/state")).body;
  assert.equal(restored.phase, "handOver");
  assert.equal(restored.arenaPaused, true, "the page offers Resume instead of a next hand that never comes");
  assert.equal((await after.call("POST", "/arena/resume")).status, 200);
  const next = await after.waitFor((state) => state.handNumber === 2, 10000);
  assert.equal(next.arenaPaused, false);
  await after.call("POST", "/arena/pause");
});
