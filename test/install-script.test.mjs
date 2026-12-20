import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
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
  for (const dir of [join(app, 'bin'), join(app, 'src'), previous, bin, tools, download, join(source, 'bin'), join(source, 'src')]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'gauss-harness', version: '9.8.6' }));
  writeFileSync(join(app, 'src', 'cli.js'), '');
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
    env.FIXTURE_FAIL_DEST = failAt === 'app' ? join(realpathSync(root), 'versions', '9.8.7') : join(bin, 'gauss-claude');
  }
  const result = spawnSync('sh', [installer], { env, encoding: 'utf8', timeout: 15_000 });
  assert.ifError(result.error);
  const checkStagingClean = () => {
    for (const dir of [root, bin]) assert.ok(readdirSync(dir).every(name => !name.startsWith('.gauss-install-')));
  };
  return { root, app, previous, bin, result, checkStagingClean };
}

for (const input of [
  { name: 'wrong archive layout', payloadRoot: 'gauss-v9.8.7', expected: /archive does not contain a complete Gauss/ },
  { name: 'app activation failure', failAt: 'app', expected: /injected rename failure/ },
  { name: 'launcher activation failure', failAt: 'launcher', expected: /injected rename failure/ },
]) {
  test(`POSIX installer preserves installed Gauss after ${input.name}`, { skip: process.platform === 'win32' }, t => {
    const { root, app, previous, bin, result, checkStagingClean } = fixture(t, input);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, input.expected);
    assert.equal(readFileSync(join(previous, 'tag'), 'utf8'), 'older\n');
    assert.ok(lstatSync(app).isDirectory());
    assert.equal(existsSync(join(root, 'versions', '9.8.7')), false, 'an unactivated release is not left behind');
    assert.equal(existsSync(join(root, 'install.json')), false);
    for (const b of launchers) {
      const link = join(bin, b);
      assert.equal(readlinkSync(link), `../app/bin/${b}`);
      assert.equal(execFileSync(link, { encoding: 'utf8', timeout: 3000 }), 'existing\n');
    }
    checkStagingClean();
  });
}

test('POSIX installer activates the verified release in versions/ and migrates the idle legacy app', { skip: process.platform === 'win32' }, t => {
  const { root, app, previous, bin, result, checkStagingClean } = fixture(t);
  assert.equal(result.status, 0, result.stderr);
  const versions = join(realpathSync(root), 'versions');
  for (const b of launchers) {
    const link = join(bin, b);
    assert.equal(readlinkSync(link), join(versions, '9.8.7', 'bin', b));
    assert.equal(execFileSync(link, { encoding: 'utf8', timeout: 3000 }), 'new\n');
    assert.equal(execFileSync(join(versions, '9.8.6', 'bin', b), { encoding: 'utf8', timeout: 3000 }), 'existing\n');
  }
  assert.equal(readlinkSync(app), join('versions', '9.8.7'));
  assert.equal(existsSync(previous), false, 'unused single-directory leftovers are removed');
  assert.deepEqual(JSON.parse(readFileSync(join(root, 'install.json'), 'utf8')).previous, '9.8.6');
  assert.deepEqual(readdirSync(root).sort(), ['app', 'bin', 'build', 'download', 'fake', 'install.json', 'versions']);
  checkStagingClean();
});

