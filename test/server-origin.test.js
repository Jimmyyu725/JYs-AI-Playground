// The real server.js on a free port with an empty data dir: pages from other sites may not change state.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";

const port = await new Promise((resolve, reject) => {
  const listener = net.createServer();
  listener.once("error", reject);
  listener.listen(0, "127.0.0.1", () => {
    const { port: free } = listener.address();
    listener.close(() => resolve(free));
  });
});
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jys-origin-"));
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(OPENAI|DEEPSEEK)_/.test(name)));
const server = spawn(process.execPath, ["server.js"], {
  cwd: new URL("..", import.meta.url),
  env: { ...env, PORT: String(port), HOST: "127.0.0.1", PLAYGROUND_DATA_DIR: dataDir },
  stdio: "ignore",
});
test.after(() => server.kill());

function request(method, route, headers = {}) {
  return new Promise((resolve, reject) => {
    const outgoing = http.request({ host: "127.0.0.1", port, method, path: route, headers }, (response) => {
      response.resume();
      response.on("end", () => resolve(response.statusCode));
    });
    outgoing.on("error", reject);
    outgoing.end();
  });
}

for (let attempt = 0; ; attempt += 1) {
  try {
    if ((await request("GET", "/api/health")) === 200) break;
  } catch (error) {
    if (attempt > 100) throw error;
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
}

// With no Go table yet, a request that gets past the origin check is a 409 from the room itself.
const route = "/api/go/arena/pause";

test("a state-changing request from another site's page is refused", async () => {
  assert.equal(await request("POST", route, { Origin: "https://evil.example", "Content-Type": "text/plain" }), 403);
  assert.equal(await request("POST", route, { Origin: "null" }), 403);
});

test("the hall's own pages, behind the proxy or not, and clients without Origin still get through", async () => {
  assert.equal(await request("POST", route, { Origin: `http://127.0.0.1:${port}` }), 409);
  assert.equal(await request("POST", route, { Origin: "https://play.example.com", "X-Forwarded-Host": "play.example.com" }), 409);
  assert.equal(await request("POST", route), 409);
  assert.equal(await request("GET", "/api/go/state", { Origin: "https://evil.example" }), 200);
});
