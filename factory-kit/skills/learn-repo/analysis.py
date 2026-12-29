"""Run reviewed static checks against a clean branch, or collect a read-only baseline."""

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import uuid

HERE = Path(__file__).resolve().parent
SUFFIX = {
    "gofmt": ".go",
    "domain": ".go",
    "golangci": ".go",
    "swiftlint": ".swift",
    "swift-format": ".swift",
    "swift-policy": ".swift",
    "eslint": (".ts", ".vue"),
    "indexed-access": (".ts", ".vue"),
    "prettier": (".ts", ".vue", ".css"),
}
FINAL = {"indexed-access", "golangci"}
SKIP = {"vendor", "node_modules", ".build", "Pods", "dist", "build", "generated"}
MODES = {"block", "advise", "observe"}


def run(root, args, codes=(0,), data=None, timeout=60):
    result = subprocess.run(
        args,
        cwd=root,
        text=True,
        errors="replace",
        capture_output=True,
        input=data,
        timeout=timeout,
    )
    if result.returncode not in codes:
        raise RuntimeError(
            f"{Path(args[0]).name} exited {result.returncode}: "
            + (result.stderr or result.stdout).strip()[:180]
        )
    return result


def git(root, *args):
    return run(root, ["git", *args]).stdout


def resolve(root, name):
    path = root / name
    if (
        not name
        or Path(name).is_absolute()
        or ".." in Path(name).parts
        or path.resolve() != path
    ):
        raise ValueError("Unsafe or redirected analysis path")
    return path


def validate(plan):
    if plan.get("version") != 1 or not plan.get("scopes"):
        raise ValueError("Expected a reviewed version 1 analysis plan with scopes")
    shared = plan.get("sharedApi")
    policy = any("swift-policy" in scope["checks"] for scope in plan["scopes"])
    if policy and shared is None:
        # Without this key one rule would stop reporting and nobody would notice.
        raise ValueError(
            'swift-policy needs "sharedApi" beside "version". List each filePrefix '
            "and access to report, or use an empty list to turn that rule off"
        )
    if shared is not None and (
        not policy
        or not isinstance(shared, list)
        or not all(
            isinstance(row, dict)
            and set(row) == {"filePrefix", "access"}
            and all(isinstance(v, str) and v.strip() for v in row.values())
            for row in shared
        )
    ):
        raise ValueError(
            "Expected sharedApi to list filePrefix and access pairs for a swift-policy check"
        )
    seen = set()
    for scope in plan["scopes"]:
        if set(scope) - {
            "root",
            "checks",
            "rules",
            "domain",
            "shared",
            "prepare",
            "prepareFinal",
            "source",
        }:
            raise ValueError("Unknown scope setting")
        if scope.get("prepare") not in {None, "npm", "pnpm"}:
            raise ValueError("Unsupported package manager")
        directory = scope["root"]
        if (
            not directory
            or Path(directory).is_absolute()
            or ".." in Path(directory).parts
            or str(Path(directory)) != directory
            or not scope["checks"]
        ):
            raise ValueError("Invalid analysis scope")
        for tool, mode in scope["checks"].items():
            if tool not in SUFFIX or mode not in MODES or (directory, tool) in seen:
                raise ValueError(f"Invalid or duplicate check {directory}/{tool}")
            seen.add((directory, tool))
        for key, mode in scope.get("rules", {}).items():
            if key.split("/", 1)[0] not in scope["checks"] or mode not in MODES:
                raise ValueError("Unknown check or enforcement mode")
        if "domain" in scope["checks"] and not scope.get("domain"):
            raise ValueError("Missing domain directory")


def new_lines(root, base, head, path):
    patch = git(
        root,
        "--literal-pathspecs",
        "diff",
        "--no-color",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        "-U0",
        base,
        head,
        "--",
        path,
    )
    return [
        (int(first), int(first) + int(length or 1))
        for first, length in re.findall(
            r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@", patch, re.M
        )
    ]


