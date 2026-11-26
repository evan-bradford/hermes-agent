"""``hermes --in DIR`` beats a persistent ``terminal.cwd`` (regression guard).

The launch policy travels in each session's ``session.create``: the TUI sends its launch
directory as ``HERMES_TUI_CWD`` and the classic CLI sends ``cwd``. Neither may fall back to
the profile's configured ``terminal.cwd`` or to a ``TERMINAL_CWD`` a parent surface bridged
from it, which re-homed ``--in`` sessions in the configured workspace.
"""

import os
import sys
from argparse import Namespace
from pathlib import Path

import pytest

from hermes_cli import main_tui_launch


@pytest.fixture
def dirs(tmp_path, monkeypatch):
    configured, target, launch = (tmp_path / name for name in ("configured", "target", "launch"))
    for path in (configured, target, launch):
        path.mkdir()
    (Path(os.environ["HERMES_HOME"]) / "config.yaml").write_text(
        f"terminal:\n  backend: local\n  cwd: {configured}\n", encoding="utf-8")
    monkeypatch.delenv("TERMINAL_ENV", raising=False)
    # What a launcher that bridged terminal.cwd leaves behind.
    monkeypatch.setenv("TERMINAL_CWD", str(configured))
    monkeypatch.setenv("HERMES_PYTHON", sys.executable)
    monkeypatch.chdir(launch)
    return configured, target


def _chat_args(target: Path, *, tui: bool) -> Namespace:
    return Namespace(in_dir=str(target), resume=None, continue_last=None, tui=tui,
                     worktree=False, no_restore_cwd=False)


def test_tui_in_dir_beats_configured_terminal_cwd(dirs, monkeypatch):
    from hermes_cli import main

    _configured, target = dirs
    args = _chat_args(target, tui=True)
    main._resolve_chat_session_args(args, use_tui=True)

    captured = {}
    monkeypatch.setattr(main_tui_launch, "_make_tui_argv",
                        lambda tui_dir, tui_dev, notices=None: (["node", "dist/entry.js"], Path(".")))
    monkeypatch.setattr(main.subprocess, "call",
                        lambda argv, cwd=None, env=None: captured.update({"env": env}) or 1)
    with pytest.raises(SystemExit):
        main._launch_tui()

    env = captured["env"]
    assert args.no_restore_cwd is True
    assert Path(env["HERMES_TUI_CWD"]).resolve() == target.resolve()
    assert Path(env["TERMINAL_CWD"]).resolve() == target.resolve()


def test_classic_chat_in_dir_beats_configured_terminal_cwd(dirs):
    from hermes_cli import main
    from hermes_cli.gateway_chat import _caller_cwd

    _configured, target = dirs
    args = _chat_args(target, tui=False)
    main._resolve_chat_session_args(args, use_tui=False)

    assert Path(_caller_cwd(args)) == target.resolve()
    assert Path(os.environ["TERMINAL_CWD"]).resolve() == target.resolve()
