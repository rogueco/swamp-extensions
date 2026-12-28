"""Read-only analysis inventory. Never load repository plugins or execute build scripts."""

import argparse
import json
import os
from pathlib import Path, PurePosixPath
import re
import runpy

IGNORE = {
    ".git",
    ".swamp",
    ".build",
    "build",
    "dist",
    "vendor",
    "node_modules",
    "DerivedData",
    "Pods",
    ".gradle",
    "coverage",
    ".venv",
    "target",
    ".next",
    ".factory-worktrees",
}
STACKS = {
    "go": (
        "go.mod",
        {
            "gofmt": r"\bgofmt\b",
            "vet": r"\bgo vet\b",
            "golangci": r"golangci-lint|\.golangci",
            "dependency": r"govulncheck",
        },
    ),
    "swift": (
        "Package.swift",
        {
            "swiftlint": r"swiftlint",
            "swift-format": r"swift-format",
            "concurrency": r"SWIFT_STRICT_CONCURRENCY\s*=\s*complete|strict-concurrency=complete",
            "unused": r"periphery",
        },
    ),
    "node": (
        "package.json",
        {
            "eslint": r"eslint",
            "prettier": r"prettier",
            "types": r"\b(?:vue-)?tsc\b",
            "dependency": r"\b(?:npm|pnpm|yarn) audit\b",
        },
    ),
    "python": (
        "pyproject.toml",
        {"ruff": r"\bruff\b", "typing": r"\b(mypy|pyright)\b"},
    ),
    "rust": ("Cargo.toml", {"rustfmt": r"cargo fmt|rustfmt", "clippy": r"clippy"}),
    "gradle": ("build.gradle", {"detekt": r"\bdetekt\b", "ktlint": r"\bktlint\b"}),
    "dotnet": (
        "*.csproj",
        {"format": r"dotnet format", "analyzers": r"EnableNETAnalyzers|AnalysisLevel"},
    ),
}
CONFIG = re.compile(
    r"^(?:\.?(?:eslint|prettier|golangci|swiftlint|swift-format|periphery|ruff|mypy|pyright|clippy|rustfmt|detekt|ktlint|tsconfig)|\.editorconfig|Directory\.Build\.|Makefile|Taskfile|justfile|project\.pbxproj)"
)
ADAPTERS = {
    "go": ["gofmt", "golangci"],
    "swift": ["swiftlint", "swift-format"],
    "vue": ["eslint", "prettier", "indexed-access"],
}


def inventory(root):
    paths = []
    for directory, dirs, files in os.walk(root):
        dirs[:] = sorted(
            d for d in dirs if d not in IGNORE and not d.startswith(".worktree")
        )
        if os.name == "nt":
            # Junctions are not symlinks, and older Pythons walk through them.
            dirs[:] = [d for d in dirs if Path(directory, d).resolve() == Path(directory, d)]
        for name in files:
            path = Path(directory, name)
            if not path.is_symlink():
                # Reports, CI matching and profiles use / on every system.
                paths.append(PurePosixPath(path.relative_to(root).as_posix()))
    return sorted(paths)


