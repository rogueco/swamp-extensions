"""Stage release candidates and test the extracted package before publication."""
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import shlex
from contextlib import contextmanager
import subprocess
import tarfile
import tempfile


@contextmanager
def validation_cli():
    """Keep the CI key out of child environments. Swamp requires login even for local workflows."""
    key = os.environ.pop("SWAMP_API_KEY", "")
    key_file = os.environ.pop("SWAMP_API_KEY_FILE", "")
    os.environ.pop("SWAMP_SIGNIN_TOKEN", None)
    if not key and not key_file:
        yield
        return
    original = os.environ["PATH"]
    binary = shutil.which("swamp")
    if not binary:
        raise RuntimeError("Install Swamp before package validation")
    # Trusted main only. This limits accidental inheritance, not same-user filesystem access.
    with tempfile.TemporaryDirectory(prefix="validate-") as folder:
        if key:
            key_file = str(Path(folder).resolve() / "validation.key")
            with open(os.open(key_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as handle:
                handle.write(key)
        command = Path(folder) / "swamp"
        command.write_text("#!/bin/sh\nexport SWAMP_API_KEY_FILE=" + shlex.quote(str(Path(key_file).resolve())) +
                           "\nexec " + shlex.quote(str(Path(binary).resolve())) + ' "$@"\n')
        command.chmod(0o700)
        os.environ["PATH"] = folder + os.pathsep + original
        try:
            yield
        finally:
            os.environ["PATH"] = original


def run(cwd, *args, capture=False):
    return subprocess.run(args, cwd=cwd, check=True, text=True,
                          stdout=subprocess.PIPE if capture else None).stdout


def controller(folder):
    folder.mkdir()
    run(folder, "swamp", "repo", "init", "--tool", "none", "--no-vault",
        "--no-telemetry", "--json", capture=True)


def check_cli(ext, root):
    """Exercise the extracted launcher with a disposable controller and no credentials."""
    fixture = root / "cli"
    repo = fixture / "controller"
    app = fixture / "app"
    app.mkdir(parents=True)
    (app / "go.mod").write_text("module example.org/demo\n")
    run(app, "git", "init", "-q")
    repo.mkdir()
    (repo / ".swamp.yaml").write_text("tools: []\n")
    shutil.copytree(ext, repo / ".swamp/pulled-extensions/@rogueco/factory-kit")
    shutil.copytree(ext / "skills", repo / ".agents/skills")
    launcher = repo / ".agents/skills/setup-factory/factory.py"
    user = fixture / "user"
    user.mkdir()
    cache = json.loads(run(root, "deno", "info", "--json", capture=True))["denoDir"]
    env = dict({k:os.environ[k] for k in ("PATH","TMPDIR","LANG","DENO_TLS_CA_STORE") if k in os.environ}, HOME=str(user), XDG_CONFIG_HOME=str(user / "config"), DENO_DIR=cache)

    # These CLI checks do not require Swamp at all.
    env["PATH"] = os.pathsep.join(p for p in env["PATH"].split(os.pathsep)
                                  if not Path(p).name.startswith("validate-"))

    def cli(*args, reject=None):
        call = subprocess.run(["python3", "-I", launcher, *args], cwd=repo, env=env,
                              capture_output=True, text=True, timeout=90)
        if reject and call.returncode and reject in call.stderr:
            return
        if reject or call.returncode:
            raise RuntimeError(f"Unexpected CLI result for {args[0]}: {call.stderr[:600]}")
        return call.stdout

    cli("discover", app, reject="factory init")
    (repo / ".agents/skills/factory-improve/improve.py").write_text("raise SystemExit(3)")
    cli("init")
    json.loads(cli("discover", app))
    if (repo / "factory-kit.yaml").exists():
        raise AssertionError("Inspection wrote a profile")
    # Exercise the installed command with its real Deno permissions and a terminal.
    import pty
    run(app,"git","remote","add","origin","https://github.com/example/discovery.git")
    master,slave=pty.openpty()
    try:
        answers=["","go test -json ./...","example","app","backend","main","origin","opus","guided","","","","","yes"]
        import select
        with subprocess.Popen(["python3","-I",launcher,"discover",app,"--guided"],cwd=repo,
                              env={**env,"TERM":"dumb","NO_COLOR":"1"}, stdin=slave,stdout=slave,stderr=slave) as guided:
            output=b""
            try:
                for question,answer in zip(["Stack (","Required suite","Project","Target name","Kind (","Base branch","Git remote","Build driver","Default mode","Required fmt","Required lint","Required typecheck","Required build","Save this profile"],answers):
                    chunk=b""
                    while question.encode() not in chunk:
                        if not select.select([master],[],[],8)[0]:
                            raise AssertionError(f"Missing {question} in {output[-400:]!r}")
                        data=os.read(master,4096)
                        chunk+=data
                        output+=data
                    os.write(master,(answer+"\n").encode())
                guided.wait(timeout=15)
            finally:
                if guided.poll() is None:
                    guided.kill()
        created=repo/"factory-kit.yaml"
        if guided.returncode or not created.exists() or "https://github.com/example/discovery" not in created.read_text():
            raise AssertionError("Guided destination discovery failed")
    finally:
        os.close(master)
        os.close(slave)
    profile = {"schemaVersion": 2, "project": {"name": "example"},
               "delivery": {"defaultLane": "guided"}, "targets": [{
                   "name": "app", "kind": "backend", "repoPath": "../app",
                   "stage5Gates": [{"id": "suite", "kind": "test", "command": "go test -json ./..."}]
               }]}
    config = repo / "factory-kit.yaml"
    config.write_text(json.dumps(profile))
    (repo / "tickets").mkdir()
    for ticket in ("FIRST-HELP", "WRONG"):
        shutil.copyfile(ext / "files/docs/first-ticket.yaml", repo / f"tickets/{ticket}.yaml")
    ticket = repo / "tickets/FIRST-HELP.yaml"
    sample = ticket.read_text()
    ticket.write_text(re.sub(r"(?m)^outOfScope:.*$", "", sample))
    cli("doctor","--local","FIRST-HELP", reject="ticket.out-of-scope.missing")
    cli("plan","FIRST-HELP", reject="ticket.out-of-scope.missing")
    ticket.write_text(sample)
    cli("deliver","FIRST-HELP", reject="--confirm-spend")
    cli("deliver","FIRST-HELP","--confirm-spend", reject="Replace the sample ticket")
    cli("doctor","--local","FIRST-HELP")
    plan = json.loads(cli("plan", "FIRST-HELP"))
    # A partial earlier skill installation must not shadow the enrolled helper.
    shadow = repo / "skills/factory-improve/improve.py"
    shadow.parent.mkdir(parents=True)
    shadow.write_text("raise SystemExit(91)")
    policy = repo / ".swamp/factory-improve/config.json"
    policy.parent.mkdir(mode=0o700)
    policy.write_text('{"provider":"off","projects":[]}')
    cli("improvement", "tick")
    policy.unlink()
    if plan["workItem"] != "first-help" or plan["lane"] != "guided":
        raise AssertionError("Incorrect installed plan")
    cli("plan", "WRONG", reject="Ticket ID does not match")
    profile["targets"].append(dict(profile["targets"][0], name="other"))
    config.write_text(json.dumps(profile))
    cli("plan", "FIRST-HELP", reject="--target")
    cli("plan", "FIRST-HELP", "--target", "app")
    cli("dashboard", "add", "test", reject="swamp extension pull")
    cli("improvement", "enable", reject="Collect telemetry")
    (repo / ".agents/skills/setup-factory/factory.py").write_text("# changed helper")
    # Exercise the original trusted launcher against modified controller code.
    launcher = ext / "skills/setup-factory/factory.py"
    cli("plan", "FIRST-HELP", "--target", "app", reject="Installation changed")


def verify_kit(ext, scratch):
    files = ext / "files"
    for doc in [files / "README.md", *(files / "docs").glob("*.md")]:
        for link in re.findall(r"\]\(([^ )]+)", doc.read_text()):
            if not link.startswith(("https://", "#")) and not (doc.parent / link.split("#")[0]).exists():
                raise ValueError(f"Broken installed link in {doc.name}: {link}")
    check_cli(ext, scratch)
    scripts = files / "scripts"
    run(scratch, "deno", "check", "--no-lock", *sorted(scripts.glob("*.ts")))
    run(scratch, "deno", "run", "--allow-read", scripts / "factory.ts", "schema", capture=True)


def verify_collector(ext, scratch):
    repo = scratch / "probe"
    controller(repo)
    shutil.copytree(ext / "models", repo / "extensions/behaviors", dirs_exist_ok=True)
    run(repo, "swamp", "behavior", "create", "@rogueco/sdlc-telemetry/collector",
        "metrics", "--json", "--no-telemetry", capture=True)
    run(scratch, "deno", "check", "--no-config", "--no-lock", ext / "files/dashboard/server.ts")
    readme = (ext / "files/README.md").read_text()
    sample = re.search(r"sample='([^']+)'", readme)
    if not sample:
        raise ValueError("Missing collector example")
    from datetime import datetime, timezone
    data = json.loads(sample[1].replace("@NOW@", datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")))
    outside = scratch / "unrelated"
    (outside / ".swamp").mkdir(parents=True)
    for method, args in [("finalize_run", ["--input", json.dumps(data)]),
                         ("query_summary", []), ("get_replay", ["--input", "runId=" + data["runId"]])]:
        result = json.loads(run(outside, "swamp", "behavior", "run", "metrics", method,"--repo-dir",repo,
                                *args, "--json", "--no-telemetry", capture=True))
        if result["status"] != "succeeded":
            raise RuntimeError(method + " failed")
    if not (repo / ".swamp/sdlc-telemetry.sqlite").is_file() or (outside / ".swamp/sdlc-telemetry.sqlite").exists():
        raise RuntimeError("Collector used the wrong controller")


def verify_pricing(ext, scratch):
    repo = scratch / "pricing"
    controller(repo)
    shutil.copytree(ext / "models", repo / "extensions/behaviors", dirs_exist_ok=True)
    run(repo, "swamp", "behavior", "create", "@rogueco/llm-pricing", "prices",
        "--json", "--no-telemetry", capture=True)
    result = json.loads(run(repo, "swamp", "behavior", "run", "prices", "status",
                            "--json", "--no-telemetry", capture=True))
    if result["status"] != "succeeded":
        raise RuntimeError("Pricing status failed")


def check(source, root):
    guard = Path(__file__).resolve().parent
    stage = root / "stage"
    if source.name == "factory-kit":
        run(source, "deno", "task", "stage", stage)
    elif source.name in {"sdlc-telemetry", "llm-pricing"}:
        controller(stage)
        for name in ["manifest.yaml", "deno.json", "deno.lock", "README.md", "LICENSE"]:
            shutil.copyfile(source / name, stage / name)
        shutil.copyfile(source / "RELEASE_NOTES.md", stage / "RELEASE_NOTES.md")
        if source.name == "sdlc-telemetry":
            shutil.copyfile(source / "DASHBOARD.md", stage / "DASHBOARD.md")
            shutil.copytree(source / "dashboard", stage / "dashboard", dirs_exist_ok=True)
        shutil.copytree(source / "extensions/behaviors", stage / "extensions/behaviors", dirs_exist_ok=True)
    else:
        # Other extensions are Swamp repositories already. Package tracked files only.
        for name in run(source, "git", "ls-files", "-z", capture=True).split("\0"):
            if name:
                (stage / name).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source / name, stage / name, follow_symlinks=False)
    run(root, "python3", "-I", guard / "check-files.py", "stage", source.name, stage)
    run(stage, "swamp", "extension", "fmt", "manifest.yaml", "--check", "--no-telemetry")
    result = json.loads(run(stage, "swamp", "extension", "quality", "manifest.yaml",
                            "--json", "--no-telemetry", capture=True))
    if result["status"] != "passed" or result["gateFailures"] or result["earnedPoints"] < 14:
        raise RuntimeError("Check local quality gates and dependency trust before release")
    archive = stage / ".swamp/cache/packages" / result["cacheHash"] / "extension.tar.gz"
    if list(archive.parents[1].glob("*/extension.tar.gz")) != [archive]:
        raise RuntimeError("Expected exactly one built package")
    before = hashlib.sha256(archive.read_bytes()).hexdigest()
    # The list check also refuses links, repeated paths and data outside the entries, so what is
    # unpacked below is everything the package holds.
    run(root, "python3", "-I", guard / "check-files.py", "archive", source.name, archive)
    with tarfile.open(archive) as package:
        package.extractall(root / "unpacked", filter="data")
    ext = root / "unpacked/extension"
    run(ext, "python3", "-I", guard / "check-privacy.py", "archive")
    if source.name == "factory-kit":
        verify_kit(ext, root)
    elif source.name == "sdlc-telemetry":
        verify_collector(ext, root)
    elif source.name == "llm-pricing":
        verify_pricing(ext, root)
    if source.name == "factory-kit" and os.environ.get("CHECK_PACKAGED_WORKFLOW") == "1":
        deps = root / "dependencies"
        controller(deps)
        for name in ("@swamp/git", "@swamp/agent-runner"):
            run(deps, "swamp", "extension", "pull", name, "--no-telemetry")
        run(source, "python3", "-B", "scripts/test_workflow.py", deps, archive,
            "--case", "full", "--case", "repair", "--case", "revision", "--case", "design-only")
    if hashlib.sha256(archive.read_bytes()).hexdigest() != before:
        raise RuntimeError("Archive changed during validation")
    print("Checked archive", before)
    return stage, before


if __name__ == "__main__":
    source = Path.cwd().resolve()
    if not (source / "manifest.yaml").is_file():
        raise SystemExit("Run from the extension folder")
    for key in ["SWAMP_SERVER_URL", "SWAMP_SERVE_URL"]:
        os.environ.pop(key, None)
    temp = Path(tempfile.mkdtemp(prefix="package-", dir=os.environ.get("RUNNER_TEMP"))).resolve()
    with validation_cli():
        stage, digest = check(source, temp)
    if os.environ.get("GITHUB_OUTPUT"):
        with open(os.environ["GITHUB_OUTPUT"], "a") as output:
            print(f"directory={stage}\nsha256={digest}", file=output)
