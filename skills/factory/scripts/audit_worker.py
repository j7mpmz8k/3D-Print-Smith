#!/usr/bin/env python3
"""Pre-audit validator and handoff archiver for /factory workers.

Verifies that a worker wrote a complete 7-section Handoff Report, checks that
committed and uncommitted changes stay within assigned file/directory scope,
extracts reported deviations, and optionally archives the handoff report.
"""

from __future__ import annotations

import argparse
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

REQUIRED_SECTIONS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("Files changed", ("files changed",)),
    ("Observation", ("observation",)),
    ("Logic Chain", ("logic chain",)),
    ("Caveats", ("caveats",)),
    ("Couldn't do / did differently", ("couldn't do", "could not do", "did differently")),
    ("Verification Method", ("verification",)),
    ("Conclusion", ("conclusion",)),
)

HEADING_LINE_RE = re.compile(r"^\s*(?:#{1,6}\s+|\d+\.\s+\*\*|\*\*)(.+)$")


class AuditError(RuntimeError):
    """Operational failure while inspecting worker output."""


def run_git(cmd: list[str], cwd: Path) -> str:
    res = subprocess.run(
        ["git", *cmd],
        cwd=str(cwd),
        text=True,
        capture_output=True,
        check=False,
    )
    if res.returncode != 0:
        detail = res.stderr.strip() or res.stdout.strip() or f"exit {res.returncode}"
        raise AuditError(f"git {' '.join(cmd)} failed: {detail}")
    return res.stdout


def parse_changed_files(worker_dir: Path, base_ref: str) -> list[str]:
    files: set[str] = set()

    committed = run_git(["diff", "--name-only", f"{base_ref}...HEAD"], worker_dir)
    for line in committed.splitlines():
        cleaned = line.strip()
        if cleaned:
            files.add(cleaned)

    status = run_git(["status", "--porcelain=v1", "-uall"], worker_dir)
    for raw_line in status.splitlines():
        if len(raw_line) < 4:
            continue
        entry = raw_line[3:].strip()
        if " -> " in entry:
            entry = entry.split(" -> ", 1)[1].strip()
        entry = entry.strip('"')
        if entry:
            files.add(entry)

    return sorted(files)


def is_allowed_path(rel_path: str, allowed_rules: list[str]) -> bool:
    norm = rel_path.lstrip("./")
    if norm == ".agents" or norm.startswith(".agents/"):
        return True
    for raw_rule in allowed_rules:
        rule = raw_rule.strip().lstrip("./").rstrip("/")
        if not rule:
            continue
        if norm == rule or norm.startswith(f"{rule}/"):
            return True
    return False


def validate_handoff(handoff_path: Path) -> tuple[bool, list[str], str]:
    if not handoff_path.is_file():
        return False, [label for label, _ in REQUIRED_SECTIONS], ""

    content = handoff_path.read_text(encoding="utf-8", errors="replace")
    if not content.strip():
        return False, [label for label, _ in REQUIRED_SECTIONS], ""

    lines = content.splitlines()
    heading_texts: list[tuple[int, str]] = []
    for idx, line in enumerate(lines):
        match = HEADING_LINE_RE.match(line)
        if match:
            heading_texts.append((idx, match.group(1).lower()))

    missing: list[str] = []
    deviations_text = ""

    for label, keywords in REQUIRED_SECTIONS:
        found_idx: int | None = None
        for idx, heading in heading_texts:
            if any(kw in heading for kw in keywords):
                found_idx = idx
                break
        if found_idx is None:
            missing.append(label)
        elif label.startswith("Couldn't do"):
            end_idx = len(lines)
            for next_idx, _ in heading_texts:
                if next_idx > found_idx:
                    end_idx = next_idx
                    break
            body = "\n".join(lines[found_idx + 1 : end_idx]).strip()
            deviations_text = body

    return len(missing) == 0, missing, deviations_text


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description="Validate a /factory worker handoff, check file scope, and archive the report."
    )
    parser.add_argument("worker", help="Worker name matching .agents/factory/<worker>/handoff.md.")
    parser.add_argument("--dir", default=".", help="Worker checkout or worktree directory (default: cwd).")
    parser.add_argument("--base", default="HEAD", help="Base Git ref to diff against (default: HEAD).")
    parser.add_argument(
        "--allowed",
        nargs="*",
        default=None,
        help="Allowed relative file paths or directory prefixes for this worker.",
    )
    parser.add_argument(
        "--archive",
        default=None,
        help="Destination path to archive handoff.md (e.g. scratch/worker-summaries/<m>-<worker>.md).",
    )
    return parser


def main() -> int:
    args = build_parser().parse_args()
    worker_dir = Path(args.dir).resolve()
    if not worker_dir.is_dir():
        print(json.dumps({"error": f"Worker directory does not exist: {worker_dir}"}), file=sys.stderr)
        return 1

    handoff_path = worker_dir / ".agents" / "factory" / args.worker / "handoff.md"
    handoff_exists = handoff_path.is_file()
    handoff_valid, missing_sections, deviations = validate_handoff(handoff_path)

    try:
        changed_files = parse_changed_files(worker_dir, args.base)
    except AuditError as exc:
        print(json.dumps({"error": str(exc)}), file=sys.stderr)
        return 1

    allowed_rules = args.allowed
    out_of_scope: list[str] = []
    if allowed_rules is not None:
        out_of_scope = [f for f in changed_files if not is_allowed_path(f, allowed_rules)]

    archived_to: str | None = None
    if args.archive and handoff_exists:
        dest = Path(args.archive).resolve()
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(handoff_path, dest)
        archived_to = str(dest)

    passed = handoff_valid and len(out_of_scope) == 0
    report = {
        "worker": args.worker,
        "worker_dir": str(worker_dir),
        "handoff_path": str(handoff_path),
        "handoff_exists": handoff_exists,
        "handoff_valid": handoff_valid,
        "missing_sections": missing_sections,
        "deviations": deviations,
        "changed_files": changed_files,
        "out_of_scope_files": out_of_scope,
        "archived_to": archived_to,
        "passed": passed,
    }
    print(json.dumps(report, indent=2))
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
