"""Check or refresh a Factory Kit installation. Local profiles and Swamp state stay local."""
import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import re
import uuid
import fcntl
import tempfile

KIT = Path(__file__).resolve().parents[1]
LOCK = Path("factory/kit.lock.json")


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def sources():
    for pattern in ("extensions/behaviors/**/*", "workflows/workflow-factory-*.yaml",
                    "skills/**/*", "formal/**/*", "scorecards/**/*", "scripts/*.ts",
                    "scripts/sync-factory.py", "scripts/test_sync.py", "scripts/test_workflow.py", "scripts/test_cleanup.py", "docs/**/*", "deno.json", "deno.lock",
                    "README.md", "RELEASE_NOTES.md", "LICENSE", "manifest.yaml", "profile.example.yaml"):
        for path in sorted(KIT.glob(pattern)):
            if path == KIT / "scripts/stage.ts":
                continue
            rel = path.relative_to(KIT)
            if path.is_file() and not path.is_symlink() and not any(
                    part.startswith(".") or part == "__pycache__" for part in rel.parts):
                yield str(rel), path
            elif str(rel) == "skills/converge-loop/cache-trial/.claude/agents/factory-long-analysis.md" and path.is_file() and not path.is_symlink():
                yield str(rel), path



def reserved(rel):
    """The controller owns integrations/. Sync never installs, changes or removes a file there."""
    return [part.lower() for part in Path(rel).parts[:1]] == ["integrations"]


def safe(root, rel):
    path = root / rel
    if path.resolve() != path or root not in path.parents or path.is_symlink():
        raise SystemExit("Refusing redirected path " + str(rel))
    return path


def swamp(root, *args):
    result = subprocess.run(["swamp", "workflow", *args, "--json", "--no-telemetry"],
                            cwd=root, check=True, capture_output=True, timeout=150)
    return json.loads(result.stdout)


MAINTENANCE = ".swamp/factory-maintenance.json"
REVISION = re.compile(r"factory-deliver-r([0-9a-f]{16})$")


def runtime_files(files, stage):
    """Generate a parallel Swamp workflow, module graph and skills for this exact runtime."""
    layout = "extensions/models/" if "extensions/models/factory_kit.ts" in files else "extensions/behaviors/"
    flow = "workflows/workflow-factory-deliver.yaml"
    runtime = {rel: src for rel, src in files.items()
               if rel in (flow, layout+"factory_kit.ts") or rel.startswith((layout+"_lib/", "skills/"))}
    signature = fingerprint({key: digest(path) for key, path in runtime.items()} | {"format": 1})
    revision = signature[:16]
    name = "factory-deliver-r" + revision
    identity = str(uuid.uuid5(uuid.NAMESPACE_URL, "rogueco/" + name))
    behavior = "@rogueco/factory-kit/delivery-r" + revision
    skills = "skills-r" + revision
    lib = "_kit_" + revision
    generated = {}
    for rel, src in runtime.items():
        if rel.startswith("skills/"):
            generated[skills + rel[6:]] = src
            continue
        text = src.read_text()
        if rel == flow:
            dest = "workflows/workflow-" + name + ".yaml"
            text, n = re.subn(r'^id: [\w-]+\nname: [^\n]+', f'id: {identity}\nname: {name}', text)
            if n != 1:
                raise SystemExit("Cannot pin workflow identity")
            text = replace_one(text, "    reservationId:\n      type: string\n      default: ''",
                               "    reservationId:\n      type: string\n      minLength: 36")
            text = replace_one(text,"  required:\n    - workItem","  required:\n    - reservationId\n    - workItem")
            text = text.replace("@rogueco/factory-kit/delivery", behavior)
            # A command can run a kit helper, or pass its folder to a controller's own script.
            text = re.sub(r"(?<=[ '\"])skills/setup-factory(?=[ '\"/\n])", skills + "/setup-factory", text)
        elif rel.endswith("/factory_kit.ts"):
            dest = layout + "factory_runtime_" + revision + ".ts"
            text = replace_one(text, 'type: "@rogueco/factory-kit/delivery"', 'type: "' + behavior + '"')
            text = text.replace('"./_lib/', '"./' + lib + '/')
        else:
            dest = rel.replace("/_lib/", "/" + lib + "/")
            if rel.endswith("/kit_paths.ts"):
                text, n = re.subn(r'^const locations = .*?;', 'const locations = ["'+skills+'"];', text, flags=re.M)
                if n != 1:
                    raise SystemExit("Cannot pin trusted helpers")
        path = stage / dest
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
        generated[dest] = path
    metadata = dict(workflow=name, id=identity, skills=skills, behavior="factory-kit-delivery-r"+revision,
                    files={rel: digest(src) for rel, src in generated.items()})
    manifest = "factory/revisions/" + revision + ".json"
    path = stage / manifest
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(metadata, sort_keys=True, indent=2)+"\n")
    generated[manifest] = path
    return dict(revision=revision, digest=digest(path)), generated


