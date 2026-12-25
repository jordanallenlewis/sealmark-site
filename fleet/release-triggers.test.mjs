// Runs the shell steps of release-poll.yml with `gh`, `npm`, `date` and `sleep` stubbed, so no network and no waiting.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const workflow = (name) => readFileSync(fileURLToPath(new URL(`../.github/workflows/${name}`, import.meta.url)), 'utf8');

// The text of one step (from its `- name:` line to the next step), and its `run: |` script.
function step(yaml, name) {
  const at = yaml.indexOf(`- name: ${name}\n`);
  assert.ok(at >= 0, `no step named '${name}'`);
  const text = yaml.slice(at).split(/\n\s*- (?:name|uses):/)[0];
  const lines = text.slice(text.indexOf('run: |\n') + 'run: |\n'.length).split('\n');
  const indent = lines[0].length - lines[0].trimStart().length;
  return { text, script: lines.map((l) => l.slice(indent)).join('\n') };
}

const STUBS = {
  // `gh run list ... -q <filter>` applies the real filter to $DIR/runs.json; `gh workflow run` is recorded.
  gh: `case "$1 $2" in
  "run list") [ -f "$DIR/runs.json" ] || exit 1; while [ "$1" != "-q" ]; do shift; done; jq "$2" "$DIR/runs.json" ;;
  "workflow run") shift 2; echo "$(cat "$DIR/now") $*" >> "$DIR/starts"; [ ! -f "$DIR/dispatch-fails" ] ;;
  *) echo '{"devDependencies":{"sealmark":"1.0.0"}}' ;;
esac`,
  npm: 'echo "$NPM_LATEST"',
  date: 'cat "$DIR/now"',
  sleep: 'echo $(( $(cat "$DIR/now") + $1 )) > "$DIR/now"',
};

function run(script, { runs = [], npmLatest = '1.0.0', dispatchFails = false, env = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'release-triggers-'));
  try {
    for (const [name, body] of Object.entries(STUBS)) {
      writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
      chmodSync(join(dir, name), 0o755);
    }
    if (runs) writeFileSync(join(dir, 'runs.json'), JSON.stringify(runs.map((status) => ({ status }))));
    if (dispatchFails) writeFileSync(join(dir, 'dispatch-fails'), '');
    writeFileSync(join(dir, 'now'), '0');
    writeFileSync(join(dir, 'output'), '');
    execFileSync('bash', ['-e', '-c', script], {
      env: { PATH: `${dir}:${process.env.PATH}`, DIR: dir, REPO: 'o/r', NPM_LATEST: npmLatest, GITHUB_OUTPUT: join(dir, 'output'), ...env },
      stdio: 'pipe',
    });
    const starts = existsSync(join(dir, 'starts')) ? readFileSync(join(dir, 'starts'), 'utf8').trim().split('\n') : [];
    return { starts, output: readFileSync(join(dir, 'output'), 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const poll = workflow('release-poll.yml');
const ONCE = 'start release-sync once';
const POLL = 'poll npm against the pin on main';
const UNFINISHED = ['in_progress', 'queued', 'waiting', 'pending', 'requested'];

test('each poll run starts release-sync once, with no version input', () => {
  const r = run(step(poll, ONCE).script, { runs: ['completed', 'completed'] });
  assert.deepEqual(r.starts, ['0 release-sync.yml -R o/r']);
  assert.match(r.output, /^started=true$/m);
});

test('that start is skipped while any release-sync run is unfinished, or when the list cannot be read', () => {
  for (const status of UNFINISHED) assert.deepEqual(run(step(poll, ONCE).script, { runs: ['completed', status] }).starts, [], status);
  assert.deepEqual(run(step(poll, ONCE).script, { runs: null }).starts, []);
});

test('a failed start is not reported as started and cannot stop the later steps', () => {
  const { text, script } = step(poll, ONCE);
  assert.equal(run(script, { dispatchFails: true }).output, '');
  assert.match(text, /continue-on-error: true/);
  assert.match(text, /timeout-minutes: \d/);
  assert.ok(poll.indexOf(`- name: ${ONCE}`) < poll.indexOf(`- name: ${POLL}`));
});

test('the poll step treats every unfinished status as busy', () => {
  for (const status of UNFINISHED) assert.deepEqual(run(step(poll, POLL).script, { runs: [status], npmLatest: '1.0.1' }).starts, [], status);
});

test('the poll step holds off for 10 minutes after the first start, then works as before', () => {
  const { script } = step(poll, POLL);
  const first = (env) => Number(run(script, { npmLatest: '1.0.1', env }).starts[0].split(' ')[0]);
  assert.equal(first({ STARTED: '' }), 0);
  assert.equal(first({ STARTED: 'true' }), 600);
  assert.match(step(poll, POLL).text, /STARTED: \$\{\{ steps\.once\.outputs\.started \}\}/);
});

test('release-sync retries the live-site read before deciding', () => {
  assert.match(step(workflow('release-sync.yml'), 'decide the version to ship').script, /LIVE=\$\(curl [^|]*--retry \d[^|]*--retry-all-errors/);
});
