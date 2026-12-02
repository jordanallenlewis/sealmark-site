// Public signs that a package is an MCP server, for the "not-mcp-server" reason in fleet/not-graded.mjs.
// Read only from public files (the package manifest, the bin names, the README). Nothing is run and nothing is graded.
//
// The rule (site#127): a never-graded server is typed not-mcp-server only when ALL files were read and
// NONE of three signs shows: an MCP SDK dependency, a bin named like mcp, any MCP text in the README. One sign keeps it
// under its current reason. A sign is never weakened: a client that depends on the SDK (google-gemini-gemini-cli) stays
// counted under its current reason, a known client-side miss. An entry with any file unread is never reclassified.
import { packageId } from "./registry-args.mjs";

export const FILE = "fleet/mcp-signals.json";
export const REFRESH_DAYS = 14; // a read entry is looked up again after this many days, or when the version changes
export const RETRY_DAYS = 1; // an entry that could not be fully read is tried again after this
export const MAX_LOOKUPS = 60; // servers per run
export const FETCH_MS = 15_000;
export const BUDGET_MS = 4 * 60_000;
const MAX_TEXT = 2_000_000; // a README longer than this is cut, never refused

export const SDK_NAMES = new Set(["@modelcontextprotocol/sdk", "mcp", "fastmcp"]);

/** A Python requirement ("mcp[cli]>=1.2; python_version>'3.9'") as its bare lowercase name, "_" and "." read as "-". */
export function requirementName(req) {
  const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(String(req ?? ""));
  return m ? m[1].toLowerCase().replace(/[._]/g, "-") : null;
}

export function npmDependencyNames(pkg) {
  const out = new Set();
  for (const k of ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"]) {
    for (const n of Object.keys(pkg?.[k] && typeof pkg[k] === "object" ? pkg[k] : {})) out.add(n.toLowerCase());
  }
  return [...out];
}

export function npmBinNames(pkg) {
  const bin = pkg?.bin;
  if (typeof bin === "string") return [String(pkg.name ?? "").split("/").pop()].filter(Boolean);
  return bin && typeof bin === "object" ? Object.keys(bin) : [];
}

/** The strings of a TOML array whose "[" ends just before `from`: stops at the "]" outside a string, so "mcp[cli]" stays whole. */
function tomlArrayStrings(text, from) {
  const items = [];
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === "]") break;
    if (c === "#") { while (i < text.length && text[i] !== "\n") i++; continue; }
    if (c === '"' || c === "'") {
      const end = text.indexOf(c, i + 1);
      if (end < 0) break;
      items.push(text.slice(i + 1, end));
      i = end;
    }
  }
  return items;
}

