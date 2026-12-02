// mcp-signals.mjs reads public files for the not-mcp-server reason. Run from the repository root: node --test fleet/mcp-signals.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { mcpSignals, notMcpServer, readSigns, refresh, requirementName, pythonDependencyNames, pythonScriptNames, registryTargets } from "./mcp-signals.mjs";
import { buildNotGraded } from "./not-graded.mjs";

// A fetch over a fixed map of url -> body (object = JSON, string = text); any other url is a 404; "ERR" is a 500.
const fakeFetch = (files) => async (url) => {
  const f = files[url];
  if (f === undefined) return { ok: false, status: 404, text: async () => "" };
  if (f === "ERR") return { ok: false, status: 500, text: async () => "" };
  return { ok: true, status: 200, text: async () => (typeof f === "string" ? f : JSON.stringify(f)) };
};
const raw = (repo, file) => `https://raw.githubusercontent.com/${repo}/HEAD/${file}`;

// The three shapes measured on site#127 (comment 7341870428).
const BRIGHTDATA = { // SDK + mcp bin + README text: must not move
  "https://registry.npmjs.org/@brightdata%2Fmcp": { "dist-tags": { latest: "1.0.0" }, readme: "# Bright Data MCP\nUse it as an MCP server.", versions: { "1.0.0": { name: "@brightdata/mcp", bin: { "brightdata-mcp": "server.js" }, dependencies: { "@modelcontextprotocol/sdk": "^1" } } } },
};
const MD2WECHAT = { // no SDK, a non-mcp bin, no MCP text: must move
  [raw("geekjourneyx/md2wechat-skill", "package.json")]: { name: "md2wechat", bin: { md2wechat: "bin/md2wechat" }, dependencies: { commander: "^12" } },
  [raw("geekjourneyx/md2wechat-skill", "README.md")]: "# md2wechat\nConvert markdown to a WeChat article.",
};
const GEMINI_CLI = { // SDK dep + README section: must NOT move. KNOWN CLIENT-SIDE MISS: gemini-cli is an MCP client, so it keeps its current reason.
  [raw("google-gemini/gemini-cli", "package.json")]: { name: "gemini", bin: { gemini: "bundle/gemini.js" }, dependencies: { "@modelcontextprotocol/sdk": "^1" } },
  [raw("google-gemini/gemini-cli", "README.md")]: "# Gemini CLI\n## Using MCP Servers\nConfigure servers in settings.",
};

test("brightdata-shaped (all three signs) is read and shows signs, so it does not move", async () => {
  const s = await readSigns({ ecosystem: "npm", name: "@brightdata/mcp" }, fakeFetch(BRIGHTDATA));
  assert.deepEqual(s, { read: true, sdk: true, mcpBin: true, readme: true });
  assert.equal(notMcpServer(s), false);
});

test("md2wechat-shaped (no SDK, non-mcp bin, no MCP text) is read with no sign, so it moves", async () => {
  const s = await readSigns({ ecosystem: "github", name: "geekjourneyx/md2wechat-skill" }, fakeFetch({ ...MD2WECHAT, [raw("geekjourneyx/md2wechat-skill", "pyproject.toml")]: undefined }));
  assert.deepEqual(s, { read: true, sdk: false, mcpBin: false, readme: false });
  assert.equal(notMcpServer(s), true);
});

test("gemini-cli-shaped (SDK dependency and a README section) does not move: a known client-side miss", async () => {
  const s = await readSigns({ ecosystem: "github", name: "google-gemini/gemini-cli" }, fakeFetch(GEMINI_CLI));
  assert.equal(s.read, true);
  assert.equal(s.sdk, true);
  assert.equal(s.readme, true);
  assert.equal(notMcpServer(s), false);
});

test("one sign alone keeps a server where it is", () => {
  assert.equal(mcpSignals({ dependencies: ["fastmcp"] }).sdk, true);
  assert.equal(mcpSignals({ dependencies: ["MCP"] }).sdk, true);
  assert.equal(mcpSignals({ bins: ["my-mcp-server"] }).mcpBin, true);
  assert.equal(mcpSignals({ readme: "speaks the Model Context Protocol" }).readme, true);
  assert.equal(mcpSignals({ readme: "a tool for mcpherson" }).readme, false);
  assert.equal(mcpSignals({ dependencies: ["express"], bins: ["serve"], readme: "A web server." }).sdk, false);
});

