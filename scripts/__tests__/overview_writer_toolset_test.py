"""The overview model call gets post text in its prompt, so it must name its own toolset.

With no `-t`, or an empty one, `hermes -z` falls back to the full default set (shell, files, web).
"""
import os
import subprocess
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import overview_writer as ow  # noqa: E402


def test_model_call_passes_an_explicit_harmless_toolset(monkeypatch):
    seen = []

    def fake_run(argv, **_kw):
        seen.append(argv)
        return subprocess.CompletedProcess(argv, 0, "<<<OVERVIEW>>>\nx\n<<<END>>>", "")

    monkeypatch.setattr(ow.subprocess, "run", fake_run)
    assert ow.call_model("p", "prov", "m") == "x"
    argv = seen[0]
    assert "-t" in argv, "no toolset named: the call gets the full default set"
    assert argv[argv.index("-t") + 1] == "todo"


if __name__ == "__main__":
    import pytest
    raise SystemExit(pytest.main([__file__, "-q"]))
