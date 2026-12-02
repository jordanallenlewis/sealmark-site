// The launch line for a GitHub repo whose package.json has a `bin` (sealmark-site#127).
// One bin: npx runs it. Several bins and exactly one named for MCP (a name with "mcp" in it): launch that one, because
// bare `npx -y github:o/r` runs the bin named like the package, which is often an installer CLI that exits with no error.
// Anything else keeps the bare launch: no guessing. Null when the package has no bin.
export function githubBinLaunch(repo, pkg) {
  const bin = pkg?.bin;
  if (!bin) return null;
  const bare = "npx -y github:" + repo;
  if (typeof bin !== "object") return bare;
  const names = Object.keys(bin);
  if (names.length < 2) return bare;
  const mcp = names.filter((n) => /mcp/i.test(n));
  if (mcp.length !== 1 || !/^[A-Za-z0-9@._/-]+$/.test(mcp[0])) return bare;
  return "npx -y --package github:" + repo + " " + mcp[0];
}
