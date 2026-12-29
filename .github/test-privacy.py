"""Try every kind of leak against the real index, commits and push protocol, without a remote.

All names here are synthetic. Values that would trip the checker are joined at run time.
"""
import os
from pathlib import Path
import runpy
import shutil
import stat
import subprocess
import sys
import tempfile

NAME = "example-" + "product"
CANARY = "privacy-canary-[0-9]{8}"
HOME_PATH = "/" + "Users/example/private"
TOKEN = "npm_" + "abc7FghA9p8dzyX1WQ2eV9bk82wg7zvaAh04"
ZERO = "0" * 40


class Repo:
    def __init__(self, tmp):
        self.root = tmp / "git"
        self.root.mkdir()
        self.checker = tmp / "check-privacy.py"
        shutil.copy(".github/check-privacy.py", tmp)
        shutil.copy("factory-kit/skills/setup-factory/betterleaks.py", tmp)
        self.patterns = tmp / "patterns"
        self.patterns.write_text(f"# names\n{CANARY}\n{NAME}\nidentity Example <test@example.org>\n")
        self.env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_") and k != "PRIVACY_PATTERNS"}
        self.env.update(GIT_AUTHOR_NAME="Example", GIT_AUTHOR_EMAIL="test@example.org",
                        GIT_COMMITTER_NAME="Example", GIT_COMMITTER_EMAIL="test@example.org")
        self.git("init", "-q", "-b", "topic")
        self.write("example.txt", "public example\n")
        self.base = self.commit("example")
        self.git("update-ref", "refs/heads/topic", self.base)
        self.git("update-ref", "refs/remotes/origin/main", self.base)

    def git(self, *args, **env):
        return subprocess.check_output(["git", *args], cwd=self.root, env={**self.env, **env}).decode().strip()

    def write(self, name, content):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content if isinstance(content, bytes) else content.encode())
        self.git("add", "-f", name)

    def drop(self, name):
        self.git("rm", "-qf", "--cached", name)
        (self.root / name).unlink()

    def commit(self, message, *parents, **env):
        parents = [x for parent in parents for x in ("-p", parent)]
        return self.git("commit-tree", self.git("write-tree"), *parents, "-m", message, **env)

    def run(self, mode, *args, data="", patterns=True, cwd=None, **env):
        extra = ["--patterns", self.patterns] if patterns else []
        return subprocess.run([sys.executable, "-I", self.checker, mode, *args, *extra], input=data,
                              cwd=cwd or self.root, env={**self.env, **env}, text=True, capture_output=True)

    def expect(self, reason, mode, *args, **options):
        call = self.run(mode, *args, **options)
        output = call.stdout + call.stderr
        if bool(call.returncode) != bool(reason) or (reason or "") not in output:
            raise AssertionError(f"{mode} {args}: expected {reason or 'a pass'}, got\n{output}")
        for secret in (NAME, CANARY, TOKEN, HOME_PATH):
            # A blocked file name is the one thing a local run may repeat.
            if secret in output.replace(f"{NAME}.txt", ""):
                raise AssertionError(f"{mode} printed the text it matched")
        return output

    def push(self, reason, commit, branch="topic"):
        return self.expect(reason, "push", data=f"refs/heads/topic {commit} refs/heads/{branch} {ZERO}\n")

    def staged(self, reason, name, content):
        self.write(name, content)
        self.expect(reason, "staged")
        self.drop(name)

    def leaked(self, reason, name, content):
        """A leak in the index, in a new commit, and in a commit that a later one cleans up."""
        self.write(name, content)
        self.expect(reason, "staged")
        bad = self.commit("example", self.base)
        self.drop(name)
        clean = self.commit("example", bad)
        for commit in (bad, clean):
            self.push(reason, commit)
            self.git("update-ref", "refs/heads/topic", commit)
            self.expect(reason, "range", self.base)
        # HEAD alone looks clean, which is why ranges are checked too.
        self.expect("", "head")
        self.git("update-ref", "refs/heads/topic", self.base)


