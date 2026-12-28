#!/usr/bin/env python3
"""Start a new chat with just `gauss`, without a provider request or a real profile."""
import json
import os
import subprocess
import unittest

import test_v2120_bridge as bridge


class Bare(unittest.TestCase):
    def setUp(self):
        self.h = bridge.Bridge()
        self.h.setUp()
        self.addCleanup(self.h.doCleanups)
        self.dir = self.h.tmp / 'settings'
        self.dir.mkdir()
        self.saved = self.dir / 'last-route.json'
        self.env = dict(PATH=os.environ['PATH'], HOME=str(self.h.tmp), GAUSS_CONFIG_DIR=str(self.dir),
                        GAUSS_NO_UPDATE_CHECK='1', GAUSS_NO_MODEL_PROBE='1', TERM='xterm-256color', NO_COLOR='1')

    def chat(self, *flags, lines=(), **extra):
        master, slave = os.openpty()
        try:
            proc = subprocess.Popen([str(bridge.BIN.resolve()), *flags], cwd=self.h.work, env={**self.env, **extra},
                                    stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
        finally:
            os.close(slave)
        try:
            out = self.h.opened(master)
            self.assertIn(b'GAUSS', out)
            for command in lines:
                if command == '/model':
                    os.write(master, b'/model\r')
                    out += self.h.pump(master, 0.35)
                    os.write(master, b'\x1b')
                    out += self.h.pump(master, 0.25)
                else:
                    os.write(master, command.encode() + b'\r')
                    out += self.h.pump(master, 0.4)
            os.write(master, b'/quit\r')
            out += self.h.pump(master, 3, lambda: proc.poll() is not None)
            self.assertEqual(proc.wait(timeout=3), 0, out)
            return out.decode()
        finally:
            if proc.poll() is None:
                proc.kill(); proc.wait()
            os.close(master)

    def test_last_selection_not_the_previous_conversation(self):
        self.chat('--provider', 'claude-code', '-m', 'alpha', '--effort', 'high', '--api-key', 'do-not-save')
        self.assertEqual(json.loads(self.saved.read_text()), dict(provider='claude-code', model='alpha', effort='high'))
        self.assertEqual(self.saved.stat().st_mode & 0o777, 0o600)
        first = self.chat(lines=['/model', '/model agy beta low', '/thinking medium'])
        self.assertIn('claude-code / alpha (effort: high)', first)
        self.chat('-m', 'claude-code/discard', '--no-persist', lines=['/thinking low'])
        second = self.chat(lines=['/model'])
        self.assertIn('agy / beta (effort: medium)', second)
        self.assertNotIn('alpha', second)
        self.assertEqual(len(list(self.h.tmp.glob('.local/share/gauss/sessions/*/transcript.json'))), 3)
        self.assertIn('override', self.chat(GAUSS_PROVIDER='claude-code', GAUSS_MODEL='override'))

    def test_first_use_and_invalid_selection_stay_interactive(self):
        self.saved.write_text('{')
        self.assertIn('Choose a model', self.chat(lines=['/model agy test-model high']))
        old = self.saved.read_bytes()
        (self.dir / 'config.json').write_text(json.dumps({'blockedModels': [{'match': 'agy/test-model'}]}))
        blocked = self.chat(lines=['not sent', '/thinking low'])
        self.assertGreaterEqual(blocked.count('is blocked'), 2)
        self.assertEqual(self.saved.read_bytes(), old)
        # A remembered TUI selection is never a default for a script.
        result = subprocess.run([str(bridge.BIN), '--json', '-p', 'hi'], env=self.env, text=True, capture_output=True, timeout=5)
        self.assertIn('specify --provider', result.stderr)

    def test_upgrade_reads_only_last_interactive_metadata(self):
        root = self.h.tmp / '.local/share/gauss/sessions'
        for i in range(22):
            folder = root / str(i)
            folder.mkdir(parents=True)
            (folder / 'transcript.json').write_text('not a chat to load')
            (folder / 'meta.json').write_text(json.dumps(dict(provider='agy', model=f'choice-{i}', updatedAtMs=i+1)))
            if i < 2:
                (folder / 'transcript.json.screen.json').touch()
        self.assertIn('agy / choice-1', self.chat(lines=['/model']))

    def test_selection_after_file_defaults_and_effort_reset(self):
        config = self.dir / 'config.json'
        original = json.dumps(dict(provider='agy', model='old', effort='high'))
        config.write_text(original)
        self.assertIn('old', self.chat(lines=['/model agy newer', '/thinking off']))
        shown = self.chat(lines=['/model'])
        self.assertIn('agy / newer', shown)
        self.assertNotIn('effort: high', shown)
        self.assertEqual(config.read_text(), original)

    def test_custom_gateway_is_not_replaced_by_a_public_endpoint(self):
        self.chat('-m', 'openai-chat/local', '--base-url', 'http://127.0.0.1:9/private', '--api-key', 'temporary')
        self.assertNotIn('private', self.saved.read_text())
        self.assertNotIn('temporary', self.saved.read_text())
        self.assertGreaterEqual(self.chat(lines=['/model openai-chat/local'], OPENAI_API_KEY='unrelated').count('previous gateway'), 2)


if __name__ == '__main__':
    unittest.main()