test("any public file unread means never reclassified", async () => {
  const gh = { ecosystem: "github", name: "o/r" };
  // README missing
  assert.equal((await readSigns(gh, fakeFetch({ [raw("o/r", "package.json")]: { name: "x" } }))).read, false);
  // no manifest at all
  assert.equal((await readSigns(gh, fakeFetch({ [raw("o/r", "README.md")]: "hi" }))).read, false);
  // a failed request (500) is not a 404
  assert.equal((await readSigns(gh, fakeFetch({ [raw("o/r", "package.json")]: "ERR", [raw("o/r", "README.md")]: "hi" }))).read, false);
  // npm package with no readme text
  const noReadme = { "https://registry.npmjs.org/p": { "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": { name: "p" } } } };
  assert.equal((await readSigns({ ecosystem: "npm", name: "p" }, fakeFetch(noReadme))).read, false);
  // a PyPI package whose repository is not on GitHub: its scripts cannot be read
  const py = { "https://pypi.org/pypi/q/json": { info: { name: "q", description: "d", requires_dist: [], project_urls: { Home: "https://example.com" } } } };
  assert.equal((await readSigns({ ecosystem: "pypi", name: "q" }, fakeFetch(py))).read, false);
  // unread entries are never retyped, whatever their sign fields say
  assert.equal(notMcpServer({ read: false, sdk: null, mcpBin: null, readme: null }), false);
  assert.equal(notMcpServer({ read: false, sdk: false, mcpBin: false, readme: false }), false);
  assert.equal(notMcpServer(undefined), false);
});

test("python names, extras and scripts are read from text", () => {
  assert.equal(requirementName("mcp[cli]>=1.2; python_version>'3.9'"), "mcp");
  assert.equal(requirementName("Fast_MCP==2"), "fast-mcp");
  assert.deepEqual(pythonDependencyNames({ requiresDist: ["mcp[cli]>=1"], pyproject: 'dependencies = [\n "httpx>=0.2",\n "fastmcp"\n]' }).sort(), ["fastmcp", "httpx", "mcp"]);
  assert.deepEqual(pythonScriptNames('[project]\nname="a"\n[project.scripts]\nmy-mcp = "a:main"\nother = "a:o"\n[tool.x]\nk = 1'), ["my-mcp", "other"]);
});

test("buildNotGraded: a fully read server with no sign becomes not-mcp-server; the rest keep their reason", () => {
  const fail = (id, error) => ({ id, version: "1.0.0", testedAt: "2026-12-01", status: "failed", error });
  const exited = "could not start or talk to the server: MCP error -32000: Connection closed (server stderr: )";
  const out = buildNotGraded({
    history: [fail("moves", exited), fail("brightdata", exited), fail("gemini", exited), fail("unread", exited), fail("none", exited), fail("ours", "no report"), fail("timeout", "the server did not answer initialize within 60 s (--connect-timeout).")],
    graded: [],
    signals: {
      moves: { read: true, sdk: false, mcpBin: false, readme: false },
      brightdata: { read: true, sdk: true, mcpBin: true, readme: true },
      gemini: { read: true, sdk: true, mcpBin: false, readme: true },
      unread: { read: false, sdk: null, mcpBin: null, readme: null },
      ours: { read: true, sdk: false, mcpBin: false, readme: false },
      timeout: { read: true, sdk: false, mcpBin: false, readme: false },
    },
  });
  const by = Object.fromEntries(out.servers.map((s) => [s.id, s.reason]));
  assert.equal(by.moves, "not-mcp-server");
  assert.equal(by.timeout, "not-mcp-server");
  assert.equal(by.brightdata, "exited-no-error");
  assert.equal(by.gemini, "exited-no-error");
  assert.equal(by.unread, "exited-no-error");
  assert.equal(by.none, "exited-no-error");
  assert.equal(by.ours, "harness-error"); // our own failure stays ours
  assert.equal(out.count, 7); // retyped, never dropped from the list
});