def check_runtime(root, revision):
    path = safe(root, "factory/revisions/" + revision + ".json")
    record = json.loads(path.read_text())
    for rel, hash_ in record["files"].items():
        if digest(safe(root, rel)) != hash_:
            raise SystemExit("Modified pinned runtime file " + rel)
    return record


class Busy(SystemExit):
    pass


def require_compatible(root):
    """A legacy run, an unknown wait or a launch not yet visible to Swamp holds the update."""
    waits = swamp(root, "waits")
    if waits["unreadableWaits"]:
        raise Busy("Resolve unreadable waits before installation")
    pending = {w.get("runId") or w.get("workflowRunId") for w in waits["waits"]}
    verified = set()
    known = set()
    for run in swamp(root, "history", "list")["results"]:
        run_id = run.get("runId", "")
        known.add(run_id)
        if run_id not in pending and run["status"] in {"succeeded", "failed", "cancelled", "canceled", "skipped"}:
            continue
        match = REVISION.fullmatch(run.get("workflowName", ""))
        if not match:
            raise Busy("Unpinned workflow may still be active or have waits: " + run["status"])
        revision = match[1]
        if revision not in verified:
            record = check_runtime(root, revision)
            if record["workflow"] != run["workflowName"] or record["id"] != run.get("workflowId"):
                raise SystemExit("Running workflow identity differs from pinned revision")
            verified.add(revision)
        pending.discard(run_id)
    if pending:
        raise Busy("Resolve unknown waits before installation")
    registry = safe(root, ".swamp/factory-reservations.json")
    if registry.exists():
        for lease in json.loads(registry.read_text())["leases"]:
            if not REVISION.fullmatch(lease["workflow"]) and lease.get("runId") not in known:
                raise Busy("Unpinned launch still pending")


def install(src, dst):
    if src is None:
        dst.unlink(missing_ok=True)
        return
    dst.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=dst.parent, delete=False) as fd:
        fd.write(src.read_bytes())
        temp = Path(fd.name)
    temp.chmod(src.stat().st_mode & 0o777)
    temp.replace(dst)


def launch_only(changes):
    # The builder invokes factory.ts impact and helpers under skills/ at runtime.
    return all(rel in {str(LOCK), "README.md", "RELEASE_NOTES.md", "scripts/ticket.ts",
                       "scripts/sync-factory.py", "scripts/test_sync.py", "scripts/test_cleanup.py",
                       "scripts/test_workflow.py"} or
               (rel.startswith("docs/") and rel.endswith((".md", ".html"))) or
               re.fullmatch(r"scripts/[a-z_]+_test\.ts", rel) for rel in changes)


