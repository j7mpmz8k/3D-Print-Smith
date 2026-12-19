#!/usr/bin/env python3
"""Lifecycle helper for Herdr-backed Factory subagents (spawn, list, teardown).

Creates and tears down isolated Git worktree (or base-checkout) workers as tabs
inside the Coordinator's current Herdr workspace, preserving sidebar cleanliness
and tracking active worker metadata in <git-common-dir>/factory-workers.json.
"""

from __future__ import annotations

import argparse
import datetime
import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

WORKER_NAME_RE = re.compile(r"^[a-z][a-z0-9_-]{0,31}$")
SEED_CANDIDATES = ("node_modules", ".venv", "venv")
REFLINK_FS_TYPES = {"btrfs", "xfs"}


class HelperError(RuntimeError):
    """Expected operational failure reported cleanly to stderr."""


def run_cmd(
    cmd: list[str],
    cwd: Path | None = None,
    check: bool = True,
) -> subprocess.CompletedProcess[str]:
    result = subprocess.run(
        cmd,
        cwd=str(cwd) if cwd is not None else None,
        text=True,
        capture_output=True,
        check=False,
    )
    if check and result.returncode != 0:
        detail = result.stderr.strip() or result.stdout.strip() or f"exit {result.returncode}"
        raise HelperError(f"Command failed ({' '.join(cmd)}): {detail}")
    return result


def run_json(cmd: list[str], cwd: Path | None = None) -> dict[str, object]:
    result = run_cmd(cmd, cwd=cwd, check=True)
    raw = result.stdout.strip()
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise HelperError(f"Invalid JSON from {' '.join(cmd)}: {raw}") from exc
    if not isinstance(parsed, dict):
        raise HelperError(f"Expected JSON object from {' '.join(cmd)}")
    return parsed


def resolve_repo_paths(repo_arg: str | None) -> tuple[Path, Path]:
    cwd = Path(repo_arg).resolve() if repo_arg else Path.cwd().resolve()
    top = Path(run_cmd(["git", "rev-parse", "--show-toplevel"], cwd=cwd).stdout.strip()).resolve()
    common_raw = run_cmd(["git", "rev-parse", "--git-common-dir"], cwd=top).stdout.strip()
    common_dir = Path(common_raw)
    if not common_dir.is_absolute():
        common_dir = (top / common_dir).resolve()
    return top, common_dir


def state_file_path(common_dir: Path) -> Path:
    return common_dir / "factory-workers.json"


def load_state(common_dir: Path) -> dict[str, dict[str, object]]:
    path = state_file_path(common_dir)
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        raise HelperError(f"Failed to read {path}: {exc}") from exc
    if not isinstance(data, dict):
        raise HelperError(f"Corrupt worker state file: {path}")
    return data


def save_state(common_dir: Path, state: dict[str, dict[str, object]]) -> None:
    path = state_file_path(common_dir)
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(state, indent=2, sort_keys=True) + "\n", encoding="utf-8")
    tmp.replace(path)


def filesystem_info(target: Path) -> tuple[str, str]:
    probe = target if target.exists() else target.parent
    result = run_cmd(["df", "-T", str(probe)], check=False)
    if result.returncode != 0:
        return "", ""
    lines = [line for line in result.stdout.splitlines() if line.strip()]
    if len(lines) < 2:
        return "", ""
    parts = lines[-1].split()
    if len(parts) < 7:
        return "", ""
    return parts[1].lower(), parts[-1]


def seed_dependencies(repo_root: Path, worktree_path: Path) -> list[str]:
    repo_fs, repo_mount = filesystem_info(repo_root)
    wt_fs, wt_mount = filesystem_info(worktree_path)
    if repo_fs not in REFLINK_FS_TYPES or repo_fs != wt_fs or repo_mount != wt_mount:
        return []

    seeded: list[str] = []
    for name in SEED_CANDIDATES:
        src = repo_root / name
        dst = worktree_path / name
        if not src.is_dir() or dst.exists():
            continue
        res = run_cmd(["cp", "-a", "--reflink=always", str(src), str(dst)], check=False)
        if res.returncode == 0:
            seeded.append(name)
        elif dst.exists():
            shutil.rmtree(dst, ignore_errors=True)
    return seeded


