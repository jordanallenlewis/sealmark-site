// githubBinLaunch: the launch line for a GitHub repo whose package.json has a `bin` (sealmark-site#127).
// Run from the repository root: node --test fleet/github-launch.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { githubBinLaunch } from "./github-launch.mjs";

test("one bin, or a string bin: the bare launch, as before", () => {
  assert.equal(githubBinLaunch("o/r", { bin: "./cli.js" }), "npx -y github:o/r");
  assert.equal(githubBinLaunch("o/r", { bin: { r: "./cli.js" } }), "npx -y github:o/r");
});

test("several bins, exactly one named for MCP: launch that bin", () => {
  assert.equal(githubBinLaunch("INK-Q/agy-fast", { bin: { "agy-fast": "./scripts/install.mjs", "agy-fast-mcp": "./dist/mcp-server.mjs" } }), "npx -y --package github:INK-Q/agy-fast agy-fast-mcp");
});

test("several bins, the package-named one stays the default when no bin says MCP", () => {
  assert.equal(githubBinLaunch("o/r", { bin: { r: "./a.js", other: "./b.js" } }), "npx -y github:o/r");
});

test("several MCP-named bins, or an unsafe bin name: no guess, the bare launch", () => {
  assert.equal(githubBinLaunch("o/r", { bin: { "a-mcp": "./a.js", "b-mcp": "./b.js" } }), "npx -y github:o/r");
  assert.equal(githubBinLaunch("o/r", { bin: { r: "./a.js", "x mcp; rm": "./b.js" } }), "npx -y github:o/r");
});

test("no bin: null", () => {
  assert.equal(githubBinLaunch("o/r", {}), null);
  assert.equal(githubBinLaunch("o/r", null), null);
});