def transaction(root, changes, retained=(), parallel=False, retired=()):
    for rel in changes:
        if reserved(rel):
            raise SystemExit("Refusing to manage a controller integration: " + rel)
    hot = launch_only(changes) and (root / LOCK).is_file()
    if parallel:
        if set(changes) - set(retained) - {str(LOCK), "deno.json"}:
            raise SystemExit("Unsafe change in side-by-side installation")
        print("Activating a parallel delivery runtime. Legacy workflows stay in place.")
    elif not hot:
        require_compatible(root)
    else:
        print("Launcher, test or documentation update. Running workflows retain their runtime.")
    key = uuid.uuid4().hex
    backup = safe(root, ".swamp/kit-backups/" + key)
    backup.mkdir(parents=True, mode=0o700)
    before = {}
    for rel in changes:
        dst = safe(root, rel)
        if dst.exists():
            install(dst, backup / rel)
            before[rel] = digest(dst)
        else:
            before[rel] = None
    after = {rel: digest(src) if src else None for rel, src in changes.items()}
    (backup / "index.json").write_text(json.dumps(dict(before=before, after=after, retained=list(retained),
                                                 retired=list(retired))))
    print("Restore point", key)
    written = []
    try:
        # Publish the task pointer only after all immutable dependencies exist.
        # Remove a retired file only after no task points to it. Write the lock last, so
        # that an interrupted installation can be repeated.
        for rel in sorted(changes, key=lambda k: (k == str(LOCK), k in retired, k not in retained, k == "deno.json")):
            src = changes[rel]
            dst = safe(root, rel)
            if (digest(dst) if dst.exists() else None) != before[rel]:
                raise SystemExit("Concurrent edit " + rel)
            install(src, dst)
            written.append(rel)
        if not hot and (parallel or (root / "workflows/workflow-factory-deliver.yaml").exists()):
            for path in sorted((root / "workflows").glob("workflow-factory-*.yaml")):
                if parallel and str(path.relative_to(root)) not in changes:
                    continue
                if REVISION.fullmatch(path.stem.removeprefix("workflow-")) and str(path.relative_to(root)) not in changes:
                    continue
                name = path.stem.removeprefix("workflow-")
                if not re.search(r"^name: " + re.escape(name) + r"$", path.read_text(), re.M):
                    name = "@rogueco/" + name
                if not swamp(root, "validate", name)["passed"]:
                    raise SystemExit("Invalid workflow " + path.name)
    except BaseException:
        for rel in reversed(written):
            install(backup / rel if before[rel] else None, safe(root, rel))
        raise


POLICY = Path("factory/kit-local.json")


def fingerprint(files):
    return hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest()


REPORTER = re.compile(r"integrations/[a-z0-9-]+/[A-Za-z0-9_][A-Za-z0-9_.-]*\.sh")


def lifecycle_inserts(reporter):
    """Workflow steps that call a controller's own script when a delivery starts and ends."""
    inserts = json.loads((KIT / "skills/setup-factory/lifecycle.json").read_text())
    return {key: replace_one(text, "@REPORTER@", reporter) for key, text in inserts.items()}


