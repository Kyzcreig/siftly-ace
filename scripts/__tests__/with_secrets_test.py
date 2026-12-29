#!/usr/bin/env python3
"""with-secrets.sh takes every key from the fleet door or 1Password, never the paid key.

Hermetic: fake HOME, stub op-cached-read, and a stub command that prints the env it got.
"""
import os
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


if __name__ == "__main__":
    unittest.main()
