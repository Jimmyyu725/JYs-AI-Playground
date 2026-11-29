import assert from "node:assert/strict";
import { AI_CHARACTERS } from "../src/platform/characters.js";
import test from "node:test";
import { GoGame } from "../src/games/go-game.js";

function play(game, color, row, column) {
  game.applyAction(color, "place", row, column);
}

test("starts a 9x9 human Go game with authoritative public state", () => {
  const game = new GoGame({ humanName: "Player", boardSize: 9 });
  const state = game.publicState();
  assert.equal(state.boardSize, 9);
  assert.equal(state.currentColor, "black");
  assert.equal(state.humanCanAct, true);
  assert.equal(state.board.flat().every((cell) => cell === null), true);
  assert.equal(state.noLocalFallback, true);
});

test("captures a surrounded stone and records prisoner count", () => {
  const game = new GoGame({ boardSize: 9 });
  play(game, "black", 0, 1);
  play(game, "white", 0, 0);
  play(game, "black", 1, 0);
  assert.equal(game.board[0], null);
  assert.equal(game.captures.black, 1);
});

test("rejects suicide", () => {
  const game = new GoGame({ boardSize: 9 });
  play(game, "black", 8, 8);
  play(game, "white", 0, 1);
  play(game, "black", 8, 7);
  play(game, "white", 1, 0);
  assert.throws(() => play(game, "black", 0, 0), /Suicide/);
});

test("enforces positional superko on an immediate recapture", () => {
  const game = new GoGame({ boardSize: 9 });
  play(game, "black", 0, 1);
  play(game, "white", 1, 1);
  play(game, "black", 1, 0);
  play(game, "white", 0, 2);
  play(game, "black", 2, 1);
  play(game, "white", 2, 2);
  play(game, "black", 8, 8);
  play(game, "white", 1, 3);
  play(game, "black", 1, 2);
  assert.throws(() => play(game, "white", 1, 1), /superko/);
});

test("a stone with no liberties of its own is legal when it captures", () => {
  const game = new GoGame({ boardSize: 9 });
  play(game, "black", 1, 0);
  play(game, "white", 0, 0);
  play(game, "black", 8, 8);
  play(game, "white", 0, 2);
  play(game, "black", 8, 7);
  play(game, "white", 1, 1);
  // B9 touches only white stones, but filling it takes A9's last liberty and frees A9 for black.
  play(game, "black", 0, 1);
  assert.equal(game.board[0], null);
  assert.equal(game.board[1], "black");
  assert.equal(game.captures.black, 1);
});

test("a multi-stone group is captured whole", () => {
  const game = new GoGame({ boardSize: 9 });
  play(game, "black", 1, 0);
  play(game, "white", 0, 0);
  play(game, "black", 1, 1);
  play(game, "white", 0, 1);
  play(game, "black", 0, 2);
  assert.equal(game.board[0], null);
  assert.equal(game.board[1], null);
  assert.equal(game.captures.black, 2);
});

test("empty points that touch both colours are neutral under area scoring", () => {
  const game = new GoGame({ boardSize: 9, komi: 7.5 });
  // A black wall on row 5 and a white wall on row 7 leave row 6 touching both colours.
  for (let column = 0; column < 9; column += 1) {
    play(game, "black", 4, column);
    play(game, "white", 6, column);
  }
  const scores = game.scorePosition();
  // Black: 9 stones + rows 1-4 (36); white: 9 stones + rows 8-9 (18) + komi; row 6 is nobody's.
  assert.deepEqual(scores, { black: 45, white: 34.5 });
  assert.equal(game.territoryOwners().slice(45, 54).every((owner) => owner === null), true);
});

test("two passes end the game with Chinese area scoring and komi", () => {
  const game = new GoGame({ boardSize: 9, komi: 7.5 });
  game.applyAction("black", "pass");
  game.applyAction("white", "pass");
  assert.equal(game.phase, "complete");
  assert.deepEqual(game.result, {
    winner: "white",
    reason: "score",
    margin: 7.5,
    scores: { black: 0, white: 7.5 },
  });
});