test("a missing signals input changes nothing", () => {
  const h = [{ id: "a", version: "1", testedAt: "2026-12-01", status: "failed", error: "Connection closed (server stderr: )" }];
  assert.deepEqual(buildNotGraded({ history: h, graded: [] }), buildNotGraded({ history: h, graded: [], signals: {} }));
});

test("refresh: reads what is missing, keeps fresh entries, retries unread ones after a day, drops ids no longer listed", async () => {
  const files = { ...MD2WECHAT };
  let calls = 0;
  const f = async (u, o) => { calls += 1; return fakeFetch(files)(u, o); };
  const names = new Map([["a", { ecosystem: "github", name: "geekjourneyx/md2wechat-skill" }]]);
  const prevFresh = { servers: { a: { version: "1", readAt: "2026-12-01", ecosystem: "github", read: true, sdk: false, mcpBin: false, readme: false }, gone: { version: "1", readAt: "2026-12-01", read: true } } };
  let out = await refresh({ servers: [{ id: "a", version: "1" }], names, previous: prevFresh, today: "2026-12-02", fetchFn: f });
  assert.equal(calls, 0);
  assert.deepEqual(Object.keys(out.servers), ["a"]);
  // the version changed: read again
  out = await refresh({ servers: [{ id: "a", version: "2" }], names, previous: prevFresh, today: "2026-12-02", fetchFn: f });
  assert.ok(calls > 0);
  assert.equal(out.servers.a.version, "2");
  assert.equal(out.servers.a.read, true);
  // an id with no known package stays unread and is retried only after a day
  calls = 0;
  out = await refresh({ servers: [{ id: "zz", version: null }], previous: { servers: {} }, today: "2026-12-02", fetchFn: f });
  assert.equal(out.servers.zz.read, false);
  const before = calls;
  await refresh({ servers: [{ id: "zz", version: null }], previous: out, today: "2026-12-02", fetchFn: f });
  assert.equal(calls, before);
  await refresh({ servers: [{ id: "zz", version: null }], previous: out, today: "2026-12-03", fetchFn: f });
  assert.ok(calls > before);
});

test("refresh stops at max lookups", async () => {
  const out = await refresh({ servers: ["a", "b", "c"].map((id) => ({ id, version: null })), previous: { servers: {} }, today: "2026-12-02", fetchFn: fakeFetch({}), max: 2 });
  assert.equal(Object.keys(out.servers).length, 2);
});

test("registryTargets reads the package type from the registry's listing, never guesses a same-named package", async () => {
  const listing = { servers: [
    { server: { name: "a/positif", packages: [{ registryType: "pypi", identifier: "positif-ai" }], repository: { url: "https://github.com/o/positif" } } },
    { server: { name: "a/ctxl", packages: [{ registryType: "npm", identifier: "ctxl" }] } },
    { server: { name: "a/repoonly", packages: [], repository: { url: "https://github.com/Dosco/DeepOrg.git" } } },
    { server: { name: "a/sub", packages: [], repository: { url: "https://github.com/o/mono", subfolder: "packages/x" } } },
  ] };
  const found = await registryTargets(["positif-ai", "ctxl", "dosco-deeporg", "o-mono", "absent"], fakeFetch({ "https://registry.modelcontextprotocol.io/v0/servers?limit=100": listing }));
  assert.deepEqual(found.get("positif-ai"), { ecosystem: "pypi", name: "positif-ai" });
  assert.deepEqual(found.get("ctxl"), { ecosystem: "npm", name: "ctxl" });
  assert.deepEqual(found.get("dosco-deeporg"), { ecosystem: "github", name: "Dosco/DeepOrg" });
  assert.equal(found.has("o-mono"), false); // a subfolder of a repository is not the repository
  assert.equal(found.has("absent"), false);
});

test("pyproject dependencies keep extras: mcp[cli] is read, comments and later arrays too", () => {
  assert.deepEqual(pythonDependencyNames({ pyproject: 'dependencies = [\n "mcp[cli]>=1.2",\n "httpx"\n]' }).sort(), ["httpx", "mcp"]);
  assert.deepEqual(pythonDependencyNames({ pyproject: "dependencies = [\n  # \"nope]\"\n  'fastmcp[a,b]'\n]\n[x]\ndependencies = [\"requests\"]" }).sort(), ["fastmcp", "requests"]);
});