def discover(root):
    root = Path(root).resolve(strict=True)
    if not root.is_dir():
        raise ValueError("Select a repository directory")
    files = inventory(root)
    groups, warnings = set(), []

    def read(path):
        try:
            if (root / path).stat().st_size <= 1024 * 1024:
                return (root / path).read_text(errors="replace")
        except OSError:
            pass
        warnings.append(f"Could not inventory {path}")
        return ""

    for path in files:
        for stack, (manifest, _) in STACKS.items():
            if path.match(manifest):
                groups.add((path.parent, stack))
        if path.name == "project.pbxproj" and path.parent.suffix == ".xcodeproj":
            groups.add((path.parent.parent, "swift"))
        if path.name in {"build.gradle.kts", "settings.gradle.kts"}:
            groups.add((path.parent, "gradle"))
        if path.name in {"requirements.txt", "setup.py"}:
            groups.add((path.parent, "python"))

    ci = {
        str(p): read(p)
        for p in files
        if str(p).startswith(".github/workflows/")
        or p.name
        in {
            ".gitlab-ci.yml",
            "azure-pipelines.yml",
            "amplify.yml",
            "Jenkinsfile",
            "bitbucket-pipelines.yml",
        }
    }
    scopes, proposed = [], []
    for directory, stack in sorted(groups):
        manifest, rules = STACKS[stack]
        evidence = {}
        for p in files:
            if p.parent == directory and (
                CONFIG.search(p.name)
                or p.match(manifest)
                or p.name == "build.gradle.kts"
            ):
                evidence[str(p)] = read(p)
            if (
                stack == "swift"
                and p.name == "project.pbxproj"
                and p.parent.parent == directory
            ):
                evidence[str(p)] = read(p)
        kind, scripts, commands = stack, [], {}
        if stack == "node":
            key = str(directory / "package.json")
            try:
                package = json.loads(evidence[key])
                deps = {
                    **package.get("dependencies", {}),
                    **package.get("devDependencies", {}),
                }
                commands = package.get("scripts", {})
                if not isinstance(commands, dict):
                    raise ValueError("Invalid scripts")
                scripts = sorted(
                    k
                    for k in commands
                    if re.match(
                        r"^(?:build|test|lint|typecheck|check|format|verify|audit)(?:$|:|-)",
                        k,
                    )
                )
                if "vue" in deps:
                    kind = "vue"
                    rules = {
                        **rules,
                        "vue-rules": r"eslint-plugin-vue\b|plugin:vue/",
                        "accessibility": r"vuejs-accessibility|vue-a11y",
                        "promise-checks": r"no-floating-promises",
                        "indexed-access": r'"noUncheckedIndexedAccess"\s*:\s*true',
                    }
                elif "react" in deps:
                    kind = "react"
                    rules = {**rules, "accessibility": r"jsx-a11y"}
            except (ValueError, TypeError, AttributeError):
                warnings.append("Invalid " + key)
                continue

        def matches(sources):
            result = {}
            for rule, pattern in rules.items():
                for path, source in sources.items():
                    active = "\n".join(
                        line
                        for line in source.splitlines()
                        if not line.lstrip().startswith(("#", "//"))
                    )
                    if re.search(pattern, active + "\n" + Path(path).name, re.I):
                        result.setdefault(rule, []).append(path)
            return result

        local, pipeline = matches(evidence), matches(ci)
        multiple = sum(lang == stack for _, lang in groups) > 1
        # A workflow referencing a tool does not prove it covers all sibling packages.
        gaps = [
            rule
            for rule in rules
            if rule not in local and (multiple or rule not in pipeline)
        ]
        wired = matches({k: str(v) for k, v in commands.items()})
        verify = [
            k for k in local if k not in wired and (multiple or k not in pipeline)
        ]
        if stack == "node":
            for k in ("test", "verify", "lint", "typecheck"):
                if k in scripts and not any(
                    re.search(r"\b(?:pnpm|npm|yarn) (?:run )?" + k + r"\b", text)
                    for text in ci.values()
                ):
                    verify.append("script:" + k)
        scopes.append(
            dict(
                root=str(directory),
                stack=kind,
                evidence=local,
                ciReferences=pipeline,
                recommend=gaps,
                verifyWiring=verify,
                scripts=scripts,
                manifests=sorted(evidence),
            )
        )
        checks = {rule: "observe" for rule in ADAPTERS.get(kind, []) if rule in gaps}
        if kind == "vue" and any(
            x in gaps for x in ("vue-rules", "accessibility", "promise-checks")
        ):
            checks["eslint"] = "observe"
        if checks:
            scope = dict(root=str(directory), checks=checks)
            if kind == "vue" and (root / directory / "src").is_dir():
                scope["source"] = "src"
            proposed.append(scope)
    if not scopes:
        warnings.append(
            "No supported manifest found. Inspect CI and build entry points manually."
        )
    return dict(
        version=1,
        scopes=scopes,
        warnings=warnings,
        ciFiles=sorted(ci),
        secretScanner=runpy.run_path(str(Path(__file__).resolve().parents[1] /
                                         "setup-factory/betterleaks.py"))["status"](),
        proposal={"version": 1, "scopes": proposed},
    )


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("repo", type=Path)
    cli.add_argument(
        "--proposal",
        action="store_true",
        help="Print an observation-only profile for supported checks",
    )
    args = cli.parse_args()
    report = discover(args.repo)
    print(json.dumps(report["proposal"] if args.proposal else report, indent=2))
