import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const installer = fileURLToPath(new URL('../scripts/install.sh', import.meta.url));
const launchers = ['gauss', 'gauss-claude', 'gauss-agy'];
const executable = (path, body) => writeFileSync(path, body, { mode: 0o755 });

function fixture(t, { payloadRoot = 'gauss', failAt } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'gauss-shell-install-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, 'app');
  const previous = `${app}.previous`;
  const bin = join(root, 'bin');
  const tools = join(root, 'fake');
  const download = join(root, 'download');
  const source = join(root, 'build', payloadRoot);
  for (const dir of [join(app, 'bin'), previous, bin, tools, download, join(source, 'bin'), join(source, 'src')]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(previous, 'tag'), 'older\n');
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'gauss-harness', version: '9.8.7' }));
  writeFileSync(join(source, 'src', 'cli.js'), '');
  for (const b of launchers) {
    executable(join(app, 'bin', b), '#!/bin/sh\nprintf "existing\\n"\n');
    writeFileSync(join(source, 'bin', b), '#!/bin/sh\nprintf "new\\n"\n');
    symlinkSync(`../app/bin/${b}`, join(bin, b));
  }
  const archive = join(download, 'gauss-v9.8.7.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', join(root, 'build'), payloadRoot]);
  writeFileSync(join(download, 'SHA256SUMS'), `${createHash('sha256').update(readFileSync(archive)).digest('hex')}  gauss-v9.8.7.tar.gz\n`);
  executable(join(tools, 'curl'), '#!/bin/sh\nset -eu\ntest "$1" = -fsSL\ntest "$3" = -o\ncp "$FIXTURE_DOWNLOADS/${2##*/}" "$4"\n');
  const env = {
    ...process.env, PATH: `${tools}${delimiter}${process.env.PATH}`, GAUSS_VERSION: 'v9.8.7',
    GAUSS_INSTALL_DIR: app, GAUSS_BIN_DIR: bin, FIXTURE_DOWNLOADS: download, NODE_OPTIONS: '',
  };
  if (failAt) {
    const injection = join(root, 'rename-failure.cjs');
    writeFileSync(injection, `
const fs = require('node:fs');
const rename = fs.renameSync;
fs.renameSync = (from, to) => {
  if (from.includes('/.gauss-install-') && !from.split('/').at(-1).startsWith('old-') && to === process.env.FIXTURE_FAIL_DEST) {
    throw new Error('injected rename failure');
  }
  return rename(from, to);
};
`);
    env.NODE_OPTIONS = `--require ${JSON.stringify(injection)}`;
    env.FIXTURE_FAIL_DEST = failAt === 'app' ? app : join(bin, 'gauss-claude');
  }
  const result = spawnSync('sh', [installer], { env, encoding: 'utf8', timeout: 15_000 });
  assert.ifError(result.error);
  const checkStagingClean = () => {
    for (const dir of [root, bin]) assert.ok(readdirSync(dir).every(name => !name.startsWith('.gauss-install-')));
  };
  return { app, previous, bin, result, checkStagingClean };
}

for (const input of [
  { name: 'wrong archive layout', payloadRoot: 'gauss-v9.8.7', expected: /archive does not contain a complete Gauss/ },
  { name: 'app activation failure', failAt: 'app', expected: /injected rename failure/ },
  { name: 'launcher activation failure', failAt: 'launcher', expected: /injected rename failure/ },
]) {
  test(`POSIX installer preserves installed Gauss after ${input.name}`, { skip: process.platform === 'win32' }, t => {
    const { previous, bin, result, checkStagingClean } = fixture(t, input);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, input.expected);
    assert.equal(readFileSync(join(previous, 'tag'), 'utf8'), 'older\n');
    for (const b of launchers) {
      const link = join(bin, b);
      assert.equal(readlinkSync(link), `../app/bin/${b}`);
      assert.equal(execFileSync(link, { encoding: 'utf8', timeout: 3000 }), 'existing\n');
    }
    checkStagingClean();
  });
}

test('POSIX installer activates verified Gauss and keeps the former app as rollback', { skip: process.platform === 'win32' }, t => {
  const { app, previous, bin, result, checkStagingClean } = fixture(t);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(previous, 'tag')), false);
  for (const b of launchers) {
    const link = join(bin, b);
    assert.equal(readlinkSync(link), join(app, 'bin', b));
    assert.equal(execFileSync(link, { encoding: 'utf8', timeout: 3000 }), 'new\n');
    assert.equal(execFileSync(join(previous, 'bin', b), { encoding: 'utf8', timeout: 3000 }), 'existing\n');
  }
  checkStagingClean();
});
