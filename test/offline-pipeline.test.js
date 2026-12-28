// Exercises a fresh copy of the app with no credentials and no network access.
const test = require('node:test');
const assert = require('node:assert');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const BLOCK_NETWORK = path.join(__dirname, 'helpers', 'block-network.js');
const RUN_DAILY = path.join(__dirname, 'helpers', 'run-daily.js');
const SOURCES = [
  'agents', 'dashboard', 'database', 'schedules', 'utils',
  'index.js', 'package.json', '.env.example'
];

function freshCopy(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'youtube-agent-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of SOURCES) {
    fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
  }
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(dir, 'node_modules'), 'junction');
  return dir;
}

// Keep the developer's own keys out of the test processes
function cleanEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const name of Object.keys(env)) {
    if (/^(OPENAI|REPLICATE|ELEVENLABS|AZURE|GEMINI)_|^NODE_TEST_CONTEXT$/.test(name)) delete env[name];
  }
  return env;
}

function runDaily(dir, mode = '') {
  const run = spawnSync(process.execPath, ['-r', BLOCK_NETWORK, RUN_DAILY, dir, mode], {
    env: cleanEnv(), encoding: 'utf8', timeout: 60000
  });
  const output = run.stdout + run.stderr;
  assert.strictEqual(run.status, 0, output);
  assert.doesNotMatch(output, /\[ERROR\]|BLOCKED NETWORK/);
  return { output, ...JSON.parse(output.match(/^RESULT (.*)$/m)[1]) };
}

test('starts without credentials, reports them, and generates once', async (t) => {
  const dir = freshCopy(t);
  const port = 20000 + Math.floor(Math.random() * 20000);
  const server = spawn(process.execPath, ['-r', BLOCK_NETWORK, path.join(dir, 'index.js')], {
    env: cleanEnv({ PORT: String(port) })
  });
  t.after(() => server.kill());

  let output = '';
  server.stderr.on('data', chunk => { output += chunk; });
  await new Promise((resolve, reject) => {
    server.stdout.on('data', chunk => {
      output += chunk;
      if (output.includes('running on port')) resolve();
    });
    server.on('exit', code => reject(new Error(`exited with ${code}\n${output}`)));
  });

  const health = await (await fetch(`http://127.0.0.1:${port}/health`)).json();
  assert.strictEqual(health.initialized, true);
  assert.deepStrictEqual(
    health.missingCredentials.map(item => item.name),
    ['YouTube API client', 'OPENAI_API_KEY']
  );
  assert.match(output, /Missing: YouTube API client/);
  assert.match(output, /Missing: OPENAI_API_KEY/);

  const response = await fetch(`http://127.0.0.1:${port}/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ topic: 'Sourdough bread' })
  });
  const body = await response.json();
  assert.strictEqual(response.status, 200, JSON.stringify(body));
  assert.match(body.result.contentId, /^prod_/);
  assert.strictEqual(body.result.simulated, true);
  assert.doesNotMatch(output, /\[ERROR\]|BLOCKED NETWORK/);
});

test('daily run without keys records success and queues no placeholder', (t) => {
  const { output, events, productions, queue } = runDaily(freshCopy(t));
  assert.strictEqual(productions.length, 1);
  assert.strictEqual(productions[0].status, 'ready');
  assert.deepStrictEqual(events.map(event => event.status), ['success']);
  assert.strictEqual(JSON.parse(events[0].data).simulated, true);
  assert.deepStrictEqual(queue, []);
  assert.match(output, /Not scheduled: only a placeholder/);
});

test('daily run with a rendered video queues it', (t) => {
  const { events, productions, queue } = runDaily(freshCopy(t), 'rendered');
  assert.deepStrictEqual(events.map(event => event.status), ['success']);
  assert.deepStrictEqual(queue, [{ production_id: productions[0].id, status: 'scheduled' }]);
});

test('keys are read from .env, and example values count as missing', (t) => {
  const dir = freshCopy(t);
  const script = `
    const { CredentialManager } = require(${JSON.stringify(path.join(dir, 'utils/credential-manager.js'))});
    console.log('KEY=' + new CredentialManager().getAIKeys().openai);
  `;
  const readKey = () => spawnSync(process.execPath, ['-e', script], {
    env: cleanEnv(), cwd: os.tmpdir(), encoding: 'utf8'
  }).stdout.match(/KEY=(.*)/)[1];

  fs.writeFileSync(path.join(dir, '.env'), 'OPENAI_API_KEY=sk-test\n');
  assert.strictEqual(readKey(), 'sk-test');

  fs.copyFileSync(path.join(dir, '.env.example'), path.join(dir, '.env'));
  assert.strictEqual(readKey(), 'undefined');
});