test("AI vs AI exposes both model configurations and public personas", () => {
  const game = new GoGame({
    gameMode: "arena",
    arenaPaused: true,
    aiPlayers: [
      { model: "gpt-6.1-sol", reasoningEffort: "max", characterId: AI_CHARACTERS[0].id },
      { model: "gpt-6-luna", reasoningEffort: "none", characterId: AI_CHARACTERS[2].id },
    ],
  });
  const state = game.publicState();
  assert.equal(state.model, "mixed");
  assert.equal(state.players.every((player) => !player.isHuman), true);
  const snapshot = game.aiSnapshot();
  assert.equal(snapshot.players.length, 2);
  assert.equal(snapshot.players[1].personality, AI_CHARACTERS[2].personality);
  assert.equal(snapshot.legalPlacements.length, 81);
});

test("serializes and restores a complete authoritative Go game", () => {
  const game = new GoGame({
    gameMode: "arena",
    arenaPaused: true,
    boardSize: 9,
    aiPlayers: [
      { model: "gpt-6-luna", reasoningEffort: "low" },
      { model: "gpt-6.1-terra", reasoningEffort: "medium" },
    ],
  });
  play(game, "black", 0, 0);
  play(game, "white", 1, 0);
  game.recordAIInsight("black", {
    summary: "A public summary",
    summarySource: "openai_reasoning_summary",
    explanation: "A public explanation",
    latencyMs: 1234,
    action: "place",
  });
  game.aiThinking = { color: "black", status: "In flight" };

  const savedAt = "2026-07-28T22:00:00.000Z";
  const restored = GoGame.fromSave(game.toSave(savedAt));
  const state = restored.publicState();
  assert.equal(state.moveNumber, 2);
  assert.deepEqual(state.board, game.publicState().board);
  assert.deepEqual(state.captures, game.captures);
  assert.equal(state.players[0].aiConfig.model, "gpt-6-luna");
  assert.equal(state.players[1].aiConfig.reasoningEffort, "medium");
  assert.equal(state.aiInsights.length, 1);
  assert.equal(state.aiThinking, null);
  assert.deepEqual(state.save, { savedAt, error: null, restored: true });
  assert.equal(restored.positionHistory.size, game.positionHistory.size);
});

test("the review record and kifu numbers keep the opening of a game longer than the event log", () => {
  const game = new GoGame({
    gameMode: "arena",
    arenaPaused: true,
    boardSize: 19,
    aiPlayers: [
      { model: "gpt-6-luna", reasoningEffort: "low" },
      { model: "gpt-6-luna", reasoningEffort: "low" },
    ],
  });
  // 240 moves: black places on points of one checkerboard colour (so nothing is ever captured), white passes.
  const points = [];
  for (let row = 0; row < 19; row += 1) for (let column = 0; column < 19; column += 1) if ((row + column) % 2 === 0) points.push([row, column]);
  for (let move = 0; move < 120; move += 1) {
    play(game, "black", ...points[move]);
    game.applyAction("white", "pass");
  }
  game.applyAction("black", "resign");
  assert.ok(game.logs.length < 242, "the event log itself stays capped");

  const check = (current) => {
    const record = current.reviewSnapshot("black").moveRecord;
    assert.equal(record.length, 241, "240 moves and the result");
    assert.match(record[0], /plays A19/);
    assert.match(record.at(-1), /resigns/);
    const state = current.publicState();
    assert.equal(state.moves.length, 240);
    assert.deepEqual(state.moves[0], { moveNumber: 1, color: "black", row: 0, column: 0 });
  };
  check(game);
  check(GoGame.fromSave(JSON.parse(JSON.stringify(game.toSave()))));
});

test("rejects a Go save whose current board is missing from superko history", () => {
  const game = new GoGame({ boardSize: 9 });
  play(game, "black", 0, 0);
  const payload = game.toSave();
  payload.state.positionHistory = [".".repeat(81)];
  assert.throws(() => GoGame.fromSave(payload), /current board is absent/);
});
