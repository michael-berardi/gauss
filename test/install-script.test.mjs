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
  writeFileSync(join(previous, 'package.json'), JSON.stringify({ name: 'gauss-harness', version: '0.0.1' }));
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

test('POSIX installer refuses to replace an installation with a live session or writer marker', { skip: process.platform === 'win32' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'gauss-shell-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, 'app');
  const previous = `${app}.previous`;
  const bin = join(root, 'bin');
  const tools = join(root, 'fake');
  const download = join(root, 'download');
  const source = join(root, 'build', 'gauss');
  for (const dir of [join(app, 'bin'), previous, bin, tools, download, join(source, 'bin'), join(source, 'src')]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(previous, 'package.json'), JSON.stringify({ name: 'gauss-harness', version: '0.0.1' }));
  writeFileSync(join(previous, 'tag'), 'older\n');
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'gauss-harness', version: '9.8.7' }));
  writeFileSync(join(source, 'src', 'cli.js'), '');
  for (const b of launchers) {
    executable(join(app, 'bin', b), '#!/bin/sh\nprintf "existing\\n"\n');
    writeFileSync(join(source, 'bin', b), '#!/bin/sh\nprintf "new\\n"\n');
    symlinkSync(`../app/bin/${b}`, join(bin, b));
  }
  const archive = join(download, 'gauss-v9.8.7.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', join(root, 'build'), 'gauss']);
  writeFileSync(join(download, 'SHA256SUMS'), `${createHash('sha256').update(readFileSync(archive)).digest('hex')}  gauss-v9.8.7.tar.gz\n`);
  executable(join(tools, 'curl'), '#!/bin/sh\nset -eu\necho "curl-called" >> "$FIXTURE_CURL_LOG"\ncp "$FIXTURE_DOWNLOADS/${2##*/}" "$4"\n');
  const curlLog = join(root, 'curl.log');
  const env = {
    ...process.env, PATH: `${tools}${delimiter}${process.env.PATH}`, GAUSS_VERSION: 'v9.8.7',
    GAUSS_INSTALL_DIR: app, GAUSS_BIN_DIR: bin, FIXTURE_DOWNLOADS: download, FIXTURE_CURL_LOG: curlLog, NODE_OPTIONS: '',
  };

  // Live session marker (our own PID with unknown start "0" is conservatively live) blocks preflight before curl.
  const sessionMarker = `${app}.session-${process.pid}-0-0-11111111-1111-1111-1111-111111111111`;
  writeFileSync(sessionMarker, '', { mode: 0o600 });
  const r1 = spawnSync('sh', [installer], { env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(r1.status, 1);
  assert.match(r1.stderr, /Another Gauss session is running/);
  assert.equal(existsSync(curlLog), false, 'preflight should refuse before downloading');
  assert.equal(readFileSync(join(previous, 'tag'), 'utf8'), 'older\n');
  assert.equal(execFileSync(join(bin, 'gauss'), { encoding: 'utf8', timeout: 3000 }), 'existing\n');
  rmSync(sessionMarker, { force: true });

  // Live writer marker blocks with busy-update message.
  const writerMarker = `${app}.updating-${process.pid}-0-0-22222222-2222-2222-2222-222222222222`;
  writeFileSync(writerMarker, '', { mode: 0o600 });
  const r2 = spawnSync('sh', [installer], { env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(r2.status, 1);
  assert.match(r2.stderr, /Another Gauss update or cleanup is in progress/);
  assert.equal(existsSync(curlLog), false);
  rmSync(writerMarker, { force: true });

  // Stale marker (dead PID or mismatched start time for live PID) is cleaned up and install succeeds.
  const stalePidReuse = `${app}.session-${process.pid}-1000-0-33333333-3333-3333-3333-333333333333`;
  const staleDead = `${app}.session-999999-0-0-44444444-4444-4444-4444-444444444444`;
  writeFileSync(stalePidReuse, '', { mode: 0o600 });
  writeFileSync(staleDead, '', { mode: 0o600 });
  const r3 = spawnSync('sh', [installer], { env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(r3.status, 0, r3.stderr);
  assert.equal(existsSync(stalePidReuse), false, 'stale PID-reuse marker should be removed');
  assert.equal(existsSync(staleDead), false, 'stale dead-PID marker should be removed');
  assert.equal(execFileSync(join(bin, 'gauss'), { encoding: 'utf8', timeout: 3000 }), 'new\n');
  assert.ok(readdirSync(root).every(n => !n.startsWith('app.updating-')), 'writer marker must be cleaned up');
});

test('POSIX installer refuses downgrade, keeps same-version idempotent without duplicating rollback, and rejects unrecognized .previous', { skip: process.platform === 'win32' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'gauss-shell-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, 'app');
  const previous = `${app}.previous`;
  const bin = join(root, 'bin');
  const tools = join(root, 'fake');
  const download = join(root, 'download');
  const source = join(root, 'build', 'gauss');
  for (const dir of [join(app, 'bin'), join(previous, 'bin'), bin, tools, download, join(source, 'bin'), join(source, 'src')]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'gauss-harness', version: '0.11.7' }));
  writeFileSync(join(previous, 'package.json'), JSON.stringify({ name: 'gauss-harness', version: '0.11.5' }));
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'gauss-harness', version: '0.11.6' }));
  writeFileSync(join(source, 'src', 'cli.js'), '');
  for (const b of launchers) {
    executable(join(app, 'bin', b), '#!/bin/sh\nprintf "0.11.7\\n"\n');
    executable(join(previous, 'bin', b), '#!/bin/sh\nprintf "0.11.5\\n"\n');
    writeFileSync(join(source, 'bin', b), '#!/bin/sh\nprintf "0.11.6\\n"\n');
    symlinkSync(join(app, 'bin', b), join(bin, b));
  }
  const archive = join(download, 'gauss-v0.11.6.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', join(root, 'build'), 'gauss']);
  writeFileSync(join(download, 'SHA256SUMS'), `${createHash('sha256').update(readFileSync(archive)).digest('hex')}  gauss-v0.11.6.tar.gz\n`);
  executable(join(tools, 'curl'), '#!/bin/sh\nset -eu\ncp "$FIXTURE_DOWNLOADS/${2##*/}" "$4"\n');
  const env = {
    ...process.env, PATH: `${tools}${delimiter}${process.env.PATH}`, GAUSS_VERSION: 'v0.11.6',
    GAUSS_INSTALL_DIR: app, GAUSS_BIN_DIR: bin, FIXTURE_DOWNLOADS: download, NODE_OPTIONS: '',
  };

  // Downgrade 0.11.7 -> 0.11.6 must be refused by default
  const rDown = spawnSync('sh', [installer], { env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(rDown.status, 1);
  assert.match(rDown.stderr, /Refusing to downgrade/);
  assert.equal(JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')).version, '0.11.7');
  assert.equal(JSON.parse(readFileSync(join(previous, 'package.json'), 'utf8')).version, '0.11.5');

  // Same-version 0.11.6 -> 0.11.6 is idempotent and preserves existing .previous (0.11.5)
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'gauss-harness', version: '0.11.6' }));
  const rSame = spawnSync('sh', [installer], { env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(rSame.status, 0, rSame.stderr);
  assert.equal(JSON.parse(readFileSync(join(previous, 'package.json'), 'utf8')).version, '0.11.5', 'same-version install must not duplicate into .previous');

  // Unrecognized .previous directory must be refused
  rmSync(previous, { recursive: true, force: true });
  mkdirSync(previous, { recursive: true });
  writeFileSync(join(previous, 'unrelated.txt'), 'keep me');
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'gauss-harness', version: '0.11.5' }));
  const rUnrec = spawnSync('sh', [installer], { env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(rUnrec.status, 1);
  assert.match(rUnrec.stderr, /unrecognized rollback/);
  assert.equal(readFileSync(join(previous, 'unrelated.txt'), 'utf8'), 'keep me');
});