def leaks(repo):
    repo.expect("", "staged")
    repo.push("", repo.base)
    repo.push("pull request", repo.base, "main")

    repo.leaked("private reference", "docs/notes.md", f"Works with {NAME.upper()} today\n")
    repo.leaked("private reference", NAME + ".txt", "nothing here\n")
    repo.leaked("home or volume path", "docs/notes.md", f"See {HOME_PATH}\n")
    repo.leaked("private file", "integrations/example/source.sh", "echo example\n")
    repo.leaked("private file", "factory-kit.yaml", "local\n")
    repo.leaked("potential credential", "docs/notes.md", TOKEN + "\n")

    for reason, text in (("home or volume path", "~/" + "Projects/example"),
                         ("private network address", "host: 192.168." + "20.7"),
                         ("internal host name", "https://build.example." + "internal/x"),
                         ("internal host name", "Example-MacBook." + "local"),
                         ("email address", "someone@" + "company.com"),
                         ("binary data", "binary\0data")):
        repo.staged(reason, "docs/notes.md", text + "\n")
    repo.staged("binary data", "docs/notes.md", b"\xff\xfe\x00")
    for name in (".env.local", "kit-local.json", "cache.sqlite", "work.ovpn", ".swamp/state.json",
                 "lifecycle-walkthrough.html", ".claude/settings.local.json", "a/integrations/b/report.sh"):
        repo.staged("private file", name, "local\n")

    # The checker must pass its own rules. It has no exemption.
    repo.staged("", ".github/check-privacy.py", repo.checker.read_text())

    # The staged content counts, not the file on disk.
    repo.write("example.txt", NAME)
    (repo.root / "example.txt").write_text("unstaged replacement")
    repo.expect("private reference", "staged")
    repo.write("example.txt", "public example\n")

    link = repo.git("hash-object", "-w", "example.txt")
    repo.git("update-index", "--add", "--cacheinfo", f"120000,{link},link")
    repo.expect("symlink", "staged")
    repo.git("update-index", "--force-remove", "link")
    repo.git("update-index", "--add", "--cacheinfo", f"160000,{repo.base},nested")
    repo.expect("nested repository", "staged")
    repo.git("update-index", "--force-remove", "nested")


def words_around_the_code(repo, tmp):
    """Commit messages, branch names, identities and pull request text."""
    message = tmp / "message"
    for text, reason in (("Add an example", ""), (f"Support {NAME}", "private reference"),
                         (f"Tested in {HOME_PATH}", "home or volume path"), (TOKEN, "potential credential")):
        message.write_text(text)
        repo.expect(reason, "message", message)
        repo.expect(reason, "text", data=text)
        commit = repo.commit(text, repo.base)
        repo.push(reason, commit)
        repo.push(reason, repo.commit("example", commit))

    repo.push("private reference", repo.base, f"fix/{NAME}")
    repo.git("branch", "-q", f"fix/{NAME}")
    repo.git("symbolic-ref", "HEAD", f"refs/heads/fix/{NAME}")
    repo.expect("branch name", "staged")
    repo.git("symbolic-ref", "HEAD", "refs/heads/topic")

    machine = {"GIT_COMMITTER_EMAIL": "example@laptop." + "local"}
    other = {"GIT_AUTHOR_EMAIL": "other@example.org"}
    message.write_text("Add an example")
    for who, reason in ((machine, "computer name"), (other, "unapproved author")):
        repo.expect(reason, "staged", **who)
        repo.expect(reason, "message", message, **who)
        repo.push(reason, repo.commit("example", repo.base, **who))
    # Contributors are not on the private list, but still see their computer name flagged.
    for who, reason in ((machine, "computer name"), (other, "")):
        repo.git("update-ref", "refs/heads/topic", repo.commit("example", repo.base, **who))
        repo.expect(reason, "range", repo.base, patterns=False)
    repo.git("update-ref", "refs/heads/topic", repo.base)


def packages(repo, tmp):
    """A leak that is only in the package, which the commit checks cannot see."""
    folder = tmp / "extension"
    (folder / "bundles").mkdir(parents=True)
    bundle = folder / "bundles/example.js"
    for text, reason in (("export {};\n", ""), (f"// {NAME}\n", "private reference"),
                         ("// /private/" + "tmp/build-1/example.ts\n", "home or volume path"),
                         (f"const t = '{TOKEN}';\n", "potential credential")):
        bundle.write_text(text)
        repo.expect(reason, "archive", cwd=folder)
    bundle.write_text("export {};\n")
    (folder / "link").symlink_to("bundles")
    repo.expect("symlink", "archive", cwd=folder)
    (folder / "link").unlink()
    (folder / "integrations/example").mkdir(parents=True)
    repo.expect("private file", "archive", cwd=folder)
    shutil.rmtree(folder)
    folder.mkdir()
    repo.expect("empty archive", "archive", cwd=folder)