def render(root, stage, artifacts=None, retain=()):
    """Only the controller supplies installation settings. Ticket input never enters here."""
    path = safe(root, POLICY)
    policy = json.loads(path.read_text()) if path.exists() else {}
    flags = {"modelsLayout", "projectReadme", "localNames", "guidedDefault", "draftPullRequests"}
    invalid = policy.keys() - flags - {"extraReadOnlyDirs", "deliveryInserts", "lifecycleReporter"}
    invalid |= {k for k in flags & policy.keys() if type(policy[k]) is not bool}
    if invalid:
        raise SystemExit("Invalid kit-local.json settings: " + ", ".join(sorted(invalid)))
    dirs = policy.get("extraReadOnlyDirs", [])
    if not isinstance(dirs, list) or not all(isinstance(d, str) and Path(d).is_absolute() for d in dirs):
        raise SystemExit("Expected absolute read-only directories")
    inserts = policy.get("deliveryInserts", {})
    if not isinstance(inserts, dict) or inserts.keys() - {"inputs", "preflight", "jobs"}:
        raise SystemExit("Unknown workflow insertion point")
    if "lifecycleReporter" in policy:
        reporter = policy["lifecycleReporter"]
        if not isinstance(reporter, str) or not REPORTER.fullmatch(reporter):
            raise SystemExit("Expected lifecycleReporter to be integrations/NAME/report.sh")
        if inserts:
            raise SystemExit("Reconcile custom delivery inserts before enabling a lifecycle reporter")
        if not safe(root, reporter).is_file():
            raise SystemExit("Missing lifecycle reporter " + reporter)
        inserts = lifecycle_inserts(reporter)
    layout = "models" if policy.get("modelsLayout") else "behaviors"
    other = "behaviors" if layout == "models" else "models"
    if (root / "extensions" / other / "factory_kit.ts").exists():
        raise SystemExit("Reconcile extensions/" + other + " before installing a second copy")
    files = {}
    raw = {}
    for rel, src in sources():
        if reserved(rel):
            raise SystemExit("Refusing to manage a controller integration: " + rel)
        raw[rel] = digest(src)
        if rel == "README.md" and policy.get("projectReadme"):
            continue
        if rel.startswith("extensions/behaviors/"):
            rel = rel.replace("extensions/behaviors/", "extensions/" + layout + "/")
        if policy.get("draftPullRequests") is False and rel == "extensions/" + layout + "/_lib/publication.ts":
            target = stage / rel
            install(src, target)
            draft = "head: branch, base, draft: true }),"
            target.write_text(replace_one(src.read_text(), draft, "head: branch, base, draft: false }),"))
            src = target
        if rel.startswith(("workflows/", "scripts/")) or rel == "deno.json":
            original = text = src.read_text()
            if layout == "models" and (rel.endswith(".ts") or rel in {"deno.json", "scripts/test_workflow.py"}):
                text = text.replace("extensions/behaviors", "extensions/models")
            if policy.get("localNames"):
                text = re.sub(r'^name: "@rogueco/(factory-[\w-]+)"$', r'name: \1', text, flags=re.M)
                text = text.replace('"@rogueco/factory-deliver"', '"factory-deliver"')
            if rel.endswith(("factory-deliver.yaml", "factory-preflight.yaml")) and policy.get("guidedDefault") and "default: delegated" in text:
                text = replace_one(text, "    lane:\n      type: string\n      default: delegated",
                                   "    lane:\n      type: string\n      default: guided")
            if rel.endswith("factory-deliver.yaml"):
                if dirs:
                    anchor = "    extraReadOnlyDirs:\n      type: array\n      items:\n        type: string\n      default: "
                    text = replace_one(text, anchor + "[]", anchor + json.dumps(dirs))
                for key, anchor in (("inputs", "    project:\n      type: string"),
                                    ("preflight", "      - name: resolve-orchestration\n")):
                    if inserts.get(key):
                        text = replace_one(text, anchor, inserts[key].rstrip() + "\n" + anchor)
                if inserts.get("jobs"):
                    text = text.rstrip() + "\n\n" + inserts["jobs"].rstrip() + "\n"
            if text != original:
                target = stage / rel
                install(src, target)
                target.write_text(text)
                src = target
        files[rel] = src
    version = re.search(r'^version: "([^"]+)"', files["manifest.yaml"].read_text(), re.M)[1]
    for definition in ("delivery/factory-kit-delivery", "improvement/factory-improvement"):
        rel = "models/@rogueco/factory-kit/" + definition + ".yaml"
        binding = safe(root, rel)
        if binding.is_file():
            text, count = re.subn(r"^typeVersion: [0-9.]+$", "typeVersion: " + version,
                                  binding.read_text(), flags=re.M)
            if count != 1:
                raise SystemExit("Check local definition " + rel)
            install(binding, stage / rel)
            (stage / rel).write_text(text)
            files[rel] = stage / rel
    for rel in retain:
        if rel not in files or not re.fullmatch(r"(?:extensions/(models|behaviors)/_lib/[a-z_]+\.ts|scripts/[a-z_]+_test\.ts|deno\.lock)",rel):
            raise SystemExit("Unsupported local override " + rel)
        files[rel] = safe(root,rel)
    expected = {k: digest(v) for k, v in files.items()}
    meta = dict(version=version, files=expected, sourcePin=fingerprint(raw),
                policyHash=digest(path) if path.exists() else None)
    meta["runtime"], pinned = runtime_files(files, stage)
    if artifacts is not None:
        artifacts.update(pinned)
    return files, dict(meta, pin=fingerprint(meta))


