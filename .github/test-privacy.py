"""Exercise the real index and pre-push protocol locally without a remote."""
import os
from pathlib import Path
import shutil
import runpy
import stat
import subprocess
import sys
import tempfile


def test(tmp):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_AUTHOR_NAME="Example", GIT_AUTHOR_EMAIL="test@example.org",
               GIT_COMMITTER_NAME="Example", GIT_COMMITTER_EMAIL="test@example.org")
    repo = tmp / "git"
    repo.mkdir()
    shutil.copy(".github/check-privacy.py", tmp)
    shutil.copy("factory-kit/skills/setup-factory/betterleaks.py", tmp)
    patterns = tmp / "patterns"
    patterns.write_text("private-fixture-name\n")

    def git(*args):
        return subprocess.check_output(["git", *args], cwd=repo, env=env).decode().strip()

    def check(reason="", ref="", target="topic"):
        args = [sys.executable, "-I", tmp / "check-privacy.py", "push" if ref else "staged",
                "--patterns", patterns]
        update = f"refs/heads/example {ref} refs/heads/{target} {'0' * 40}\n"
        proc = subprocess.run(args, input=update, cwd=repo, env=env, text=True, capture_output=True)
        if bool(proc.returncode) != bool(reason) or reason not in proc.stderr:
            raise AssertionError("Unexpected scanner result for " + (reason or "clean data") + proc.stderr)

    git("init", "-q")
    note = repo / "example.txt"
    note.write_text("public example")
    git("add", ".")
    check()
    base = git("commit-tree", git("write-tree"), "-m", "example")
    git("update-ref", "refs/remotes/origin/main", base)
    check("pull request", base, "main")
    check("", base)
    check("private reference", base, "private-fixture-name")
    for name in (".env", "lifecycle-walkthrough.html", "cache.sqlite", "kit-local.json"):
        (repo / name).write_text("local")
        git("add", "-f", name)
        check("private file")
        git("update-index", "--force-remove", name)
    for value in ("private-fixture-name", "/" + "Users/example/private", "binary\0data"):
        note.write_text(value)
        git("add", note.name)
        note.write_text("unstaged replacement")
        check("private reference")
    note.write_text("npm_" + "abc7FghA9p8dzyX1WQ2eV9bk82wg7zvaAh04")
    git("add", note.name)
    check("potential credential")
    leaked = git("commit-tree", git("write-tree"), "-p", base, "-m", "example")
    tree = git("rev-parse", base + "^{tree}")
    check("potential credential", git("commit-tree", tree, "-p", leaked, "-m", "removed"))
    check("private reference", git("commit-tree", tree, "-p", base, "-m", "private-fixture-name"))
    print("Local privacy regression checks passed.")


def validation_cli(tmp):
    exe=tmp / "swamp"
    exe.write_text("""#!/bin/sh
test -z "$SWAMP_API_KEY" && test -z "$SWAMP_SIGNIN_TOKEN" && test "$(cat "$SWAMP_API_KEY_FILE")" = example || exit 1
printf "%s" "$SWAMP_API_KEY_FILE"
""")
    exe.chmod(0o700)
    os.environ.update(PATH=str(tmp) + os.pathsep + os.environ["PATH"], SWAMP_API_KEY="example", SWAMP_SIGNIN_TOKEN="example")
    ctx = runpy.run_path(".github/check-extension.py")
    with ctx['validation_cli']():
        p = Path(ctx['run'](tmp,'swamp', 'repo', 'init', capture=True))
        assert stat.S_IMODE(p.stat().st_mode) == 0o600
        subprocess.run(['sh','-c','test -z "$SWAMP_API_KEY$SWAMP_SIGNIN_TOKEN$SWAMP_API_KEY_FILE"'], check=True)
    assert not p.exists() and shutil.which("swamp") == str(exe)
    print("CI credential inheritance and cleanup passed")


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        test(Path(directory))
        validation_cli(Path(directory))