test('POSIX installer installs beside live sessions, blocks only on a concurrent writer, and cleans stale markers', { skip: process.platform === 'win32' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'gauss-shell-lock-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const app = join(root, 'app');
  const previous = `${app}.previous`;
  const bin = join(root, 'bin');
  const tools = join(root, 'fake');
  const download = join(root, 'download');
  const source = join(root, 'build', 'gauss');
  for (const dir of [join(app, 'bin'), join(app, 'src'), previous, bin, tools, download, join(source, 'bin'), join(source, 'src')]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'gauss-harness', version: '9.8.6' }));
  writeFileSync(join(app, 'src', 'cli.js'), '');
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
  const run = () => spawnSync('sh', [installer], { env, encoding: 'utf8', timeout: 15_000 });

  // A live legacy session (our own PID with unknown start "0" is conservatively live) never blocks:
  // the release installs into versions/ and the session's directory stays untouched.
  const sessionMarker = `${app}.session-${process.pid}-0-0-11111111-1111-1111-1111-111111111111`;
  writeFileSync(sessionMarker, '', { mode: 0o600 });
  const r1 = run();
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(execFileSync(join(bin, 'gauss'), { encoding: 'utf8', timeout: 3000 }), 'new\n');
  assert.ok(lstatSync(app).isDirectory());
  assert.equal(execFileSync(join(app, 'bin', 'gauss'), { encoding: 'utf8', timeout: 3000 }), 'existing\n');
  assert.equal(readFileSync(join(previous, 'tag'), 'utf8'), 'older\n');
  assert.equal(existsSync(sessionMarker), true);
  rmSync(curlLog, { force: true });

  // Live writer markers (legacy app.updating or install.updating) block before downloading.
  for (const writerMarker of [`${app}.updating-${process.pid}-0-0-22222222-2222-2222-2222-222222222222`,
    join(root, `install.pruning-${process.pid}-0-0-22222222-2222-2222-2222-222222222222`)]) {
    writeFileSync(writerMarker, '', { mode: 0o600 });
    const r2 = run();
    assert.equal(r2.status, 1);
    assert.match(r2.stderr, /Another Gauss update or cleanup is in progress/);
    assert.equal(existsSync(curlLog), false, 'preflight should refuse before downloading');
    rmSync(writerMarker, { force: true });
  }

  // Once only stale markers remain (dead PID or PID reuse), they are removed and the idle legacy app migrates.
  rmSync(sessionMarker);
  const stalePidReuse = `${app}.session-${process.pid}-1000-0-33333333-3333-3333-3333-333333333333`;
  const staleDead = `${app}.session-999999-0-0-44444444-4444-4444-4444-444444444444`;
  writeFileSync(stalePidReuse, '', { mode: 0o600 });
  writeFileSync(staleDead, '', { mode: 0o600 });
  const r3 = run();
  assert.equal(r3.status, 0, r3.stderr);
  assert.equal(existsSync(stalePidReuse), false, 'stale PID-reuse marker should be removed');
  assert.equal(existsSync(staleDead), false, 'stale dead-PID marker should be removed');
  assert.equal(execFileSync(join(bin, 'gauss'), { encoding: 'utf8', timeout: 3000 }), 'new\n');
  assert.ok(lstatSync(app).isSymbolicLink());
  assert.equal(execFileSync(join(root, 'versions', '9.8.6', 'bin', 'gauss'), { encoding: 'utf8', timeout: 3000 }), 'existing\n');
  assert.equal(existsSync(previous), false);
  assert.ok(readdirSync(root).every(n => !/\.(updating|pruning)-/.test(n)), 'writer markers must be cleaned up');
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
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'gauss-harness', version: '0.12.7' }));
  writeFileSync(join(previous, 'package.json'), JSON.stringify({ name: 'gauss-harness', version: '0.12.5' }));
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'gauss-harness', version: '0.12.6' }));
  writeFileSync(join(source, 'src', 'cli.js'), '');
  for (const b of launchers) {
    executable(join(app, 'bin', b), '#!/bin/sh\nprintf "0.12.7\\n"\n');
    executable(join(previous, 'bin', b), '#!/bin/sh\nprintf "0.12.5\\n"\n');
    writeFileSync(join(source, 'bin', b), '#!/bin/sh\nprintf "0.12.6\\n"\n');
    symlinkSync(join(app, 'bin', b), join(bin, b));
  }
  const archive = join(download, 'gauss-v0.12.6.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', join(root, 'build'), 'gauss']);
  writeFileSync(join(download, 'SHA256SUMS'), `${createHash('sha256').update(readFileSync(archive)).digest('hex')}  gauss-v0.12.6.tar.gz\n`);
  executable(join(tools, 'curl'), '#!/bin/sh\nset -eu\ncp "$FIXTURE_DOWNLOADS/${2##*/}" "$4"\n');
  const env = {
    ...process.env, PATH: `${tools}${delimiter}${process.env.PATH}`, GAUSS_VERSION: 'v0.12.6',
    GAUSS_INSTALL_DIR: app, GAUSS_BIN_DIR: bin, FIXTURE_DOWNLOADS: download, NODE_OPTIONS: '',
  };

  // Downgrade 0.12.7 -> 0.12.6 must be refused by default
  const rDown = spawnSync('sh', [installer], { env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(rDown.status, 1);
  assert.match(rDown.stderr, /Refusing to downgrade/);
  assert.equal(JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')).version, '0.12.7');
  assert.equal(JSON.parse(readFileSync(join(previous, 'package.json'), 'utf8')).version, '0.12.5');

  // Same-version 0.12.6 -> 0.12.6 is idempotent and preserves existing .previous (0.12.5)
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'gauss-harness', version: '0.12.6' }));
  const rSame = spawnSync('sh', [installer], { env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(rSame.status, 0, rSame.stderr);
  assert.equal(JSON.parse(readFileSync(join(previous, 'package.json'), 'utf8')).version, '0.12.5', 'same-version install must not duplicate into .previous');

  // Unrecognized .previous directory must be refused
  rmSync(previous, { recursive: true, force: true });
  mkdirSync(previous, { recursive: true });
  writeFileSync(join(previous, 'unrelated.txt'), 'keep me');
  writeFileSync(join(app, 'package.json'), JSON.stringify({ name: 'gauss-harness', version: '0.12.5' }));
  const rUnrec = spawnSync('sh', [installer], { env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(rUnrec.status, 1);
  assert.match(rUnrec.stderr, /unrecognized rollback/);
  assert.equal(readFileSync(join(previous, 'unrelated.txt'), 'utf8'), 'keep me');
});

test('POSIX installer native zero-Node binary fast path installs atomically without node on PATH and refuses bad SHA-256', { skip: process.platform === 'win32' }, t => {
  const root = mkdtempSync(join(tmpdir(), 'gauss-native-install-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  const tools = join(root, 'tools');
  const download = join(root, 'download');
  const stage = join(root, 'stage');
  for (const d of [bin, tools, download, stage]) mkdirSync(d, { recursive: true });

  const osTag = process.platform === 'darwin' ? 'macos' : process.platform === 'linux' ? 'linux' : null;
  const archTag = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x86_64' : null;
  if (!osTag || !archTag) return;

  const asset = `gauss-2.0.1-${osTag}-${archTag}.tar.gz`;
  executable(join(stage, 'gauss'), '#!/bin/sh\necho "gauss 2.0.1"\n');
  const archive = join(download, asset);
  execFileSync('tar', ['-czf', archive, '-C', stage, 'gauss']);
  const digest = createHash('sha256').update(readFileSync(archive)).digest('hex');
  writeFileSync(join(download, 'SHA256SUMS'), `${digest}  ${asset}\n`);

  // Restricted PATH with NO node binary at all (only POSIX system tools + fake curl)
  executable(join(tools, 'curl'), '#!/bin/sh\nset -eu\ncp "$FIXTURE_DOWNLOADS/${2##*/}" "$4"\n');
  const noNodePath = `${tools}${delimiter}/usr/bin${delimiter}/bin`;
  const env = {
    HOME: root, PATH: noNodePath, GAUSS_VERSION: 'v2.0.1',
    GAUSS_BIN_DIR: bin, FIXTURE_DOWNLOADS: download,
  };

  const ok = spawnSync('/bin/sh', [installer], { env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /Installed gauss v2\.0\.1 \(native\)/);
  assert.equal(execFileSync(join(bin, 'gauss'), { encoding: 'utf8' }).trim(), 'gauss 2.0.1');
  assert.equal(lstatSync(join(bin, 'gauss-agy')).isSymbolicLink(), true);
  assert.equal(lstatSync(join(bin, 'gauss-claude')).isSymbolicLink(), true);

  // Tampered checksum must fail closed and leave the installed binary untouched
  writeFileSync(join(download, 'SHA256SUMS'), `${'0'.repeat(64)}  ${asset}\n`);
  const bad = spawnSync('/bin/sh', [installer], { env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /SHA-256 mismatch/);
  assert.equal(execFileSync(join(bin, 'gauss'), { encoding: 'utf8' }).trim(), 'gauss 2.0.1');
});