def list_opencode_sessions(cwd: Path) -> list[dict[str, object]]:
    if shutil.which("opencode") is None:
        return []
    res = run_cmd(["opencode", "session", "list", "--format", "json"], cwd=cwd, check=False)
    if res.returncode != 0:
        return []
    raw = res.stdout.strip()
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
    except json.JSONDecodeError:
        return []
    if not isinstance(parsed, list):
        return []
    return [item for item in parsed if isinstance(item, dict)]


def delete_opencode_sessions(cwd: Path, session_ids: list[str]) -> list[str]:
    deleted: list[str] = []
    if shutil.which("opencode") is None:
        return deleted
    for session_id in session_ids:
        res = run_cmd(["opencode", "session", "delete", session_id], cwd=cwd, check=False)
        if res.returncode == 0:
            deleted.append(session_id)
    return deleted


def validate_herdr_env(workspace_arg: str | None) -> str:
    if os.environ.get("HERDR_ENV") != "1":
        raise HelperError("Not running inside a Herdr-managed pane (HERDR_ENV != 1).")
    workspace_id = workspace_arg or os.environ.get("HERDR_WORKSPACE_ID", "")
    if not workspace_id:
        raise HelperError("Missing workspace ID (pass --workspace or set HERDR_WORKSPACE_ID).")
    return workspace_id


def read_ppid(proc_entry: Path) -> int | None:
    try:
        stat_text = (proc_entry / "stat").read_text(encoding="utf-8", errors="ignore")
    except OSError:
        return None
    rparen = stat_text.rfind(")")
    if rparen == -1:
        return None
    fields = stat_text[rparen + 2 :].split()
    if len(fields) < 2 or not fields[1].isdigit():
        return None
    return int(fields[1])


def count_opencode_processes_for_model(model: str) -> list[int]:
    """Return root PIDs of running opencode instances pinned to `model` via env."""
    matched: dict[int, int | None] = {}
    proc_root = Path("/proc")
    if not proc_root.is_dir():
        return []
    my_pid = os.getpid()
    for entry in proc_root.iterdir():
        if not entry.name.isdigit():
            continue
        pid = int(entry.name)
        if pid == my_pid:
            continue
        try:
            cmdline = (entry / "cmdline").read_bytes().decode("utf-8", errors="ignore")
            if "opencode" not in cmdline:
                continue
            env_bytes = (entry / "environ").read_bytes()
        except OSError:
            continue
        for item in env_bytes.split(b"\x00"):
            if not item.startswith(b"OPENCODE_CONFIG_CONTENT="):
                continue
            raw_val = item.split(b"=", 1)[1].decode("utf-8", errors="ignore")
            try:
                cfg = json.loads(raw_val)
            except json.JSONDecodeError:
                continue
            if isinstance(cfg, dict) and cfg.get("model") == model:
                matched[pid] = read_ppid(entry)
                break
    return sorted(pid for pid, ppid in matched.items() if ppid not in matched)


def enforce_model_cap(
    state: dict[str, dict[str, object]],
    model: str | None,
    max_same_model: int | None,
) -> None:
    if max_same_model is None:
        return
    if max_same_model < 1:
        raise HelperError("--max-same-model must be >= 1.")
    if not model:
        raise HelperError("--max-same-model requires --model to be specified.")

    ws_ids = {
        str(rec["workspace_id"])
        for rec in state.values()
        if isinstance(rec.get("workspace_id"), str)
    }
    tabs = live_tabs_by_workspace(ws_ids)
    active_tracked = [
        name
        for name, rec in state.items()
        if rec.get("model") == model and str(rec.get("tab_id", "")) in tabs
    ]
    active_pids = count_opencode_processes_for_model(model)
    in_use = max(len(active_tracked), len(active_pids))
    if in_use >= max_same_model:
        raise HelperError(
            f"Model cap reached for '{model}' ({in_use}/{max_same_model} active; "
            f"tracked={active_tracked}, opencode_pids={active_pids}). "
            "Wait for an active worker to finish and run teardown first."
        )