def run_check(tool, scope, cwd, paths, tools, shared=()):
    names = ["./" + p for p in paths]
    if tool == "gofmt":
        return [
            (p, 0, "format")
            for p in run(cwd, ["gofmt", "-l", *names]).stdout.splitlines()
        ]
    if tool == "domain":
        module = re.search(r"(?m)^module\s+(\S+)", (cwd / "go.mod").read_text())[
            1
        ].strip('"')
        request = dict(
            Files=paths,
            Module=module,
            Domain=scope["domain"],
            Allowed=scope.get("shared", []),
        )
        # The parser reads files without importing application packages.
        return json.loads(
            run(
                cwd, ["go", "run", str(HERE / "domain.go")], data=json.dumps(request)
            ).stdout
        )
    if tool == "golangci":
        cmd = [
            tools / "bin/golangci-lint",
            "run",
            "--no-config",
            "--show-stats=false",
            "--timeout=4m",
            "--enable-only=staticcheck,errcheck,ineffassign,bodyclose,sqlclosecheck,contextcheck,gocyclo",
            "--max-issues-per-linter=0",
            "--max-same-issues=0",
            "--output.json.path=stdout",
            "--output.text.path=/dev/null",
            "./...",
        ]
        result = run(cwd, cmd, (0, 1), timeout=260)
        issues = json.loads(result.stdout)["Issues"] or []
        if result.returncode and not issues:
            raise ValueError("Missing linter results")
        return [
            (i["Pos"]["Filename"], i["Pos"]["Line"], i["FromLinter"]) for i in issues
        ]
    if tool == "eslint":
        # Typed Vue lint retains compiler state per file. Bound its lifetime on large diffs.
        issues = []
        for offset in range(0, len(paths), 48):
            rows = run(cwd, ["node", HERE / "web-lint.cjs", tools / "web"],
                       data=json.dumps(paths[offset:offset + 48]))
            issues.extend(json.loads(rows.stdout))
        return issues
    if tool == "prettier":
        cmd = [
            tools / "web/node_modules/.bin/prettier",
            "--no-config",
            "--no-editorconfig",
            "--ignore-path",
            os.devnull,
            "--list-different",
            *names,
        ]
        return [(p, 0, "format") for p in run(cwd, cmd, (0, 1)).stdout.splitlines()]
    if tool == "indexed-access":
        config = (
            "tsconfig.app.json"
            if (cwd / "tsconfig.app.json").is_file()
            else "tsconfig.json"
        )
        result = run(
            cwd,
            [
                "./node_modules/.bin/vue-tsc",
                "-p",
                config,
                "--pretty",
                "false",
                "--noEmit",
                "--noUncheckedIndexedAccess",
            ],
            (0, 1, 2),
        )
        rows = [
            (p, int(line), rule)
            for p, line, rule in re.findall(
                r"^(.+)\((\d+),\d+\): error (TS\d+):", result.stdout, re.M
            )
        ]
        if result.returncode and not rows:
            raise ValueError("Missing TypeScript diagnostics")
        return rows
    if tool == "swiftlint":
        cmd = [
            "swiftlint",
            "lint",
            "--quiet",
            "--no-cache",
            "--reporter",
            "json",
            "--only-rule",
            "force_try",
            "--only-rule",
            "force_cast",
            "--only-rule",
            "cyclomatic_complexity",
            "--only-rule",
            "unused_closure_parameter",
            *names,
        ]
        result = run(cwd, cmd, (0, 2))
        rows = json.loads(result.stdout)
        if result.returncode and not rows:
            raise ValueError("Missing SwiftLint diagnostics")
        return [(r["file"], r["line"], r["rule_id"]) for r in rows]
    if tool == "swift-format":
        result = run(
            cwd,
            ["xcrun", "swift-format", "lint", "--configuration", "{}", *names],
            timeout=120,
        )
        diagnostics = result.stderr + result.stdout
        files = set(re.findall(r"^(.+?):\d+:\d+: warning: ", diagnostics, re.M))
        return [(path, 0, "format") for path in sorted(files)]
    if tool == "swift-policy":
        rows = []
        for p in paths:
            test = "Tests/" in p or p.endswith("Tests.swift")
            for n, line in enumerate((cwd / p).read_text().splitlines(), 1):
                code = line.split("//", 1)[0]
                if test and re.search(r"\b(?:Task|Thread)\.sleep\b", code):
                    rows.append((p, n, "test-delay"))
                if any(
                    Path(p).name.startswith(row["filePrefix"]) and row["access"] in code
                    for row in shared
                ):
                    rows.append((p, n, "shared-api"))
                if re.search(r"@unchecked\s+Sendable|nonisolated\s*\(unsafe\)", code):
                    rows.append((p, n, "isolation-escape"))
        return rows
    raise ValueError("Unsupported tool")