/** Dependency names from PyPI's requires_dist list and/or a pyproject.toml text (read as text, no TOML parser). */
export function pythonDependencyNames({ requiresDist = [], pyproject = "" } = {}) {
  const out = new Set();
  for (const r of requiresDist) { const n = requirementName(r); if (n) out.add(n); }
  const text = String(pyproject ?? "");
  // every quoted string that starts like a requirement, inside any dependencies = [ ... ] list
  for (const start of text.matchAll(/\bdependencies\s*=\s*\[/g)) {
    for (const item of tomlArrayStrings(text, start.index + start[0].length)) { const n = requirementName(item); if (n) out.add(n); }
  }
  return [...out];
}

/** Console script names from a pyproject.toml's [project.scripts] (or [tool.poetry.scripts]) table. */
export function pythonScriptNames(pyproject = "") {
  const out = [];
  for (const t of String(pyproject).matchAll(/^\[(?:project|tool\.poetry)\.scripts\]\s*$([^[]*)/gm)) {
    for (const line of t[1].split("\n")) { const m = /^\s*["']?([A-Za-z0-9._-]+)["']?\s*=/.exec(line); if (m) out.push(m[1]); }
  }
  return out;
}

/** README or description text that counts as read: not empty, not whitespace, not a registry placeholder. */
export const isRealText = (t) => typeof t === "string" && t.trim() !== "" && !/^(?:UNKNOWN|ERROR: No README data found!?)$/i.test(t.trim());

/** The three signs. readme is the README text (any MCP wording counts, any word that contains "mcp" (FastMCP2, MCPServers, mcp_client, a set of MCPs, \"mcpServers\") plus modelcontextprotocol, except the surname "mcpherson" (other words that merely contain "mcp", such as McPhee, also match); the widest reading, so the fewest moves, and a stray match only keeps a server under its current reason). */
export function mcpSignals({ dependencies = [], bins = [], readme = "" } = {}) {
  return {
    sdk: dependencies.some((d) => SDK_NAMES.has(String(d).toLowerCase())),
    mcpBin: bins.some((b) => /mcp/i.test(String(b))),
    readme: /mcp(?!herson)|modelcontextprotocol|model[\s_-]*context[\s_-]*protocol/i.test(String(readme ?? "")),
  };
}

/** True when a sign shows. */
export const showsMcpSign = (input) => Object.values(mcpSignals(input)).some(Boolean);

/** A cache entry's verdict: true only when every public file was read and no sign shows. */
export const notMcpServer = (entry) => Boolean(entry && entry.read === true && entry.sdk === false && entry.mcpBin === false && entry.readme === false);

// --- reading the public files -------------------------------------------------------------------------------------

async function getText(fetchFn, url, accept = "application/json") {
  const res = await fetchFn(url, { headers: { accept, "user-agent": "sealmark-fleet" }, signal: AbortSignal.timeout(FETCH_MS) });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`${url}: ${res.status}`);
  return (await res.text()).slice(0, MAX_TEXT);
}
const getJson = async (fetchFn, url) => { const t = await getText(fetchFn, url); return t == null ? null : JSON.parse(t); };
const npmUrl = (name) => `https://registry.npmjs.org/${String(name).replace("/", "%2F")}`;
const pypiUrl = (name) => `https://pypi.org/pypi/${encodeURIComponent(name)}/json`;
const rawUrl = (repo, file) => `https://raw.githubusercontent.com/${repo}/HEAD/${file}`;

/**
 * Reads one package's public files. Returns { read, sdk, mcpBin, readme }; read is false (and no sign is claimed) when
 * the package or its README could not be found, or any request failed.
 *   target: { ecosystem: "npm" | "pypi" | "github", name }
 */
export async function readSigns(target, fetchFn) {
  const unread = { read: false, sdk: null, mcpBin: null, readme: null };
  try {
    if (target.ecosystem === "npm") {
      const doc = await getJson(fetchFn, npmUrl(target.name));
      const latest = doc?.["dist-tags"]?.latest;
      const meta = latest ? doc.versions?.[latest] : null;
      const readme = [doc?.readme, meta?.readme].find(isRealText) ?? null;
      if (!meta || readme == null) return unread;
      return { read: true, ...mcpSignals({ dependencies: npmDependencyNames(meta), bins: npmBinNames(meta), readme }) };
    }
    if (target.ecosystem === "pypi") {
      const doc = await getJson(fetchFn, pypiUrl(target.name));
      const info = doc?.info;
      if (!info || !isRealText(info.description)) return unread; // the README is a file to read: a real summary never stands in for a missing description
      const readme = info.description;
      // PyPI does not list console scripts: they come from the repository's pyproject.toml, so a package whose
      // repository cannot be found on GitHub stays unread.
      const urls = Object.values(info.project_urls ?? {}).concat(info.home_page ?? "").join(" ");
      const m = /github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/.exec(urls);
      const repo = m?.[1]?.replace(/\.git$/, "");
      if (!repo) return unread;
      const py = await getText(fetchFn, rawUrl(repo, "pyproject.toml"), "text/plain");
      if (py == null) return unread;
      const dependencies = [...pythonDependencyNames({ requiresDist: info.requires_dist ?? [] }), ...pythonDependencyNames({ pyproject: py })];
      return { read: true, ...mcpSignals({ dependencies, bins: pythonScriptNames(py), readme: `${isRealText(info.summary) ? info.summary : ""}\n${readme}` }) };
    }
    if (target.ecosystem === "github" && /^[\w.-]+\/[\w.-]+$/.test(target.name)) {
      const [pkgT, pyT, readme] = await Promise.all([
        getText(fetchFn, rawUrl(target.name, "package.json"), "text/plain"),
        getText(fetchFn, rawUrl(target.name, "pyproject.toml"), "text/plain"),
        getText(fetchFn, rawUrl(target.name, "README.md"), "text/plain"),
      ]);
      if ((pkgT == null && pyT == null) || !isRealText(readme)) return unread;
      let dependencies = [];
      let bins = [];
      if (pkgT != null) { const pkg = JSON.parse(pkgT); dependencies = npmDependencyNames(pkg); bins = npmBinNames(pkg); }
      if (pyT != null) { dependencies = [...dependencies, ...pythonDependencyNames({ pyproject: pyT })]; bins = [...bins, ...pythonScriptNames(pyT)]; }
      return { read: true, ...mcpSignals({ dependencies, bins, readme }) };
    }
  } catch {
    return unread;
  }
  return unread;
}

const REGISTRY = "https://registry.modelcontextprotocol.io/v0/servers";
export const REGISTRY_PAGES = 150; // at 100 servers a page; the walk stops at the last page or here, whichever comes first: the live listing can be longer, and an id past this cap stays unlisted (never read)
const repoId = (r) => r.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/**
 * Finds the package of each wanted id in the MCP registry's own listing (the registry names the package type, so an npm
 * package that merely shares a PyPI package's name is never read in its place). A package match wins; else a repository
 * whose id matches is read as a GitHub repository. Returns Map id -> { ecosystem, name }. Ids not listed stay out.
 */
export async function registryTargets(wanted, fetchFn) {
  const want = new Set(wanted);
  const found = new Map();
  const byRepo = new Map();
  let cursor = null;
  for (let page = 0; page < REGISTRY_PAGES && found.size < want.size; page++) {
    const doc = await getJson(fetchFn, `${REGISTRY}?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
    for (const item of doc?.servers ?? []) {
      const s = item?.server;
      if (!s) continue;
      for (const pk of s.packages ?? []) {
        const id = pk?.identifier ? packageId(pk.identifier) : null;
        if (id && want.has(id) && !found.has(id) && ["npm", "pypi"].includes(pk.registryType)) found.set(id, { ecosystem: pk.registryType, name: pk.identifier });
      }
      const m = /github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(s.repository?.url ?? "");
      if (m && !s.repository?.subfolder && want.has(repoId(`${m[1]}/${m[2]}`)) && !byRepo.has(repoId(`${m[1]}/${m[2]}`))) byRepo.set(repoId(`${m[1]}/${m[2]}`), { ecosystem: "github", name: `${m[1]}/${m[2]}` });
    }
    cursor = doc?.metadata?.nextCursor;
    if (!cursor) break;
  }
  for (const [id, t] of byRepo) if (!found.has(id)) found.set(id, t);
  return found;
}

/**
 * Brings the cache up to date for the never-graded servers.
 *   servers: [{ id, version }] from fleet/not-graded.json; names: Map id -> { ecosystem, name } from telemetry;
 *   previous: { servers: { id: entry } }. Returns the new { servers } (entries of ids no longer listed are dropped).
 * An entry is refreshed when missing, when its version changed, when unread and older than RETRY_DAYS, or when older than
 * REFRESH_DAYS; the oldest first, MAX_LOOKUPS per run, inside BUDGET_MS. A failed read never claims a sign.
 */
export async function refresh({ servers, names = new Map(), previous = { servers: {} }, today, fetchFn, max = MAX_LOOKUPS, budgetMs = BUDGET_MS, clock = Date.now, sleep = async () => {}, log = () => {} }) {
  const prev = previous?.servers ?? {};
  const age = (e) => (e?.readAt ? (Date.parse(today) - Date.parse(e.readAt)) / 86_400_000 : Infinity);
  const due = servers
    .filter((s) => { const e = prev[s.id]; return !e || e.version !== (s.version ?? null) || age(e) >= (e.read ? REFRESH_DAYS : RETRY_DAYS); })
    .sort((a, b) => age(prev[b.id]) - age(prev[a.id]) || a.id.localeCompare(b.id));
  const out = {};
  for (const s of servers) if (prev[s.id]) out[s.id] = prev[s.id];
  const started = clock();
  const batch = due.slice(0, max);
  // ids with no telemetry name and no target kept from an earlier run: one walk of the registry's listing for all of them
  const lookup = batch.filter((s) => !names.has(s.id) && !prev[s.id]?.target).map((s) => s.id);
  let listed = new Map();
  if (lookup.length) {
    try { listed = await registryTargets(lookup, fetchFn); } catch (e) { log(`mcp signs: registry listing failed: ${String(e.message ?? e).slice(0, 80)}`); }
  }
  let looked = 0;
  for (const s of batch) {
    if (clock() - started > budgetMs) break;
    const known = names.get(s.id) ?? prev[s.id]?.target ?? listed.get(s.id) ?? null;
    const signs = known ? await readSigns(known, fetchFn) : { read: false, sdk: null, mcpBin: null, readme: null };
    out[s.id] = { version: s.version ?? null, readAt: today, ecosystem: known?.ecosystem ?? null, ...(known && !names.has(s.id) ? { target: known } : {}), ...signs };
    looked += 1;
    await sleep(150);
  }
  const read = Object.values(out).filter((e) => e.read).length;
  log(`mcp signs: ${looked} looked up, ${read} of ${servers.length} fully read`);
  return { servers: Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b))) };
}