test("a pyproject on mcp[cli] with a FastMCP README is not typed not-mcp-server", async () => {
  const files = {
    [raw("a/forecast", "pyproject.toml")]: 'dependencies = [\n "mcp[cli]>=1.2",\n "httpx"\n]',
    [raw("a/forecast", "README.md")]: "A FastMCP server for forecasts.",
  };
  const s = await readSigns({ ecosystem: "github", name: "a/forecast" }, fakeFetch(files));
  assert.equal(s.read, true);
  assert.equal(s.sdk, true);
  assert.equal(notMcpServer(s), false);
});

test("README signs cover FastMCP, MCPServer, mcp_server, modelcontextprotocol and Model-Context-Protocol", () => {
  for (const readme of ["A FastMCP server", "class MCPServer", "run mcp_server.py", "npm i @modelcontextprotocol/sdk", "see modelcontextprotocol.io", "the Model-Context-Protocol", "Model Context Protocol"]) {
    assert.equal(mcpSignals({ readme }).readme, true, readme);
  }
  assert.equal(mcpSignals({ readme: "Convert markdown to a WeChat article." }).readme, false);
});

test("an empty npm readme, or npm's no-README placeholder, is unread so the package is never retyped", async () => {
  for (const readme of ["", "  \n", "ERROR: No README data found!"]) {
    const files = { "https://registry.npmjs.org/pkg-x": { "dist-tags": { latest: "1.0.0" }, readme, versions: { "1.0.0": { name: "pkg-x", dependencies: {} } } } };
    const s = await readSigns({ ecosystem: "npm", name: "pkg-x" }, fakeFetch(files));
    assert.equal(s.read, false, JSON.stringify(readme));
    assert.equal(notMcpServer(s), false);
  }
});

test("README signs cover the common MCP wordings (config keys, plurals, suffixes), and keep mcpherson out", () => {
  for (const readme of ['"mcpServers": {', "MCPServers", "mcp_servers", "a set of MCPs", "FastMCP2", "MCPClient", "mcp_client"]) {
    assert.equal(mcpSignals({ readme }).readme, true, readme);
  }
  assert.equal(mcpSignals({ readme: "thanks to Ann Mcpherson" }).readme, false);
  assert.equal(mcpSignals({ readme: "Convert markdown to a WeChat article." }).readme, false);
});

test("an empty, blank or placeholder PyPI description is unread, whatever the summary says", async () => {
  const pyproject = "[project]\nname = 'x'\n";
  for (const [description, summary] of [["", ""], ["  \n", "  "], ["UNKNOWN", "UNKNOWN"], ["", "Weather data for your assistant"], ["  \n", "Weather data for your assistant"], ["UNKNOWN", "Weather data for your assistant"]]) {
    const files = {
      "https://pypi.org/pypi/pkg-y/json": { info: { description, summary, requires_dist: [], project_urls: { Source: "https://github.com/a/pkg-y" } } },
      "https://raw.githubusercontent.com/a/pkg-y/HEAD/pyproject.toml": pyproject,
    };
    const s = await readSigns({ ecosystem: "pypi", name: "pkg-y" }, fakeFetch(files));
    assert.equal(s.read, false, JSON.stringify([description, summary]));
    assert.equal(notMcpServer(s), false);
  }
});

test("an empty, blank or placeholder GitHub README is unread", async () => {
  for (const readme of ["", "  \n", "UNKNOWN"]) {
    const files = {
      "https://raw.githubusercontent.com/a/b/HEAD/package.json": JSON.stringify({ name: "b", dependencies: {} }),
      "https://raw.githubusercontent.com/a/b/HEAD/README.md": readme,
    };
    const s = await readSigns({ ecosystem: "github", name: "a/b" }, fakeFetch(files));
    assert.equal(s.read, false, JSON.stringify(readme));
    assert.equal(notMcpServer(s), false);
  }
});
