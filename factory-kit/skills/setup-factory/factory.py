#!/usr/bin/env python3
"""Private, per-user launcher for trusted Factory Kit controllers (Python 3.10+)."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import uuid

VERSION = "2026.12.31.2"
PULL = "swamp extension pull @rogueco/"


def private_dir(path):
    if not path.is_absolute():
        raise ValueError("Use an absolute configuration directory")
    path.mkdir(exist_ok=True, parents=True, mode=0o700)
    stat = path.stat()
    if path.is_symlink() or stat.st_uid != os.getuid() or stat.st_mode & 0o077:
        raise ValueError("Configuration must be private to the current user")
    return path.resolve()


def home():
    if sys.platform == "darwin":
        base = Path.home() / "Library/Application Support/FactoryKit"
    else:
        base = Path(os.getenv("XDG_CONFIG_HOME") or Path.home() / ".config") / "factory-kit"
    return private_dir(base / "cli")


def write(path, value, *, replace=False):
    data = json.dumps(value, indent=2) + "\n"
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as f:
        tmp = Path(f.name)
        f.write(data)
    try:
        if replace:
            tmp.replace(path)
        else:
            os.link(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def regular(path):
    if not path.is_file() or path.resolve() != path:
        raise ValueError(f"Missing or redirected file: {path.name}")
    return path


def controller(path):
    root = path.resolve(strict=True)
    regular(root / ".swamp.yaml")
    state = root / ".swamp"
    if state.resolve() != state or not state.is_dir():
        raise ValueError("Expected a controller with a local .swamp directory")
    return root


def digest(data):
    return hashlib.sha256(data).hexdigest()


def registration(root):
    return home() / (digest(os.fsencode(root)) + ".json")


def kit(root):
    pulled = root / ".swamp/pulled-extensions/@rogueco/factory-kit/files"
    base = pulled if pulled.exists() else root
    if not (base / "scripts/factory.ts").is_file():
        raise ValueError("Install the kit with " + PULL + "factory-kit, review it, then run factory init")
    for script in ["setup.ts", "factory.ts"]:
        regular(base / "scripts" / script)
    return base


def enrolled(root):
    for folder in ("skills", ".claude/skills", ".agents/skills", ".kiro/skills", ".cursor/skills"):
        path = root / folder
        runner = path / "formal-model/budget.py"
        if runner.exists() or runner.is_symlink():
            regular(runner)
            return path
    raise ValueError("Missing enrolled skills. Check the Swamp tool and pull Factory Kit again.")


def identity(root, base):
    # Hash installed code only. The controller profile and tickets change independently.
    package = base.parent if base != root else root
    paths = ([package] if package != root else
             [root / rel for rel in ("manifest.yaml", "scripts", "extensions", "workflows")])
    paths.append(enrolled(root))
    hashes = {}
    for folder in paths:
        if folder.is_symlink():
            raise ValueError("Redirected installation")
        items = folder.rglob("*") if folder.is_dir() else [folder]
        for item in items:
            if item.is_symlink():
                raise ValueError("Redirected installation")
            if item.is_dir() or "__pycache__" in item.parts:
                continue
            hashes[str(item.relative_to(root))] = digest(regular(item).read_bytes())
    return {"controller": str(root), "kit": str(base), "digest": digest(
        json.dumps(hashes, sort_keys=True).encode())}


def initialize(tool):
    root = Path.cwd()
    if tool:
        if any(root.iterdir()):
            raise ValueError("Use --tool only in an empty directory")
        subprocess.run(["swamp", "repo", "init", "--tool", tool, "--no-telemetry"], check=True)
        try:
            subprocess.run(["swamp", "extension", "pull", "@rogueco/factory-kit", "--no-telemetry"], check=True)
        except subprocess.CalledProcessError:
            raise ValueError("Retry " + PULL + "factory-kit, then review and run factory init") from None
        print("Installed. Review the controller and run factory init to trust its contents.")
        return
    root = controller(root)
    base = kit(root)
    if home().is_relative_to(root):
        raise ValueError("Keep private configuration outside the controller")
    state = identity(root, base)
    print("Controller code SHA-256:", state["digest"])
    write(registration(root), state, replace=True)
    print("Registered this trusted controller. Next: factory discover ../my-app --guided")


def installed(root):
    path = registration(root)
    if not path.exists():
        raise ValueError("Run factory init in this controller after reviewing its code")
    base = kit(root)
    if json.loads(regular(path).read_text()) != identity(root, base):
        raise ValueError("Installation changed. Review it and run factory init again")
    manifest = (base if root == base else base.parent) / "manifest.yaml"
    if manifest.exists() and VERSION not in regular(manifest).read_text().split("description:", 1)[0]:
        print("Factory CLI and installed kit versions differ. Review the launcher before use.", file=sys.stderr)
    return base


def deno(base, script, permissions, *params, capture=False):
    cmd = ["deno", "run", "--no-config", "--no-lock", "--no-prompt", "--allow-read",
           *permissions, regular(base / "scripts" / script), *params]
    if capture:
        return subprocess.check_output(cmd, text=True)
    os.execvp("deno", [str(s) for s in cmd])


def targets(base):
    regular(Path.cwd() / "factory-kit.yaml")
    return json.loads(deno(base, "factory.ts", [], "targets", capture=True))


def delivery(args, base):
    choices = targets(base)
    target = args.target or (choices[0]["name"] if len(choices) == 1 else None)
    if not target or sum(row["name"] == target for row in choices) != 1:
        raise ValueError("Select one configured target with --target NAME")
    expected = []
    if args.ticket is None:
        if Path("ticket.yaml").is_file():
            path = Path("ticket.yaml")
        else:
            print("Checking setup with the example ticket. Check your actual ticket before delivery.",
                  file=sys.stderr)
            path = base / "docs/first-ticket.yaml"
    elif re.fullmatch("[A-Za-z][A-Za-z0-9-]{0,62}", args.ticket):
        path = Path("tickets", args.ticket + ".yaml")
        expected = [args.ticket.lower()]
    else:
        path = Path(args.ticket)
    if not expected:
        path = path.resolve(strict=True)
    path = regular(Path.cwd() / path)
    if args.command == "doctor" and args.local:
        plan = json.loads(deno(base, "factory.ts", [], "plan", target, path, *expected, capture=True))
        if not Path(plan["sourcePath"]).is_dir():
            raise ValueError("Missing application repository. Check repoPath in factory-kit.yaml")
        print("Local plan ready. No delivery tools, credentials or test commands were checked.")
        return
    if args.command == "doctor":
        deno(base, "setup.ts", ["--allow-run=git,python3,swamp",
             "--allow-env=PATH,SWAMP_SERVE_URL,SWAMP_SERVER_URL"], "doctor", target, path, *expected)
    permissions = ["--allow-write", "--allow-run=swamp,git"] if args.command == "deliver" else []
    deno(base, "factory.ts", permissions, args.command, target, path, *expected,
         *(["--confirm-spend"] if args.command == "deliver" and args.confirm_spend else []))


def improvement(args, root, base):
    folder = private_dir(root / ".swamp/factory-improve")
    config = folder / "config.json"
    if (root / "factory-improve.json").exists():
        raise ValueError("Existing improvement policy found. Use its configured workflow directly.")
    if args.action == "enable":
        name = args.name or root.name
        if not re.fullmatch("[a-z0-9-]{1,48}", name):
            raise ValueError("Choose a lowercase project ID with --name")
        db = root / ".swamp/sdlc-telemetry.sqlite"
        if not db.exists():
            raise ValueError("Collect telemetry first. Run " + PULL + "sdlc-telemetry, then "
                             "swamp behavior create @rogueco/sdlc-telemetry/collector metrics "
                             "and record a run, or use dashboard Sync.")
        regular(db)
        repos = sorted({str((root / row["repoPath"]).resolve(strict=True)) for row in targets(base)
                        if row.get("repoPath")})
        subprocess.run(["swamp", "workflow", "validate", "@rogueco/factory-improve",
                        "--no-telemetry"], check=True)
        write(config, {"provider": "off", "projects": [{"name": name, "root": ".", "repos": repos}]})
        print("Offline advice enabled. Use factory improvement run or schedule factory improvement tick.")
    elif args.action == "disable":
        regular(config).unlink()
        print("Disabled. Existing evidence is retained.")
    else:
        if args.action == "tick" and not config.exists():
            return
        if json.loads(regular(config).read_text()).get("provider") != "off":
            raise ValueError("Only offline improvement is supported by this command")
        if args.action == "tick":
            helper = regular(enrolled(root) / "factory-improve/improve.py")
            code = subprocess.run([sys.executable, "-B", "-E", "-s", helper, "due"]).returncode
            if code == 3:
                return
            if code:
                raise SystemExit(code)
        mode = "scheduled" if args.action == "tick" else "manual"
        subprocess.run(["swamp", "workflow", "run", "@rogueco/factory-improve",
                        "--input", "mode=" + mode, "--no-telemetry"], check=True)


def runtime(folder, source=None):
    # Copy a reviewed module graph once. Additional controllers supply data only.
    files = ["dashboard/" + name + ".ts" for name in
             "accounting cache factories kit_status privacy resources server".split()]
    files += ["extensions/behaviors/_lib/" + name + ".ts" for name in
              ("accounting efficiency formal ios_timings modes operations price_reader reconcile "
               "schema sqlite_store static_analysis verification_cost").split()]
    data = {rel: regular((source or folder) / rel).read_bytes() for rel in files}
    fingerprint = digest(json.dumps({k: digest(v) for k, v in data.items()}, sort_keys=True).encode())
    if source:
        dest = folder / fingerprint
        if dest.exists() or dest.is_symlink():
            try:
                if not dest.is_symlink() and runtime(dest) == fingerprint:
                    return fingerprint
            except (ValueError, OSError):
                pass
            dest.rename(folder / ("quarantine-" + uuid.uuid4().hex))
        if not dest.exists():
            with tempfile.TemporaryDirectory(dir=folder) as tmp:
                stage = Path(tmp) / "files"
                for rel, content in data.items():
                    file = stage / rel
                    file.parent.mkdir(parents=True, exist_ok=True)
                    file.write_bytes(content)
                subprocess.run(["deno", "check", "--no-config", "--no-lock",
                                stage / "dashboard/server.ts"], cwd=stage, check=True)
                stage.rename(dest)
    return fingerprint


def dashboard(args):
    folder = home()
    file = folder / "portfolio.json"
    with (folder / "portfolio.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        config = json.loads(regular(file).read_text()) if file.exists() else {"controllers": {}}
        members = config["controllers"]
        if args.action in ("add", "update"):
            root = controller(args.controller)
            installed(root)
            if args.action == "add":
                if not re.fullmatch("[a-z0-9][a-z0-9_-]{0,62}", args.name):
                    raise ValueError("Choose a lowercase dashboard ID")
                if args.name in members or str(root) in members.values():
                    raise ValueError("Duplicate ID or controller. Remove the existing entry first.")
                members[args.name] = str(root)
            if args.action == "update" or "release" not in config:
                source = root / ".swamp/pulled-extensions/@rogueco/sdlc-telemetry/files"
                if not (source / "dashboard/server.ts").is_file():
                    raise ValueError("Install a dashboard release with " + PULL +
                                     "sdlc-telemetry and retry. For direct collection use "
                                     "swamp behavior create @rogueco/sdlc-telemetry/collector metrics")
                config["release"] = runtime(folder, source)
            write(file, config, replace=True)
        elif args.action == "remove":
            if args.name not in members:
                raise ValueError("Unknown controller")
            del members[args.name]
            write(file, config, replace=True)
        if args.action != "start":
            print(json.dumps(config, indent=2))
            return
    if not members or not 1 <= args.port <= 65535:
        raise ValueError("Add a controller and choose a valid port")
    rev = config["release"]
    if not re.fullmatch("[0-9a-f]{64}", rev) or runtime(folder / rev) != rev:
        raise ValueError("Dashboard changed. Review the installation before updating.")
    options = ["--port", str(args.port)]
    if args.auto_sync:
        options.append("--auto-sync")
    readable = [folder / rev]
    writable = []
    for flag, path in (("--pricing-catalogue", args.pricing_catalogue),
                       ("--improvement-report", args.improvement_report)):
        if path:
            file = regular(path.resolve(strict=True))
            readable.append(file)
            options.extend([flag, file])
    for name, path in members.items():
        if not Path(path).exists() and not Path(path).is_symlink():
            print(f"Skipping unavailable controller: {name}", file=sys.stderr)
            continue
        try:
            root = controller(Path(path))
            if str(root) != path:
                raise ValueError("Registered controller was redirected")
            installed(root)
            db = root / ".swamp/sdlc-telemetry.sqlite"
            if db.is_symlink() or (db.exists() and not db.is_file()):
                raise ValueError("Invalid telemetry database")
        except (ValueError, OSError) as error:
            print(f"Skipping controller {name}: {error}", file=sys.stderr)
            continue
        readable.append(root)
        writable.append(root / ".swamp")
        options.extend(["--factory", name, "--repo-dir", root])
    if not writable:
        raise ValueError("No dashboard controllers available")
    if any("," in str(path) for path in readable):
        raise ValueError("Dashboard permission paths cannot contain commas")
    # Pass a private file path, never the password in argv, logs or child environments.
    session = folder / ("session-" + str(args.port) + "-" + uuid.uuid4().hex)
    with open(session, "xb", opener=lambda name, flags: os.open(name, flags, 0o600)) as f:
        f.write(secrets.token_hex(24).encode())
    print("Dashboard user: factory. Read the temporary password in", session, flush=True)
    print("In a second terminal run", shlex.join(["cat", str(session)]), flush=True)
    options.extend(["--session-file", session])
    readable.append(session)
    cmd = ["deno", "run", "--no-config", "--no-lock", "--no-prompt",
           "--allow-read=" + ",".join(map(str, readable)),
           "--allow-write=" + ",".join(map(str, writable)), "--allow-net=127.0.0.1", "--allow-sys=statfs",
           "--allow-env=TMPDIR,TEMP,TMP", "--allow-run=swamp,git,/usr/bin/xcrun",
           "dashboard/server.ts", *options]
    os.chdir(folder / rev)
    try:
        process = subprocess.Popen(cmd, stdin=subprocess.DEVNULL)
        signal.signal(signal.SIGTERM, lambda *_: process.terminate())
        try:
            raise SystemExit(process.wait())
        except KeyboardInterrupt:
            process.terminate()
            process.wait()
    finally:
        session.unlink(missing_ok=True)


def demonstration(args, root, base):
    files = root / ".swamp/pulled-extensions/@rogueco/sdlc-telemetry/files"
    if not (files / "dashboard/demo.ts").is_file():
        raise ValueError("Review and install the matching dashboard with " + PULL + "sdlc-telemetry")
    if not 1 <= args.port <= 65535:
        raise ValueError("Invalid port")
    with tempfile.TemporaryDirectory(prefix="factory-demo-") as tmp:
        scratch = Path(tmp).resolve()
        if any("," in str(p) for p in [files, scratch]):
            raise ValueError("Use paths without commas")
        (scratch / ".swamp").mkdir()
        write(scratch / "factory-kit.yaml", {"schemaVersion": 2, "project": {"name": "synthetic"},
              "delivery": {"defaultLane": "guided"}, "targets": [{"name": "app", "kind": "backend",
              "repoPath": ".", "stage5Gates": [{"id": "suite", "kind": "test", "command": "go test ./..."}]}]})
        cmd = ["deno", "run", "--no-config", "--no-lock", "--no-prompt"]
        plan = json.loads(subprocess.check_output([*cmd, "--allow-read=" + str(scratch) + "," + str(base),
            regular(base / "scripts/factory.ts"), "plan", "app", regular(base / "docs/first-ticket.yaml")], cwd=scratch))
        deno_flags = ["--allow-read=" + str(scratch) + "," + str(files), "--allow-write=" + str(scratch)]
        demo = json.loads(subprocess.check_output([*cmd, *deno_flags, regular(files / "dashboard/demo.ts")], cwd=scratch))
        helper = regular(enrolled(root) / "factory-improve/improve.py")
        subprocess.run([sys.executable, "-I", "-B", "-c", """