def replace_one(text, anchor, replacement):
    if text.count(anchor) != 1:
        raise SystemExit("Review local customization at " + anchor.splitlines()[0])
    return text.replace(anchor, replacement)


def parallel(root, stage, files, new, artifacts, retain):
    """Activate pinned launchers without replacing files read by legacy deliveries."""
    current = json.loads(safe(root, LOCK).read_text())
    if current["policyHash"] != new["policyHash"]:
        raise SystemExit("Installation policy changed. Use a full sync.")
    version = new["runtime"]["revision"]
    entry = ("factory", "ticket", "coordinate", "orchestrate", "signal")
    layout = "models" if "extensions/models/factory_kit.ts" in files else "behaviors"
    config = json.loads(safe(root, "deno.json").read_text())
    tasks = json.loads(files["deno.json"].read_text())["tasks"]
    scripts = {}
    for task in entry:
        name = "coordination" if task == "coordinate" else task
        path = "scripts/" + name + ".ts"
        scripts[task] = (path, files[path].read_text().replace(
            "../extensions/" + layout + "/_lib/", "../../../extensions/" + layout + "/_kit_" + version + "/"))
    group = fingerprint(scripts)[:16]
    for task, (path, text) in scripts.items():
        dest = "factory/launchers/" + group + "/" + Path(path).name
        src = stage / dest
        src.parent.mkdir(parents=True, exist_ok=True)
        src.write_text(text)
        artifacts[dest] = src
        config["tasks"][task] = replace_one(tasks[task], path, dest)
    # A task for a launcher that the kit no longer ships would run against the wrong runtime.
    # Its file stays for legacy deliveries. Leave every other existing task untouched.
    gone = current["files"].keys() - files.keys()
    for task, command in list(config["tasks"].items()):
        used = re.findall(r"(?:factory/launchers/[0-9a-f]{16}|scripts)/[\w.-]+", command)
        if task not in entry and any(rel in gone or rel.startswith("factory/launchers/") for rel in used):
            del config["tasks"][task]
    config_path = stage / "next-deno.json"
    config_path.write_text(json.dumps(config, indent=2)+"\n")
    expected = dict(current["files"], **{"deno.json": digest(config_path)})
    overrides={rel: new["files"][rel] for rel in retain}
    for rel, sha in overrides.items():
        if rel not in current["files"]:
            raise SystemExit("Unmanaged override " + rel)
        print("Retaining local override",rel,sha)
    # The old hashes stay in the base lock so a later full sync still detects local edits.
    new["runtime"]["launchers"] = {rel: digest(path) for rel, path in artifacts.items() if rel.startswith("factory/launchers/")}
    metadata = dict(version=current["version"], files=expected, policyHash=current["policyHash"],
                    sourcePin=current["sourcePin"], runtime=new["runtime"], parallelVersion=new["version"],
                    launchers=group, localOverrides=overrides)
    return {rel: config_path if rel == "deno.json" else safe(root, rel) for rel in expected}, dict(
        metadata, pin=fingerprint(metadata))


def sync(root, args):
    with tempfile.TemporaryDirectory() as tmp:
        artifacts = {}
        retain=getattr(args,"retain",[])
        files, new = render(root, Path(tmp), artifacts, retain)
        if getattr(args, "parallel", False):
            files, new = parallel(root, Path(tmp), files, new, artifacts, retain)
        reconcile(root, args, files, new, artifacts)


