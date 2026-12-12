import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { GaussAgent } from '../src/agent.js';
import { runInteractive } from '../src/interactive.js';
import { VirtualTerm, makeTtyPair } from './vterm.mjs';
import { setTimeout as wait } from 'node:timers/promises';

// Local CLI output fixtures only. No real login, model turn, or dependency on tools in PATH.
function fixture(t, provider = 'openai', model = 'shared') {
  const dir = mkdtempSync(join(tmpdir(), 'gauss-picker-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = join(dir, 'probe');
  writeFileSync(cli, `#!/bin/sh
case "$*" in
  'auth status') printf '%s\\n' "$STATUS" ;;
  usage) printf '%b\\n' "$USAGE" ;;
  models) printf '%b\\n' "$MODELS" ;;
  *) exit 1 ;;
esac\n`, { mode: 0o700 });
  const env = { HOME: dir, NO_COLOR: '1', GAUSS_AGY_BIN: cli, GAUSS_CLAUDE_CODE_COMMAND: cli };
  const agent = new GaussAgent({ provider: { name: provider }, model, cwd: dir, persistSession: false });
  const run = async (commands, opts = {}) => {
    const input = new PassThrough(), output = new PassThrough();
    let text = '';
    output.on('data', (d) => { text += d; });
    const done = runInteractive({ agent, opts, input, output, env });
    input.end(commands + '\n');
    await done;
    return text;
  };
  return { agent, env, run };
}

const meter = 'Gemini Models\tWeekly Limit Remaining\t0%';

test('/mo with no sign-ins offers guidance, not the unverified current model', async (t) => {
  const { agent, env } = fixture(t);
  const vt = new VirtualTerm(130, 30);
  const { input, output } = makeTtyPair(vt);
  const done = runInteractive({ agent, opts: {}, input, output, env });
  try {
    input.write('/mo\r');
    for (let i = 0; i < 100 && !/No models found|Select model/.test(vt.raw); i++) await wait(20);
    assert.match(vt.raw, /No models found/);
    assert.doesNotMatch(vt.raw, /Select model/);
  } finally {
    input.write('\x03\x03\x03');
    await done;
  }
});

test('a configured model is not proof of login; explicit offline and manual routes still work', async (t) => {
  const { run, env } = fixture(t, 'openai-chat');
  env.MODELS = 'shared-high\tShared (High)';
  env.USAGE = 'not signed in';
  const out = await run('/model shared\n/model openai-chat local-id\n/model anthropic manual-id high',
    { provider: 'openai-chat', baseUrl: 'http://127.0.0.1:8080/v1' });
  assert.match(out, /No signed-in provider offers shared/);
  assert.match(out, /switched to openai-chat\/local-id/);
  assert.match(out, /switched to anthropic\/manual-id \(high\)/);
});

test('Claude without a catalog needs positive auth status, not just exit zero', async (t) => {
  for (const status of ['{"loggedIn":false}', 'not JSON', '{}', '{"loggedIn":true,"authMethod":"api_key"}']) {
    const { run, env } = fixture(t, 'claude-code');
    env.STATUS = status;
    assert.match(await run('/model shared'), /No signed-in provider offers shared/);
  }
  const { run, env } = fixture(t, 'claude-code');
  env.STATUS = '{"loggedIn":true,"authMethod":"claude.ai"}';
  assert.match(await run('/model shared'), /switched to claude-code\/shared/);
});

test('two providers with the same id require a choice; a unique Gemini id selects agy', async (t) => {
  const { run, env } = fixture(t, 'claude-code');
  env.STATUS = '{"loggedIn":true,"authMethod":"claude.ai"}';
  env.MODELS = 'shared-high\tShared (High)\ngemini-demo-low\tGemini Demo (Low)';
  env.USAGE = meter;
  const out = await run('/model SHARED\n/model gemini-demo');
  assert.match(out, /Multiple providers offer SHARED/);
  assert.doesNotMatch(out, /switched to .*\/shared/);
  assert.match(out, /switched to agy\/gemini-demo/);
});

test('an explicit sign-out invalidates a previously offered choice in the same session', async (t) => {
  const { run, env, agent } = fixture(t, 'agy');
  env.MODELS = 'shared-high\tShared (High)';
  env.USAGE = meter;
  agent.provider.close = () => { env.USAGE = 'signed out'; };
  const out = await run('/model shared\n/model shared');
  assert.equal(out.match(/switched to agy\/shared/g)?.length, 1);
  assert.match(out, /No signed-in provider offers shared/);
});