def patterns_in_ci(repo, tmp):
    """CI reads patterns from the environment. Its logs are public, so they must not say what matched."""
    commit = repo.git("commit-tree", repo.base + "^{tree}", "-p", repo.base, "-m", "example")
    repo.git("update-ref", "refs/heads/topic", commit)
    good = f"{CANARY}\r\n{NAME}\r\n"
    options = dict(patterns=False)
    assert "Private names were NOT checked" in repo.expect("", "head", **options)
    # The result is the same however long the list is. Only a local run gives the number.
    results = {repo.expect("", "head", "--require-patterns", PRIVACY_PATTERNS=good + "other\n" * more, **options)
               for more in (0, 1, 9)}
    assert len(results) == 1 and "Private names were checked." in results.pop()
    assert "2 private patterns applied" in repo.expect("", "head")
    repo.expect("required here", "head", "--require-patterns", PRIVACY_PATTERNS="", **options)
    repo.expect("patterns missing", "head", "--require-patterns", PRIVACY_PATTERNS=" \n", **options)
    repo.expect("incomplete", "head", PRIVACY_PATTERNS=NAME, **options)
    broken = repo.expect("a private pattern is not valid", "head", PRIVACY_PATTERNS=f"{CANARY}\n{NAME}(", **options)
    assert "(" not in broken and "line" not in broken
    local = tmp / "broken-patterns"
    local.write_text(f"{CANARY}\n{NAME}(\n")
    repo.expect("a private pattern on line 2 is not valid", "head", "--patterns", local, **options)

    repo.write(f"docs/{NAME}.txt", NAME)
    repo.git("update-ref", "refs/heads/topic", repo.commit(f"About {NAME}", repo.base))
    output = repo.expect("a private reference", "head", "--require-patterns", PRIVACY_PATTERNS=good, **options)
    if NAME in output or "docs/" in output or "line" in output:
        raise AssertionError("CI output says where or what a private name is")
    repo.expect("", "head", **options)

    repo.drop(f"docs/{NAME}.txt")

    # A merged contribution has an author who is not on the list. Private details still count.
    listed = good + "identity Example <test@example.org>\n"
    for author, reason in (("contributor@example.com", ""), (f"{NAME}@example.com", "a private reference")):
        repo.git("update-ref", "refs/heads/topic", repo.commit("example", repo.base, GIT_AUTHOR_EMAIL=author))
        repo.expect(reason, "head", PRIVACY_PATTERNS=listed, **options)

    # Another rule may fire on a file whose name is private. No form of that name may be printed.
    link = repo.git("hash-object", "-w", "example.txt")
    for number, (pattern, name) in enumerate(((NAME, f"docs/{NAME}"), ("^zorkmid", "zorkmid"),
                                              ("z\u00f6rkmid", "docs/z\u00f6rkmid"), ("^z\u00f6rkmid/", "z\u00f6rkmid"),
                                              ("z\u00f6rkmid", "docs/zo\u0308rkmid"))):
        env = dict(PRIVACY_PATTERNS=f"{CANARY}\n{pattern}\n")
        folder = tmp / f"named-{number}"
        for path, content in ((".env.local", "local\n"), ("notes.md", HOME_PATH + "\n"), ("data.txt", "a\0b"),
                              ("192.168." + "20.7.txt", "example\n")):
            repo.write(f"{name}/{path}", content)
            (folder / name).mkdir(parents=True, exist_ok=True)
            (folder / name / path).write_text(content)
        (folder / name / "link").symlink_to("notes.md")
        repo.git("update-index", "--add", "--cacheinfo", f"120000,{link},{name}/link")
        repo.git("update-ref", "refs/heads/topic", repo.commit("example", repo.base))
        for mode, where in (("head", repo.root), ("archive", folder)):
            output = repo.expect("private file or unusual name in a file", mode, cwd=where, **env, **options)
            for reason in ("home or volume path in a file", "binary data in a file", "symlink",
                           "private network address in a file"):
                assert reason in output, output
            if any(part in output for part in ("rkmid", NAME, ".env", "notes.md", "data.txt", "link in '")):
                raise AssertionError("CI output names a file while private patterns are loaded")
        repo.git("rm", "-rqf", "--cached", name)
        shutil.rmtree(repo.root / name)
    repo.git("update-ref", "refs/heads/topic", repo.base)

    # A base that does not exist must stop the check, not shrink it.
    if not repo.run("range", ZERO, patterns=False).returncode:
        raise AssertionError("An unknown base was accepted")


def validation_cli(tmp):
    exe = tmp / "swamp"
    exe.write_text("""#!/bin/sh
test -z "$SWAMP_API_KEY" && test -z "$SWAMP_SIGNIN_TOKEN" && test "$(cat "$SWAMP_API_KEY_FILE")" = example || exit 1
printf "%s" "$SWAMP_API_KEY_FILE"
""")
    exe.chmod(0o700)
    os.environ.update(PATH=str(tmp) + os.pathsep + os.environ["PATH"], SWAMP_API_KEY="example", SWAMP_SIGNIN_TOKEN="example")
    ctx = runpy.run_path(".github/check-extension.py")
    with ctx['validation_cli']():
        p = Path(ctx['run'](tmp, 'swamp', 'repo', 'init', capture=True))
        assert stat.S_IMODE(p.stat().st_mode) == 0o600
        subprocess.run(['sh', '-c', 'test -z "$SWAMP_API_KEY$SWAMP_SIGNIN_TOKEN$SWAMP_API_KEY_FILE"'], check=True)
    assert not p.exists() and shutil.which("swamp") == str(exe)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        tmp = Path(directory).resolve()
        repo = Repo(tmp)
        leaks(repo)
        words_around_the_code(repo, tmp)
        packages(repo, tmp)
        patterns_in_ci(repo, tmp)
        print("Privacy regression tests passed")
        validation_cli(tmp)
        print("CI credential inheritance and cleanup passed")