import sys
sys.path.insert(0, sys.argv[1])
import improve
now = sys.argv[2]
cfg = dict(projects=[dict(name='synthetic')], provider='off')
sample = dict(ticket='first-help', end=now, done=True, topics=[], ops=[], gates=[], code=None,
              reviews=0, cost=0, priced=0, seconds=0, activeSeconds=0, gateRecords=0, reviewRecords=0)
state = {}
improve.snapshot(state, {'demo-first-help': sample}, now, improve.settings(cfg, {}), force=True)
improve.publish(cfg, dict(projects=dict(synthetic=state)), now)
""", helper.parent, demo["startedAt"]], cwd=scratch, check=True)
        report = json.loads((scratch / ".swamp/factory-improve/summary.json").read_text())["projects"][0]
        print(json.dumps(dict(synthetic=True, ticket=plan["workItem"], lane=plan["lane"], **demo,
                              tickets=report["tickets"], proposals=len(report["rules"]),
                              minimumTickets=report["settings"]["minimum"])), flush=True)
        if args.check:
            return
        session_file = scratch / "session"
        session_file.write_text(secrets.token_hex(24))
        session_file.chmod(0o600)
        print(f"Demo at http://127.0.0.1:{args.port}/", flush=True)
        print("Dashboard user: factory. Read the temporary password in", session_file, flush=True)
        print("In a second terminal run", shlex.join(["cat", str(session_file)]), flush=True)
        process = subprocess.Popen([*cmd, *deno_flags, "--allow-net=127.0.0.1", "--allow-sys=statfs",
            "--allow-env=TMPDIR,TEMP,TMP", regular(files / "dashboard/server.ts"), "--offline-demo",
            "--pricing-catalogue", scratch / ".swamp/demo-catalogue.json", "--port", str(args.port),
            "--session-file", session_file], cwd=scratch)
        signal.signal(signal.SIGTERM, lambda *_: process.terminate())
        try:
            raise SystemExit(process.wait())
        except KeyboardInterrupt:
            process.terminate()
            process.wait()


def main():
    if not shutil.which("deno"):
        bundled = Path.home() / ".swamp/deno"
        if (bundled / "deno").is_file():
            os.environ["PATH"] = str(bundled) + os.pathsep + os.environ.get("PATH", "")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", action="version", version=VERSION)
    sub = parser.add_subparsers(dest="command", required=True)
    init = sub.add_parser("init", help="register a trusted controller, or install in an empty folder")
    init.add_argument("--tool", choices=["claude", "codex", "cursor", "kiro"])
    discover = sub.add_parser("discover", help="inspect an application without running its scripts")
    discover.add_argument("repository", type=Path)
    discover.add_argument("--guided", action="store_true")
    demo = sub.add_parser("demo", help="synthetic plan, replay, estimate and advice without paid providers")
    demo.add_argument("--port", type=int, default=4193)
    demo.add_argument("--check", action="store_true", help="print the result without serving a dashboard")
    for command in ("doctor", "plan", "deliver"):
        task = sub.add_parser(command, help={"doctor": "check prerequisites", "plan": "preview inputs",
                                           "deliver": "start a delivery using the configured lane"}[command])
        task.add_argument("ticket", nargs="?" if command == "doctor" else None,
                          help="ticket YAML path or ID under tickets/")
        task.add_argument("--target")
        if command == "deliver":
            task.add_argument("--confirm-spend", action="store_true", required=True,
                              help="allow model usage before design approval, without a hard spending cap")
        if command == "doctor":
            scope = task.add_mutually_exclusive_group()
            scope.add_argument("--local", action="store_true", help="only validate inputs for a local plan")
            scope.add_argument("--delivery", action="store_true", help="check delivery tools too (default)")
    dash = sub.add_parser("dashboard", help="manage the local telemetry portfolio")
    actions = dash.add_subparsers(dest="action", required=True)
    for action in ("add", "update", "remove", "list", "start"):
        part = actions.add_parser(action)
        if action in ("add", "remove"):
            part.add_argument("name")
        if action in ("add", "update"):
            part.add_argument("--controller", type=Path, default=Path.cwd())
        if action == "start":
            part.add_argument("--port", type=int, default=4191)
            part.add_argument("--auto-sync", action="store_true")
            part.add_argument("--pricing-catalogue", type=Path)
            part.add_argument("--improvement-report", type=Path)
    improve = sub.add_parser("improvement", help="configure offline advisory checks")
    actions = improve.add_subparsers(dest="action", required=True)
    actions.add_parser("enable").add_argument("--name")
    for action in ("disable", "run", "tick"):
        actions.add_parser(action)
    args = parser.parse_args()
    if args.command != "init" and not shutil.which("deno"):
        raise ValueError("Install Deno 2.9 and add deno to PATH")
    if args.command == "init":
        return initialize(args.tool)
    if args.command == "dashboard":
        return dashboard(args)
    root = controller(Path.cwd())
    base = installed(root)
    if args.command == "demo":
        return demonstration(args, root, base)
    if args.command == "improvement":
        return improvement(args, root, base)
    if args.command == "discover":
        flags = ["--allow-run=python3,git" if args.guided else "--allow-run=python3"]
        if args.guided:
            flags.append("--allow-write=factory-kit.yaml")
        deno(base, "setup.ts", flags, args.repository.resolve(strict=True),
             *(["--guided"] if args.guided else []))
    delivery(args, base)


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        sys.exit(error.returncode)
    except (OSError, ValueError, KeyError) as error:
        sys.exit("factory: " + str(error))