def scan(root, plan, phase, base, head, tools):
    validate(plan)
    baseline = phase == "baseline"
    args = (
        ["ls-files", "-z"]
        if baseline
        else [
            "diff",
            "--no-renames",
            "--name-only",
            "-z",
            "--diff-filter=ACMT",
            base,
            head,
        ]
    )
    files = [
        Path(p)
        for p in git(root, *args).split("\0")
        if p and not SKIP.intersection(Path(p).parts)
    ]
    checks, hunks = [], {}
    for scope in plan["scopes"]:
        directory = scope["root"]
        cwd = resolve(root, directory)
        # Dependency preparation is opt-in on enrolled targets. Discovery and baseline never install.
        prepare = scope.get("prepare")
        web_change = any(
            p.is_relative_to(directory) and p.suffix in (".ts", ".vue") for p in files
        )
        needed = web_change or (phase == "final" and scope.get("prepareFinal", False))
        if (
            prepare
            and not baseline
            and needed
            and not (cwd / "node_modules/.bin/vue-tsc").is_file()
        ):
            if (cwd / "node_modules").exists():
                raise ValueError(
                    "Incomplete dependency installation. Restore the locked web dependencies."
                )

            manager = {
                "npm": ["npm", "ci", "--no-audit", "--no-fund"],
                "pnpm": ["pnpm", "install", "--frozen-lockfile"],
            }[prepare]
            run(cwd, [*manager, "--ignore-scripts"], timeout=240)
        for tool, mode in scope["checks"].items():
            if phase == "pre-review" and tool in FINAL:
                continue
            started = time.monotonic()
            paths = [
                str(p.relative_to(directory))
                for p in files
                if p.is_relative_to(directory) and p.name.endswith(SUFFIX[tool])
            ]
            rules = scope.get("rules", {})
            blocking = mode == "block" or any(
                k.startswith(tool + "/") and v == "block" for k, v in rules.items()
            )
            check = dict(
                root=directory,
                tool=tool,
                mode=mode,
                files=len(paths),
                status="skipped",
                rules=[],
                blocked=0,
            )
            checks.append(check)
            if tool in {"eslint", "indexed-access"} and scope.get("source"):
                resolve(cwd, scope["source"])
                paths = [p for p in paths if Path(p).is_relative_to(scope["source"])]
                check["files"] = len(paths)
            try:
                if not paths:
                    continue
                for p in paths:
                    if not resolve(cwd, p).is_file():
                        raise ValueError("Input unavailable")
                known = set(paths)
                counts = Counter()
                for name, line, rule in run_check(
                    tool, scope, cwd, paths, tools, plan.get("sharedApi") or ()
                ):
                    path = Path(name)
                    if path.is_absolute():
                        path = path.relative_to(cwd)
                    if str(path) not in known:
                        if tool not in FINAL:
                            raise ValueError("Unexpected tool output path")
                        continue
                    file = str(Path(directory) / path)
                    if not baseline and line:
                        if file not in hunks:
                            hunks[file] = new_lines(root, base, head, file)
                        if not any(a <= line < b for a, b in hunks[file]):
                            continue
                    selected = rules.get(tool + "/" + rule, mode)
                    counts[rule, selected] += 1
                    if not baseline and selected == "block":
                        check["blocked"] += 1
                    if (
                        not baseline
                        and selected != "observe"
                        and counts[rule, selected] <= 3
                    ):
                        print(
                            f"{selected} {tool}/{rule} {file}"
                            + (f":{line}" if line else "")
                        )
                check["rules"] = [
                    dict(rule=r, mode=m, count=n)
                    for (r, m), n in sorted(counts.items())
                ]
                check["status"] = "blocked" if check["blocked"] else "complete"
            except (
                OSError,
                ValueError,
                KeyError,
                TypeError,
                RuntimeError,
                subprocess.TimeoutExpired,
            ) as error:
                check["status"] = "unavailable"
                check["blocked"] = int(blocking and not baseline)
                print(
                    f"{tool} unavailable in {directory}: {str(error)[:180]}",
                    file=sys.stderr,
                )
            finally:
                check["durationMs"] = round(1000 * (time.monotonic() - started))
    return checks


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("profile", type=Path)
    cli.add_argument(
        "--phase", choices=["baseline", "pre-review", "final"], default="baseline"
    )
    cli.add_argument("--tools", type=Path)
    cli.add_argument("--out", type=Path)
    cli.add_argument("--ticket", default="")
    args = cli.parse_args()
    root = Path.cwd().resolve()
    profile = args.profile.resolve(strict=True)
    plan = json.loads(profile.read_text())
    try:
        validate(plan)
    except ValueError as error:
        # The gate receipt keeps the lines that start with a mode.
        baseline = args.phase == "baseline"
        print(f"block {profile.name}: {error}", file=sys.stderr if baseline else sys.stdout)
        return 2 if baseline else 1
    controller = HERE.parents[1]
    if controller.name in {".agents", ".claude", ".kiro", ".cursor"}:
        controller = controller.parent
    state = controller / ".swamp"
    head = git(root, "rev-parse", "HEAD").strip()
    base = os.getenv("FACTORY_BASE", "")
    if args.phase != "baseline" and (
        head != os.getenv("FACTORY_HEAD") or not re.fullmatch("[0-9a-f]{40}", base)
    ):
        cli.error("Expected the verified HEAD and merge base")
    if git(root, "status", "--porcelain", "--untracked-files=no"):
        cli.error("Commit tracked changes before analysing")
    checks = scan(
        root,
        plan,
        args.phase,
        base,
        head,
        (args.tools or state / "static-tools").resolve(),
    )
    if git(root, "rev-parse", "HEAD").strip() != head or git(
        root, "status", "--porcelain", "--untracked-files=no"
    ):
        cli.error("Static analysis changed the inspected tree")
    report = dict(
        version=1,
        project=profile.stem,
        head=head,
        phase=args.phase,
        ticket=args.ticket[:100],
        ended=int(time.time() * 1000),
        checks=checks,
    )
    if args.phase == "baseline":
        print(json.dumps(report, separators=(",", ":")))
    elif any(c["status"] == "unavailable" and c["blocked"] for c in checks):
        print("block Required analysis unavailable. Check the tool installation.")
    if args.out or args.phase != "baseline":
        directory = args.out or state / "static-analysis"
        directory.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=directory, mode="w", delete=False) as file:
            json.dump(report, file)
        Path(file.name).replace(
            directory / f"{report['ended']}-{uuid.uuid4().hex}.json"
        )
    if any(c["blocked"] for c in checks):
        return 1
    if args.phase == "baseline" and any(c["status"] == "unavailable" for c in checks):
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