def cmd_spawn(args: argparse.Namespace, extra_agent_args: list[str]) -> dict[str, object]:
    name: str = args.name
    if not WORKER_NAME_RE.match(name):
        raise HelperError(
            f"Invalid worker name '{name}'. Must match ^[a-z][a-z0-9_-]{{0,31}}$."
        )

    workspace_id = validate_herdr_env(args.workspace)
    repo_root, common_dir = resolve_repo_paths(args.repo)
    state = load_state(common_dir)
    if name in state:
        raise HelperError(
            f"Worker '{name}' is already tracked in {state_file_path(common_dir)}. "
            "Run teardown first or choose a new name."
        )
    enforce_model_cap(state, args.model, args.max_same_model)

    base_checkout = bool(args.base_checkout)
    branch: str | None = None
    seeded_deps: list[str] = []
    created_worktree = False
    created_tab_id: str | None = None

    if base_checkout:
        worker_cwd = repo_root
    else:
        branch = args.branch or f"factory/{name}"
        if args.worktree_path:
            worker_cwd = Path(args.worktree_path).resolve()
        else:
            worker_cwd = (repo_root.parent / f"{repo_root.name}-wt-{name}").resolve()
        if worker_cwd.exists():
            raise HelperError(f"Worktree path already exists: {worker_cwd}")

    before_session_ids: list[str] = []
    if args.kind == "opencode" and base_checkout:
        for session in list_opencode_sessions(repo_root):
            sid = session.get("id")
            if isinstance(sid, str):
                before_session_ids.append(sid)

    try:
        if not base_checkout and branch is not None:
            wt_cmd = ["git", "worktree", "add", "-b", branch, str(worker_cwd)]
            if args.base:
                wt_cmd.append(args.base)
            run_cmd(wt_cmd, cwd=repo_root)
            created_worktree = True
            if not args.no_seed:
                seeded_deps = seed_dependencies(repo_root, worker_cwd)

        tab_cmd = [
            "herdr",
            "tab",
            "create",
            "--workspace",
            workspace_id,
            "--cwd",
            str(worker_cwd),
            "--label",
            name,
            "--no-focus",
        ]
        if args.kind == "opencode" and args.model:
            env_payload = json.dumps({"model": args.model}, separators=(",", ":"))
            tab_cmd.extend(["--env", f"OPENCODE_CONFIG_CONTENT={env_payload}"])

        tab_resp = run_json(tab_cmd)
        result_obj = tab_resp.get("result")
        if not isinstance(result_obj, dict):
            raise HelperError(f"Unexpected herdr tab create response: {tab_resp}")
        tab_obj = result_obj.get("tab")
        pane_obj = result_obj.get("root_pane")
        if not isinstance(tab_obj, dict) or not isinstance(pane_obj, dict):
            raise HelperError(f"Missing tab or root_pane in herdr response: {tab_resp}")

        tab_id = tab_obj.get("tab_id")
        pane_id = pane_obj.get("pane_id")
        if not isinstance(tab_id, str) or not isinstance(pane_id, str):
            raise HelperError(f"Invalid tab_id/pane_id in herdr response: {tab_resp}")
        created_tab_id = tab_id

        extra_args = list(extra_agent_args)

        agent_args: list[str] = []
        if args.kind == "opencode":
            if "--standalone" not in extra_args:
                agent_args.append("--standalone")
            if "--auto" not in extra_args:
                agent_args.append("--auto")
        agent_args.extend(extra_args)

        start_cmd = [
            "herdr",
            "agent",
            "start",
            name,
            "--kind",
            args.kind,
            "--pane",
            pane_id,
            "--timeout",
            str(args.timeout),
        ]
        if agent_args:
            start_cmd.append("--")
            start_cmd.extend(agent_args)
        run_cmd(start_cmd)

        record: dict[str, object] = {
            "name": name,
            "kind": args.kind,
            "model": args.model,
            "workspace_id": workspace_id,
            "tab_id": tab_id,
            "pane_id": pane_id,
            "cwd": str(worker_cwd),
            "base_checkout": base_checkout,
            "branch": branch,
            "seeded_deps": seeded_deps,
            "before_session_ids": before_session_ids,
            "created_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        }
        state[name] = record
        save_state(common_dir, state)
        return record
    except Exception:
        if created_tab_id is not None:
            run_cmd(["herdr", "tab", "close", created_tab_id], check=False)
        if created_worktree and branch is not None:
            run_cmd(["git", "worktree", "remove", "--force", str(worker_cwd)], cwd=repo_root, check=False)
            run_cmd(["git", "branch", "-D", branch], cwd=repo_root, check=False)
        raise


def is_branch_merged(repo_root: Path, branch: str) -> bool:
    check_exists = run_cmd(["git", "rev-parse", "--verify", f"refs/heads/{branch}"], cwd=repo_root, check=False)
    if check_exists.returncode != 0:
        return True
    res = run_cmd(["git", "merge-base", "--is-ancestor", branch, "HEAD"], cwd=repo_root, check=False)
    return res.returncode == 0


def live_tabs_by_workspace(workspace_ids: set[str]) -> dict[str, dict[str, object]]:
    tabs: dict[str, dict[str, object]] = {}
    if os.environ.get("HERDR_ENV") != "1":
        return tabs
    for ws_id in workspace_ids:
        res = run_cmd(["herdr", "tab", "list", "--workspace", ws_id], check=False)
        if res.returncode != 0:
            continue
        try:
            payload = json.loads(res.stdout)
        except json.JSONDecodeError:
            continue
        result_obj = payload.get("result") if isinstance(payload, dict) else None
        tab_list = result_obj.get("tabs") if isinstance(result_obj, dict) else None
        if not isinstance(tab_list, list):
            continue
        for tab in tab_list:
            if isinstance(tab, dict) and isinstance(tab.get("tab_id"), str):
                tabs[tab["tab_id"]] = tab
    return tabs


def cmd_list(args: argparse.Namespace) -> list[dict[str, object]]:
    repo_root, common_dir = resolve_repo_paths(args.repo)
    state = load_state(common_dir)
    ws_ids = {
        str(rec["workspace_id"])
        for rec in state.values()
        if isinstance(rec.get("workspace_id"), str)
    }
    tabs = live_tabs_by_workspace(ws_ids)

    rows: list[dict[str, object]] = []
    for name in sorted(state):
        rec = state[name]
        tab_id = str(rec.get("tab_id", ""))
        tab_info = tabs.get(tab_id)
        cwd_str = str(rec.get("cwd", ""))
        branch = rec.get("branch")
        merged = is_branch_merged(repo_root, branch) if isinstance(branch, str) else True
        rows.append(
            {
                "name": name,
                "kind": rec.get("kind"),
                "model": rec.get("model"),
                "workspace_id": rec.get("workspace_id"),
                "tab_id": tab_id,
                "pane_id": rec.get("pane_id"),
                "tab_alive": tab_info is not None,
                "agent_status": tab_info.get("agent_status") if tab_info else "closed",
                "cwd": cwd_str,
                "cwd_exists": Path(cwd_str).is_dir(),
                "base_checkout": bool(rec.get("base_checkout")),
                "branch": branch,
                "branch_merged": merged,
                "created_at": rec.get("created_at"),
            }
        )
    return rows


def cmd_teardown(args: argparse.Namespace) -> dict[str, object]:
    repo_root, common_dir = resolve_repo_paths(args.repo)
    state = load_state(common_dir)
    name: str = args.name
    if name not in state:
        raise HelperError(f"Worker '{name}' not found in {state_file_path(common_dir)}.")

    rec = state[name]
    base_checkout = bool(rec.get("base_checkout"))
    branch = rec.get("branch") if isinstance(rec.get("branch"), str) else None
    worker_cwd = Path(str(rec.get("cwd", "")))
    tab_id = rec.get("tab_id") if isinstance(rec.get("tab_id"), str) else None
    kind = rec.get("kind")

    if not base_checkout and branch and not args.keep_branch and not args.force:
        if not is_branch_merged(repo_root, branch):
            raise HelperError(
                f"Branch '{branch}' is not merged into HEAD. "
                "Merge first, or pass --keep-branch or --force."
            )

    deleted_sessions: list[str] = []
    if kind == "opencode" and worker_cwd.is_dir():
        sessions = list_opencode_sessions(worker_cwd)
        target_ids: list[str] = []
        if base_checkout:
            raw_before = rec.get("before_session_ids")
            before_set = set(raw_before) if isinstance(raw_before, list) else set()
            for session in sessions:
                sid = session.get("id")
                if isinstance(sid, str) and sid not in before_set:
                    target_ids.append(sid)
        else:
            resolved_cwd = str(worker_cwd.resolve())
            for session in sessions:
                sid = session.get("id")
                sdir = session.get("directory")
                if isinstance(sid, str) and (sdir is None or str(Path(str(sdir)).resolve()) == resolved_cwd):
                    target_ids.append(sid)
        deleted_sessions = delete_opencode_sessions(worker_cwd, target_ids)

    tab_closed = False
    if tab_id and os.environ.get("HERDR_ENV") == "1":
        res = run_cmd(["herdr", "tab", "close", tab_id], check=False)
        tab_closed = res.returncode == 0

    worktree_removed = False
    if not base_checkout and worker_cwd.exists():
        wt_cmd = ["git", "worktree", "remove"]
        if args.force:
            wt_cmd.append("--force")
        wt_cmd.append(str(worker_cwd))
        run_cmd(wt_cmd, cwd=repo_root)
        worktree_removed = True

    branch_deleted = False
    if not base_checkout and branch and not args.keep_branch:
        check_exists = run_cmd(["git", "rev-parse", "--verify", f"refs/heads/{branch}"], cwd=repo_root, check=False)
        if check_exists.returncode == 0:
            flag = "-D" if args.force else "-d"
            run_cmd(["git", "branch", flag, branch], cwd=repo_root)
            branch_deleted = True

    del state[name]
    save_state(common_dir, state)
    return {
        "name": name,
        "tab_id": tab_id,
        "tab_closed": tab_closed,
        "deleted_opencode_sessions": deleted_sessions,
        "worktree_removed": worktree_removed,
        "branch": branch,
        "branch_deleted": branch_deleted,
    }


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Spawn, inspect, and tear down Herdr tab workers for /factory."
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_spawn = sub.add_parser("spawn", help="Create worktree/tab and start agent.")
    p_spawn.add_argument("name", help="Unique worker name (^[a-z][a-z0-9_-]{0,31}$).")
    p_spawn.add_argument("--kind", required=True, help="Herdr agent kind (e.g. opencode, hermes, claude).")
    p_spawn.add_argument("--model", default=None, help="OpenCode provider/model to pin via OPENCODE_CONFIG_CONTENT.")
    p_spawn.add_argument(
        "--max-same-model",
        type=int,
        default=None,
        help="Refuse spawn if N or more live workers/processes already use --model.",
    )
    p_spawn.add_argument("--branch", default=None, help="Git branch for worktree (default: factory/<name>).")
    p_spawn.add_argument("--base", default=None, help="Base Git ref for new branch (default: HEAD).")
    p_spawn.add_argument("--worktree-path", default=None, help="Custom worktree directory path.")
    p_spawn.add_argument("--base-checkout", action="store_true", help="Run in repo root without a worktree.")
    p_spawn.add_argument("--workspace", default=None, help="Herdr workspace ID (default: $HERDR_WORKSPACE_ID).")
    p_spawn.add_argument("--timeout", type=int, default=60000, help="Agent startup timeout in ms (default: 60000).")
    p_spawn.add_argument("--no-seed", action="store_true", help="Skip Btrfs/XFS reflink dependency seeding.")
    p_spawn.add_argument("--repo", default=None, help="Repository path (default: cwd).")

    p_list = sub.add_parser("list", help="List tracked factory workers and live status.")
    p_list.add_argument("--repo", default=None, help="Repository path (default: cwd).")

    p_td = sub.add_parser("teardown", help="Clean up worker sessions, tab, worktree, and merged branch.")
    p_td.add_argument("name", help="Tracked worker name.")
    p_td.add_argument("--force", action="store_true", help="Force removal even if worktree is dirty or branch unmerged.")
    p_td.add_argument("--keep-branch", action="store_true", help="Keep the Git branch after removing the worktree.")
    p_td.add_argument("--repo", default=None, help="Repository path (default: cwd).")

    return parser


def main() -> int:
    raw_argv = sys.argv[1:]
    if "--" in raw_argv:
        split_idx = raw_argv.index("--")
        cli_argv = raw_argv[:split_idx]
        extra_agent_args = raw_argv[split_idx + 1 :]
    else:
        cli_argv = raw_argv
        extra_agent_args = []

    parser = build_parser()
    args = parser.parse_args(cli_argv)
    try:
        if args.command == "spawn":
            output: object = cmd_spawn(args, extra_agent_args)
        elif args.command == "list":
            output = cmd_list(args)
        elif args.command == "teardown":
            output = cmd_teardown(args)
        else:
            raise HelperError(f"Unknown command: {args.command}")
    except HelperError as exc:
        print(json.dumps({"error": str(exc)}), file=sys.stderr)
        return 1
    print(json.dumps(output, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
