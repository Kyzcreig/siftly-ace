#!/usr/bin/env python3
"""with-secrets.sh takes every key from the fleet door or 1Password, never the paid key.

Hermetic: fake HOME, stub op-cached-read, and a stub command that prints the env it got.
"""
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

WRAPPER = Path(__file__).resolve().parents[1] / "with-secrets.sh"
DOOR_URL = "http://127.0.0.1:18829/c/siftly/v1"
PRINT_ENV = (
    'printf "%s|%s|%s\\n" "${SIFTLY_EMBED_BASE_URL:-<unset>}" '
    '"${SIFTLY_EMBED_API_KEY:-<unset>}" "${OPENAI_API_KEY:-<unset>}"'
)


class WithSecretsEmbedDoorTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.op = self.home / "op-cached-read"
        self.op.write_text("#!/bin/sh\necho fake-op-value\n")
        self.op.chmod(0o755)
        self.key_file = self.home / ".hermes" / "secrets" / "openai-door-caller-siftly.key"
        self.key_file.parent.mkdir(parents=True)

    def run_wrapper(self, print_env=PRINT_ENV, **extra):
        env = {
            "HOME": str(self.home),
            "PATH": os.environ["PATH"],
            "OP_CACHED_READ": str(self.op),
            **extra,
        }
        return subprocess.run(
            ["bash", str(WRAPPER), "bash", "-c", print_env],
            env=env, capture_output=True, text=True, timeout=30,
        )

    def test_defaults_to_door_with_caller_key(self):
        self.key_file.write_text("fake-door-key\n")
        res = self.run_wrapper()
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(res.stdout.strip(), f"{DOOR_URL}|fake-door-key|<unset>")
        self.assertNotIn("fake-door-key", res.stderr)

    def test_preset_values_win_and_need_no_key_file(self):
        res = self.run_wrapper(
            SIFTLY_EMBED_BASE_URL="http://other:1/v1", SIFTLY_EMBED_API_KEY="preset"
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        self.assertEqual(res.stdout.strip(), "http://other:1/v1|preset|<unset>")

    def assert_refused(self, res):
        self.assertNotEqual(res.returncode, 0)
        self.assertEqual(res.stdout, "", "the command must not run")
        self.assertIn("embeddings door key", res.stderr)
        self.assertIn(str(self.key_file), res.stderr)

    def test_missing_key_file_fails_the_run(self):
        self.assert_refused(self.run_wrapper())

    def test_empty_key_file_fails_the_run(self):
        for content in ("", " \n"):
            with self.subTest(content=content):
                self.key_file.write_text(content)
                self.assert_refused(self.run_wrapper())

    def run_translate(self, **extra):
        self.key_file.write_text("fake-door-key\n")
        res = self.run_wrapper(
            'printf "%s|%s\\n" "${SIFTLY_TRANSLATE_API_KEY:-<unset>}" "${SIFTLY_TRANSLATE:-<unset>}"',
            **extra,
        )
        self.assertEqual(res.returncode, 0, res.stderr)
        return res

    def test_translate_key_comes_from_1password(self):
        self.op.write_text(
            '#!/bin/sh\ncase "$1" in */cliproxyapi-caller-siftly/password) echo fake-caller-key;; *) exit 1;; esac\n'
        )
        res = self.run_translate()
        self.assertEqual(res.stdout.strip(), "fake-caller-key|<unset>")
        self.assertNotIn("fake-caller-key", res.stderr)

    def test_preset_translate_key_wins(self):
        res = self.run_translate(SIFTLY_TRANSLATE_API_KEY="preset")
        self.assertEqual(res.stdout.strip(), "preset|<unset>")

    def test_no_translate_key_turns_translation_off(self):
        for body in ("exit 1", "exit 0"):
            with self.subTest(body=body):
                self.op.write_text(f"#!/bin/sh\n{body}\n")
                res = self.run_translate()
                self.assertEqual(res.stdout.strip(), "<unset>|0")
                self.assertIn("translation OFF", res.stderr)


# What another process can read about this one: the environment it was exec'd with.
# macOS `pgrep -fl` prints that after the title once node has rewritten process.title
# (-a below: pgrep leaves out its own ancestors, and the probe is one).
NODE_PROBE = """
const cp = require('child_process'), fs = require('fs');
process.title = 'npm run start';
const seen = process.platform === 'linux'
  ? fs.readFileSync('/proc/self/environ', 'utf8')
  : ['ps eww -p ' + process.pid, 'pgrep -afl "npm run start"'].map(c => cp.spawnSync('/bin/sh', ['-c', c]).stdout).join();
const names = ['SIFTLY_TRANSLATE_API_KEY', 'SIFTLY_EMBED_API_KEY', 'X_OAUTH_CLIENT_ID', 'X_OAUTH_CLIENT_SECRET'];
console.log(JSON.stringify({
  values: names.map(n => process.env[n] ?? null),
  visible: names.filter(n => seen.includes(n + '=')),
  argv: process.argv.slice(2),
  model: process.env.SIFTLY_TRANSLATE_MODEL,
  off: process.env.SIFTLY_TRANSLATE ?? null,
}));
"""


@unittest.skipUnless(shutil.which("node"), "needs node")
class WithSecretsNodeModeTest(unittest.TestCase):
    """--node: the server gets its secrets, and its exec environment does not hold them."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.op = self.home / "op-cached-read"
        self.write_op("echo 'fake #op \"$value'")
        key_file = self.home / ".hermes" / "secrets" / "openai-door-caller-siftly.key"
        key_file.parent.mkdir(parents=True)
        key_file.write_text("fake-door-key\n")
        self.probe = self.home / "probe.js"
        self.probe.write_text(NODE_PROBE)

    def write_op(self, body):
        self.op.write_text(f"#!/bin/sh\n{body}\n")
        self.op.chmod(0o755)

    def run_node(self, *prefix, **extra):
        return subprocess.run(
            ["bash", str(WRAPPER), *prefix, str(self.probe), "start", "-p", "3000"],
            env={"HOME": str(self.home), "PATH": os.environ["PATH"], "OP_CACHED_READ": str(self.op), **extra},
            capture_output=True, text=True, timeout=30,
        )

    def probe_result(self, *prefix, **extra):
        res = self.run_node(*prefix, **extra)
        self.assertEqual(res.returncode, 0, res.stderr)
        return json.loads(res.stdout)

    def test_secrets_reach_node_but_not_its_exec_environment(self):
        got = self.probe_result("--node")
        op = 'fake #op "$value'
        self.assertEqual(got["values"], [op, "fake-door-key", op, op])
        self.assertEqual(got["visible"], [])
        self.assertEqual(got["argv"], ["start", "-p", "3000"])
        self.assertEqual(got["model"], "terra")

    def test_probe_sees_secrets_in_the_ordinary_mode(self):
        # Control: without --node the same probe finds them, so an empty list above means something.
        self.assertIn("SIFTLY_TRANSLATE_API_KEY", self.probe_result("node")["visible"])

    def test_inherited_secret_is_taken_out_of_the_environment_too(self):
        got = self.probe_result("--node", SIFTLY_TRANSLATE_API_KEY="preset")
        self.assertEqual(got["values"][0], "preset")
        self.assertEqual(got["visible"], [])

    def test_no_translate_key_still_starts_with_translation_off(self):
        self.write_op("exit 1")
        got = self.probe_result("--node")
        self.assertEqual(got["values"], [None, "fake-door-key", None, None])
        self.assertEqual(got["off"], "0")

    def test_value_the_env_file_cannot_carry_stops_the_run(self):
        res = self.run_node("--node", SIFTLY_TRANSLATE_API_KEY="bad'value")
        self.assertNotEqual(res.returncode, 0)
        self.assertEqual(res.stdout, "")
        self.assertIn("SIFTLY_TRANSLATE_API_KEY", res.stderr)
        self.assertNotIn("bad'value", res.stderr)

    def test_web_server_starts_next_in_node_mode(self):
        last = (WRAPPER.parent / "web-server.sh").read_text().strip().splitlines()[-1]
        self.assertIn("with-secrets.sh\" --node ", last)


if __name__ == "__main__":
    unittest.main()