def reconcile(root, args, files, new, artifacts):
    lock = safe(root, LOCK)
    current = json.loads(lock.read_text()) if lock.exists() else {}
    old = dict(current.get("files", current))
    # Only explicitly reviewed, unchanged legacy overrides can migrate to the new profile.
    for rel in getattr(args, "migrate_override", ()):
        approved = current.get("localOverrides", {}).get(rel)
        if not approved or rel not in old or digest(safe(root, rel)) != approved:
            raise SystemExit("No matching approved override: " + rel)
        old[rel] = approved
    if args.restore:
        key = uuid.UUID(args.restore).hex
        backup = safe(root, ".swamp/kit-backups/" + key)
        index = json.loads(safe(backup, "index.json").read_text())
        changes = {}
        # A restore point can hold files that only the installed or the previous kit manages.
        managed = files.keys() | old.keys() | set(index.get("retired", []))
        # The first installation can replace files that no lock ever listed, and it saved their contents.
        first = str(LOCK) in index["after"] and not index["before"].get(str(LOCK))
        for rel, expected in index["after"].items():
            if rel in index.get("retained", []):
                continue
            if (rel not in managed and not (first and index["before"].get(rel))
                    and rel not in {str(LOCK), str(POLICY), "skills/verification-registry.json"}):
                raise SystemExit("Unmanaged path in backup: " + rel)
            dst = safe(root, rel)
            if (digest(dst) if dst.exists() else None) != expected:
                raise SystemExit("Local edit since installation: " + rel)
            before = index["before"][rel]
            src = safe(backup, rel) if before else None
            if src and digest(src) != before:
                raise SystemExit("Invalid backup: " + rel)
            changes[rel] = src
        if args.apply:
            transaction(root, changes)
        else:
            print("Would restore", *changes)
        return
    version, expected, pin = new["version"], new["files"], new["pin"]
    print("Factory Kit", new.get("parallelVersion", version), pin)
    if args.pin and args.pin != pin:
        raise SystemExit("Source differs from reviewed pin")
    changes = {}
    for rel, source in files.items():
        dst = safe(root, rel)
        actual = digest(dst) if dst.is_file() else None
        if actual == expected[rel] or actual and actual == new.get("localOverrides",{}).get(rel):
            continue
        if actual != old.get(rel):
            raise SystemExit("Reconcile local edits before syncing " + rel)
        changes[rel] = source
    for rel, src in artifacts.items():
        dst = safe(root, rel)
        if dst.exists():
            if digest(dst) != digest(src):
                raise SystemExit("Refusing to replace immutable runtime " + rel)
        else:
            changes[rel] = src
    if getattr(args,"parallel",False):
        for rel, expected_old in old.items():
            if digest(safe(root,rel)) != new["localOverrides"].get(rel,expected_old):
                raise SystemExit("Local change before parallel activation: " + rel)
    retired = set(getattr(args, "retire", ()))
    for rel in sorted(retired):
        if reserved(rel):
            raise SystemExit("Refusing to manage a controller integration: " + rel)
        if rel in files:
            raise SystemExit("Cannot retire a file that the kit still ships: " + rel)
        if not re.fullmatch("[0-9a-f]{64}", str(old.get(rel))):
            raise SystemExit("Cannot retire a file that is not in the kit lock: " + rel)
        dst = safe(root, rel)
        # A file that is already gone only needs to leave the lock.
        if dst.exists() and (not dst.is_file() or digest(dst) != old[rel]):
            raise SystemExit("Reconcile local edits before retiring " + rel)
    unshipped = sorted(old.keys() - files.keys() - retired)
    if unshipped:
        raise SystemExit("Review retired files before sync. The kit no longer ships them. "
                         "Add --retire for each one to remove it:\n" + "\n".join(unshipped))
    if not changes and not retired and current.get("syncedAt") and current == dict(new, syncedAt=current["syncedAt"]):
        print("Current.", len(files), "managed files.")
        return
    print("\n".join([rel for rel in changes if rel not in artifacts] + ["Retire " + rel for rel in sorted(retired)])
          or "Refresh lock only")
    if "deno.json" in changes and "deno.json" in old:
        before, after = (json.loads(path.read_text())["tasks"] for path in (root / "deno.json", changes["deno.json"]))
        for task in sorted(before.keys() - after.keys()):
            print("Remove task", task)
    if set(changes).intersection(artifacts):
        print("Install runtime", new["runtime"]["revision"], "alongside previous runtimes")
    if not args.apply:
        raise SystemExit("Review changes and repeat with --apply --pin " + pin)
    if args.pin != pin:
        raise SystemExit("Supply the reviewed --pin")
    with tempfile.TemporaryDirectory() as tmp:
        stage = Path(tmp)
        for rel, src in changes.items():
            install(src, stage / rel)
            if digest(stage / rel) != (digest(artifacts[rel]) if rel in artifacts else expected[rel]):
                raise SystemExit("Source changed during staging")
            changes[rel] = stage / rel
        record = stage / LOCK
        record.parent.mkdir(exist_ok=True)
        new["syncedAt"] = datetime.now(timezone.utc).isoformat()
        record.write_text(json.dumps(new, indent=2, sort_keys=True) + "\n")
        changes[str(LOCK)] = record
        changes.update(dict.fromkeys(retired))
        transaction(root, changes, set(changes).intersection(artifacts), getattr(args, "parallel", False), retired)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("factory", type=Path)
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--pin")
    parser.add_argument("--restore")
    parser.add_argument("--retain", action="append", default=[], help="Retain an explicitly reviewed local module, lock or test in a parallel revision")
    parser.add_argument("--migrate-override", action="append", default=[],
                        help="Replace an unchanged previous parallel override with the reviewed controller projection")
    parser.add_argument("--retire", action="append", default=[], metavar="PATH",
                        help="Remove an unchanged managed file that the kit no longer ships. Repeat for more")
    parser.add_argument("--parallel", action="store_true", help="Install a parallel runtime and activate new launcher tasks")
    parser.add_argument("--queue", action="store_true", help="Reserve maintenance and wait for legacy runs")
    parser.add_argument("--cancel-queue", action="store_true", help="Cancel the exact pending pin")
    args = parser.parse_args()
    root = args.factory.resolve(strict=True)
    if not (root / ".swamp.yaml").is_file() or root == KIT:
        parser.error("Select an existing Swamp consumer repository")
    if args.migrate_override and (args.parallel or args.restore or args.queue or args.cancel_queue):
        parser.error("Override migration requires a full installation")
    if args.retain and not args.parallel and set(args.retain) != {"deno.lock"}:
        parser.error("Only a local dependency lock can be retained in a full installation")
    if args.retire and (args.parallel or args.restore or args.cancel_queue):
        parser.error("Retiring files requires a full installation. A parallel one keeps them for legacy runs")
    if args.parallel and (args.queue or args.cancel_queue or args.restore):
        parser.error("A parallel installation cannot queue, cancel or restore")
    if (args.queue or args.cancel_queue) and (not args.pin or args.restore or args.queue and args.cancel_queue):
        parser.error("Maintenance requires one exact --pin and no restore")
    if not (args.apply or args.queue or args.cancel_queue):
        return sync(root, args)
    import time
    marker = safe(root, MAINTENANCE)
    reserved = False
    while True:
        with safe(root, ".swamp/factory-sync.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            pending = json.loads(marker.read_text()) if marker.exists() else None
            if pending and (pending["pin"] != args.pin or args.restore):
                raise SystemExit("Another kit revision is reserved for maintenance")
            if args.cancel_queue:
                if not pending:
                    raise SystemExit("No pending update")
                marker.unlink()
                return
            if reserved and not pending:
                raise SystemExit("Maintenance cancelled or completed by another session")
            args.apply = True
            try:
                sync(root, args)
            except Busy as error:
                if not args.queue:
                    raise SystemExit(str(error))
                if not reserved:
                    if not pending:
                        with marker.open("x") as f:
                            json.dump(dict(pin=args.pin, since=datetime.now(timezone.utc).isoformat()), f)
                    print("Maintenance reserved. Existing runs may finish or resume.", flush=True)
                    reserved = True
            else:
                marker.unlink(missing_ok=True)
                return
        time.sleep(10)


if __name__ == "__main__":
    main()
