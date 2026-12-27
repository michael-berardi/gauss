#!/usr/bin/env python3
"""Offline worker regressions; the parent and its workers use local CLI fixtures."""
import argparse
from pathlib import Path
import unittest

import test_v2120_bridge as bridge
import test_v2134_workers as workers


class WorkerReports(unittest.TestCase):
    setUp = bridge.Bridge.setUp
    client = bridge.Bridge.client
    launch = bridge.Bridge.launch
    run_once = bridge.Bridge.run_once
    result = bridge.Bridge.result
    mock = workers.Workers.mock

    def env(self):
        env = bridge.Bridge.env(self)
        env.update(GAUSS_SELF_BIN=str(bridge.BIN), GAUSS_AGY_BIN=str(self.tmp / 'mock-agy'))
        return env

    def run_worker(self, ending):
        self.mock('put(rows(start([{"label": "one", "task": "test"}])))\ntext("done")\n',
                  {'default': ['agy/m', 'claude-code/other']})
        agy = self.tmp / 'mock-agy'
        agy.write_text(bridge.AGY_CLIENT + '''
send(method="session/update", params={"sessionId": "s", "update": {
    "sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Checked quota accounting."}}})
tool("bash", {"command": "echo one"})
tool("bash", {"command": "echo two"}, ident=2)
''' + ending)
        agy.chmod(0o700)
        self.run_once()
        return self.result()['one']

    def test_fast_calls_reach_completed_worker_report(self):
        row = self.run_worker('text("finished")\n')
        self.assertEqual(row['status'], 'completed')
        self.assertEqual((row['turns'], row['toolCalls']), (1, 2))
        self.assertIn('echo two', row['lastTool'])
        self.assertNotIn('workerProgress', row['output'])

    def test_failed_worker_keeps_progress_without_routing_on_model_words(self):
        row = self.run_worker('send(id=asked["id"], error={"code": 400, "message": "Mock rejection"})\n')
        self.assertEqual((row['status'], row['provider']), ('failed', 'agy'))
        self.assertNotIn('tried', row)
        self.assertIn('Mock rejection', row['output'])
        self.assertIn('Checked quota accounting.', row['output'])
        self.assertEqual((row['turns'], row['toolCalls']), (1, 2))
        self.assertIn('echo two', row['lastTool'])


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--bin', default=bridge.BIN)
    args, rest = parser.parse_known_args()
    bridge.BIN = Path(args.bin).resolve()
    unittest.main(argv=[__file__, *rest])
