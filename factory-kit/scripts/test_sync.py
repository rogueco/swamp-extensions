import argparse
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shlex
import subprocess
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("sync", Path(__file__).with_name("sync-factory.py"))
sync = importlib.util.module_from_spec(spec)
spec.loader.exec_module(sync)


class SyncTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        # Installed controllers already contain their selected workflow overlays.
        policy = sync.KIT / sync.POLICY
        self.installed = json.loads(policy.read_text()) if (sync.KIT / sync.LOCK).exists() and policy.exists() else {}
        if self.installed.get("modelsLayout"):
            # Recreate the kit's source paths for the temporary installation.
            # The controller's other models belong to the project.
            files = json.loads((sync.KIT / sync.LOCK).read_text())["files"]
            sources = list(sync.sources())
            for rel, expected in files.items():
                if rel.startswith("extensions/models/"):
                    path = sync.safe(sync.KIT, rel)
                    self.assertEqual(sync.digest(path), expected, rel)
                    sources.append((rel.replace("extensions/models/", "extensions/behaviors/", 1), path))
            fixture = patch.object(sync, "sources", return_value=sources)
            fixture.start()
            self.addCleanup(fixture.stop)
        (self.root / ".swamp").mkdir()
        (self.root / "factory-kit.yaml").write_text("project: local")
        self.args = argparse.Namespace(restore=None, apply=False, pin=None)
        output = io.StringIO()
        with self.assertRaises(SystemExit), contextlib.redirect_stdout(output):
            sync.sync(self.root, self.args)
        self.args.pin = output.getvalue().splitlines()[0].split()[-1]
        self.args.apply = True
        cli = patch.object(sync, "swamp", return_value=dict(
            waits=[], unreadableWaits=[], results=[], passed=True))
        self.cli = cli.start()
        self.addCleanup(cli.stop)

    def run_sync(self):
        with contextlib.redirect_stdout(io.StringIO()):
            sync.sync(self.root, self.args)

    def test_draft_projection_and_override_migration(self):
        (self.root / sync.POLICY).parent.mkdir(exist_ok=True)
        (self.root / sync.POLICY).write_text(json.dumps({"draftPullRequests": True}))
        with tempfile.TemporaryDirectory() as tmp:
            files, meta = sync.render(self.root, Path(tmp))
            publication = next(file for path, file in files.items() if path.endswith("/_lib/publication.ts"))
            self.assertIn("head: branch, base, draft: true", publication.read_text())
            self.args.migrate_override = ["deno.lock"]
            with self.assertRaisesRegex(SystemExit, "No matching approved override"):
                sync.sync(self.root, self.args)

    def test_protected_local_config_and_restore(self):
        self.run_sync()
        self.run_sync()
        lock = self.root / sync.LOCK
        self.assertEqual(self.args.pin, json.loads(lock.read_text())["pin"])
        self.args.restore = next((self.root / ".swamp/kit-backups").iterdir()).name
        self.run_sync()
        self.assertFalse(lock.exists())
        self.assertFalse((self.root / "manifest.yaml").exists())
        self.assertEqual((self.root / "factory-kit.yaml").read_text(), "project: local")

    def reporter(self, rel="integrations/example/report.sh"):
        """A synthetic integration with a private file the kit must never read or change."""
        path = self.root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("#!/bin/sh\nexit 0\n")
        path.chmod(0o750)
        (path.parent / "options.json").write_text('{"example": true}')
        (path.parent / "options.json").chmod(0o600)
        return rel

    def integrations(self):
        return {str(path.relative_to(self.root)): (path.lstat().st_mode, path.lstat().st_mtime_ns, path.is_file() and path.read_bytes())
                for path in (self.root / "integrations").rglob("*")}

    def policy(self, **settings):
        path = self.root / sync.POLICY
        path.parent.mkdir(exist_ok=True)
        path.write_text(json.dumps(settings))

    def preview(self, reason="Review changes", **options):
        """Read the plan and select its pin for the next installation."""
        output = io.StringIO()
        self.args.pin, self.args.apply = None, False
        for name, value in options.items():
            setattr(self.args, name, value)
        with self.assertRaisesRegex(SystemExit, reason) as stop, contextlib.redirect_stdout(output):
            sync.sync(self.root, self.args)
        # A refusal can come before there is a plan to approve.
        plan = output.getvalue().splitlines()
        self.args.pin, self.args.apply = plan[0].split()[-1] if plan else None, bool(plan)
        return output.getvalue() + str(stop.exception)

    def earlier_kit(self, *paths, task=None):
        """Make this installation look like one from a kit that also shipped these files."""
        lock = self.root / sync.LOCK
        record = json.loads(lock.read_text())
        for rel in paths:
            path = self.root / rel
            path.write_text("earlier " + rel)
            path.chmod(0o640)
            record["files"][rel] = sync.digest(path)
        if task:
            config = json.loads((self.root / "deno.json").read_text())
            config["tasks"].update(task)
            (self.root / "deno.json").write_text(json.dumps(config))
            record["files"]["deno.json"] = sync.digest(self.root / "deno.json")
        lock.write_text(json.dumps(record))

    def test_lifecycle_reporter_is_opt_in_rendered_once_and_pinned(self):
        flow = "workflows/workflow-factory-deliver.yaml"
        def render():
            with tempfile.TemporaryDirectory() as tmp:
                artifacts = {}
                files, lock = sync.render(self.root, Path(tmp), artifacts)
                self.assertFalse([rel for rel in [*files, *artifacts] if sync.reserved(rel)])
                revision = lock["runtime"]["revision"]
                pinned = artifacts["workflows/workflow-factory-deliver-r" + revision + ".yaml"].read_text()
                return files[flow].read_text(), pinned, "skills-r" + revision
        if not self.installed.get("lifecycleReporter"):
            self.assertNotIn("lifecycle-report", render()[0])
        # An installed controller's own steps are already in the workflow that these tests render.
        reporter = self.reporter("integrations/example-test/report.sh")
        self.assertNotIn(reporter, render()[0])
        self.policy(lifecycleReporter=reporter)
        workflow, pinned, skills = render()
        for text, folder in ((workflow, "skills"), (pinned, skills)):
            for phase in ("begin", "finish"):
                command = f"run: bash {reporter} {phase} '${{{{ run.id }}}}' {folder}/setup-factory\n"
                self.assertEqual(text.count(command), 1, command)
                step = text.split(command)[0].rpartition("      - name: ")[2] + text.split(command)[1].split("\n      - name:")[0]
                self.assertTrue(step.startswith("report-" + phase), step[:80])
                self.assertIn("\n        allowFailure: true", step)
                # The reporter hears about every run and decides what to ignore.
                self.assertNotIn("guard:", step)
            self.assertNotIn("@REPORTER@", text)
        self.assertNotRegex(pinned, r"[ '\"]skills/setup-factory")
        self.policy(lifecycleReporter=reporter, deliveryInserts={"jobs": "duplicate"})
        with self.assertRaisesRegex(SystemExit, "Reconcile"):
            render()

    def test_lifecycle_reporter_must_be_the_controllers_own_regular_file(self):
        self.reporter()
        folder = self.root / "integrations"
        (folder / "example/linked.sh").symlink_to("report.sh")
        (folder / "alias").symlink_to("example")
        (folder / "example/folder.sh").mkdir()
        for bad, reason in (("integrations/example/missing.sh", "Missing"), ("integrations/example/folder.sh", "Missing"),
                            ("integrations/example/linked.sh", "redirected"), ("integrations/alias/report.sh", "redirected"),
                            ("integrations/../report.sh", "Expected"), ("scripts/report.sh", "Expected"),
                            ("integrations/example/report.sh; true", "Expected"), ("integrations/example/report.sh\n", "Expected"),
                            ("/integrations/example/report.sh", "Expected"), (True, "Expected"), (None, "Expected")):
            with self.subTest(bad), self.assertRaisesRegex(SystemExit, reason):
                self.policy(lifecycleReporter=bad)
                self.run_sync()
        self.assertFalse((self.root / sync.LOCK).exists())

    def test_every_kind_of_installation_leaves_integrations_untouched(self):
        self.policy(lifecycleReporter=self.reporter())
        before = self.integrations()
        self.assertEqual(len(before), 3)
        self.preview()
        self.run_sync()
        self.assertEqual(self.integrations(), before, "full sync")
        self.earlier_kit("scripts/earlier.ts", "skills/setup-factory/earlier.py")
        self.preview(parallel=True)
        self.run_sync()
        self.assertEqual(self.integrations(), before, "parallel sync")
        points = set((self.root / ".swamp/kit-backups").iterdir())
        self.preview(parallel=False, retire=["scripts/earlier.ts", "skills/setup-factory/earlier.py"])
        self.run_sync()
        self.assertFalse((self.root / "scripts/earlier.ts").exists())
        self.assertEqual(self.integrations(), before, "retire")
        point, = set((self.root / ".swamp/kit-backups").iterdir()) - points
        self.assertFalse((point / "integrations").exists())
        self.args.retire, self.args.restore = [], point.name
        self.run_sync()
        self.assertTrue((self.root / "scripts/earlier.ts").exists())
        self.assertEqual(self.integrations(), before, "restore")

    def test_nothing_under_integrations_can_be_shipped_or_retired(self):
        rel = self.reporter()
        before = self.integrations()
        shipped = list(sync.sources())
        for name in (rel, "Integrations/other/report.sh", "integrations/new.ts"):
            with self.subTest(name), patch.object(sync, "sources", return_value=[*shipped, (name, shipped[0][1])]), \
                    self.assertRaisesRegex(SystemExit, "controller integration"):
                self.run_sync()
            with self.assertRaisesRegex(SystemExit, "controller integration"):
                sync.transaction(self.root, {name: shipped[0][1]})
        self.assertFalse((self.root / sync.LOCK).exists())
        self.run_sync()
        lock = json.loads((self.root / sync.LOCK).read_text())
        lock["files"][rel] = sync.digest(self.root / rel)
        (self.root / sync.LOCK).write_text(json.dumps(lock))
        with self.assertRaisesRegex(SystemExit, "controller integration"):
            self.args.retire = [rel]
            self.run_sync()
        self.assertEqual(self.integrations(), before)

    def test_retired_files_need_an_explicit_choice_and_can_be_restored(self):
        self.run_sync()
        old = ("scripts/earlier.ts", "skills/setup-factory/earlier.py")
        self.earlier_kit(*old, task={"earlier": "deno run scripts/earlier.ts"})
        before = {rel: ((self.root / rel).read_bytes(), (self.root / rel).stat().st_mode) for rel in (*old, "deno.json", str(sync.LOCK))}
        def unchanged():
            self.assertEqual(before, {rel: ((self.root / rel).read_bytes(), (self.root / rel).stat().st_mode) for rel in before})
        # Every retired file is named, and leaving one out still stops the sync.
        refusal = self.preview("Review retired files")
        for rel in old:
            self.assertIn(rel, refusal)
        self.args.retire = [old[0]]
        with self.assertRaisesRegex(SystemExit, "(?s)Review retired files.*" + old[1]):
            self.run_sync()
        (self.root / "scripts/local.ts").write_text("local")
        for rel, reason in (("scripts/factory.ts", "still ships"), ("scripts/local.ts", "not in the kit lock"),
                            ("../outside.ts", "not in the kit lock"), ("", "not in the kit lock")):
            with self.subTest(rel), self.assertRaisesRegex(SystemExit, reason):
                self.args.retire = [*old, rel]
                self.run_sync()
        self.args.retire = list(old)
        (self.root / old[1]).write_text("edited")
        with self.assertRaisesRegex(SystemExit, "local edits before retiring " + old[1]):
            self.run_sync()
        (self.root / old[1]).write_bytes(before[old[1]][0])
        unchanged()
        plan = self.preview(retire=list(old))
        for rel in old:
            self.assertIn("Retire " + rel, plan)
        self.assertIn("Remove task earlier", plan)
        unchanged()
        # A delivery on the shared runtime can still use these files.
        for active in (dict(results=[dict(status="running")]), dict(waits=[dict(runId="waiting")])):
            with patch.dict(self.cli.return_value, active), self.assertRaisesRegex(SystemExit, "active|waits"):
                self.run_sync()
        unchanged()
        points = set((self.root / ".swamp/kit-backups").iterdir())
        self.run_sync()
        self.assertFalse(any((self.root / rel).exists() for rel in old))
        self.assertTrue((self.root / "scripts/local.ts").exists())
        self.assertFalse(set(old) & json.loads((self.root / sync.LOCK).read_text())["files"].keys())
        self.assertNotIn("earlier", json.loads((self.root / "deno.json").read_text())["tasks"])
        self.args.retire = []
        self.run_sync()
        point, = set((self.root / ".swamp/kit-backups").iterdir()) - points
        # Never overwrite a file that someone created at the same path since.
        self.args.restore = point.name
        (self.root / old[0]).write_text("new")
        with self.assertRaisesRegex(SystemExit, "Local edit since installation"):
            self.run_sync()
        (self.root / old[0]).unlink()
        self.run_sync()
        unchanged()

    def test_a_restore_point_from_an_earlier_kit_still_works(self):
        self.run_sync()
        point, = (self.root / ".swamp/kit-backups").iterdir()
        self.earlier_kit("scripts/earlier.ts")
        index = json.loads((point / "index.json").read_text())
        del index["retired"]
        index["before"]["scripts/earlier.ts"] = None
        for rel in ("scripts/earlier.ts", str(sync.LOCK)):
            index["after"][rel] = sync.digest(self.root / rel)
        (point / "index.json").write_text(json.dumps(index))
        (self.root / "scripts/local.ts").write_text("local")
        self.args.restore = point.name
        with patch.dict(index["after"], {"scripts/local.ts": sync.digest(self.root / "scripts/local.ts")}):
            unmanaged = self.root / ".swamp/kit-backups" / ("0" * 32)
            unmanaged.mkdir()
            (unmanaged / "index.json").write_text(json.dumps(index))
        with patch.object(self.args, "restore", unmanaged.name), self.assertRaisesRegex(SystemExit, "Unmanaged path"):
            self.run_sync()
        # The first installation can put back a file that no kit manages any more, but only from its own copy.
        example = self.root / "config/example.yaml"
        example.parent.mkdir()
        example.write_text("installed")
        (point / "config").mkdir()
        (point / "config/example.yaml").write_text("original")
        index["after"]["config/example.yaml"] = sync.digest(example)
        index["before"]["config/example.yaml"] = sync.digest(point / "config/example.yaml")
        def refused(reason, **before):
            with patch.dict(index["before"], before):
                (point / "index.json").write_text(json.dumps(index))
            with self.assertRaisesRegex(SystemExit, reason):
                self.run_sync()
            self.assertEqual(example.read_text(), "installed")
        refused("Unmanaged path", **{"config/example.yaml": None})
        saved = point / sync.LOCK
        saved.parent.mkdir(exist_ok=True)
        saved.write_text("{}")
        refused("Unmanaged path", **{str(sync.LOCK): sync.digest(saved)})
        refused("Invalid backup", **{"config/example.yaml": "0" * 64})
        (point / "index.json").write_text(json.dumps(index))
        self.run_sync()
        self.assertEqual(example.read_text(), "original")
        self.assertFalse((self.root / "scripts/earlier.ts").exists() or (self.root / sync.LOCK).exists())
        self.assertTrue((self.root / "scripts/local.ts").exists())

    def test_a_failed_installation_puts_retired_files_back(self):
        self.policy(lifecycleReporter=self.reporter())
        self.preview()
        self.run_sync()
        old = ("scripts/earlier.ts", "skills/setup-factory/earlier.py")
        self.earlier_kit(*old, task={"earlier": "deno run scripts/earlier.ts"})
        def state():
            return {str(path.relative_to(self.root)): (path.stat().st_mode, path.read_bytes())
                    for path in self.root.rglob("*") if path.is_file() and ".swamp" not in path.parts}
        before = state()
        self.preview(retire=list(old))
        removed = []
        def validate(root, command, *_):
            if command == "validate":
                removed.append(not any((root / rel).exists() for rel in old))
                return dict(passed=False)
            return self.cli.return_value
        self.cli.side_effect = validate
        with self.assertRaisesRegex(SystemExit, "Invalid workflow"):
            self.run_sync()
        self.assertEqual(removed, [True], "The files had already gone when validation failed")
        self.assertEqual(state(), before)
        # An interruption that skips the rollback is repaired by the same command.
        self.cli.side_effect = None
        with patch.object(sync, "install", side_effect=self.interrupted(sync.install, str(sync.LOCK))), \
                self.assertRaises(KeyboardInterrupt):
            self.run_sync()
        self.assertFalse((self.root / old[0]).exists())
        self.run_sync()
        self.assertFalse(set(old) & json.loads((self.root / sync.LOCK).read_text())["files"].keys())
        self.args.retire = []
        self.run_sync()

    def interrupted(self, install, rel):
        """Stop at one file and make the rollback impossible, as a killed process would."""
        stopped = []
        def step(src, dst):
            if stopped or (dst == self.root / rel and src and self.root not in src.parents):
                stopped.append(True)
                raise KeyboardInterrupt
            install(src, dst)
        return step

    def test_parallel_installation_keeps_retired_files_and_drops_their_tasks(self):
        self.run_sync()
        old = ("scripts/earlier.ts", "skills/setup-factory/earlier.py")
        launcher = "factory/launchers/" + "a" * 16 + "/earlier.ts"
        (self.root / launcher).parent.mkdir(parents=True)
        (self.root / launcher).write_text("earlier launcher")
        self.earlier_kit(*old, task={"earlier": "deno run --allow-read scripts/earlier.ts",
                                     "pinned": "deno run " + launcher, "mine": "deno run tools/mine.ts"})
        kept = {rel: (self.root / rel).read_bytes() for rel in (*old, launcher, "workflows/workflow-factory-deliver.yaml")}
        # A legacy delivery is still running on the shared files.
        self.cli.return_value.update(results=[dict(status="running")], waits=[dict(runId="waiting")])
        plan = self.preview(parallel=True)
        for name in ("earlier", "pinned"):
            self.assertIn("Remove task " + name, plan)
        self.run_sync()
        self.run_sync()
        self.assertEqual(kept, {rel: (self.root / rel).read_bytes() for rel in kept})
        tasks = json.loads((self.root / "deno.json").read_text())["tasks"]
        lock = json.loads((self.root / sync.LOCK).read_text())
        self.assertFalse({"earlier", "pinned"} & tasks.keys())
        self.assertEqual(tasks["mine"], "deno run tools/mine.ts")
        shipped = json.loads((sync.KIT / "deno.json").read_text())["tasks"]
        for name in ("factory", "ticket", "coordinate", "orchestrate", "signal"):
            self.assertIn("factory/launchers/" + lock["launchers"] + "/", tasks[name])
            # Everything but the script's path comes from the kit, permissions included.
            self.assertEqual(tasks[name].split()[:-1], shipped[name].split()[:-1])
        self.assertLessEqual(set(old), lock["files"].keys(), "A later full sync still has to retire them")
        # A changed setting needs a full installation, which also replaces the parallel lock and tasks.
        self.policy(lifecycleReporter=self.reporter())
        self.preview("Installation policy changed", parallel=True)
        self.cli.return_value.update(results=[], waits=[])
        self.preview("Review retired files", parallel=False)
        revision = lock["runtime"]["revision"]
        for rel in ("skills-r" + revision + "/setup-factory/run_summary.py", "factory/revisions/" + revision + ".json",
                    "factory/launchers/" + lock["launchers"] + "/ticket.ts", launcher):
            self.assertTrue((self.root / rel).is_file(), rel)
            self.preview("not in the kit lock", retire=[*old, rel])
        before = {rel: (self.root / rel).read_bytes() for rel in (*lock["files"], str(sync.LOCK))}
        points = set((self.root / ".swamp/kit-backups").iterdir())
        self.preview(retire=list(old))
        self.run_sync()
        now = json.loads((self.root / sync.LOCK).read_text())
        self.assertFalse({"parallelVersion", "launchers", "localOverrides"} & now.keys())
        self.assertNotIn("factory/launchers/", (self.root / "deno.json").read_text())
        self.assertFalse(any((self.root / rel).exists() for rel in old))
        self.assertEqual((self.root / launcher).read_bytes(), kept[launcher], "Earlier launchers stay immutable")
        self.assertIn("scripts/ticket.ts", json.loads((self.root / "deno.json").read_text())["tasks"]["ticket"])
        self.assertIn("integrations/example/report.sh", (self.root / "workflows/workflow-factory-deliver.yaml").read_text())
        # The restore point brings the parallel installation back while the new settings are still in place.
        point, = set((self.root / ".swamp/kit-backups").iterdir()) - points
        self.args.retire, self.args.restore = [], point.name
        self.run_sync()
        self.assertEqual({rel: (self.root / rel).read_bytes() for rel in before}, before)

    def test_retiring_cannot_be_combined_with_a_mode_that_keeps_files(self):
        import sys
        (self.root / ".swamp.yaml").touch()
        for option in (["--parallel"], ["--restore", "0" * 32], ["--cancel-queue", "--pin", "x"]):
            with self.subTest(option), patch.object(sys, "argv", ["sync", str(self.root), "--retire", "scripts/a.ts", *option]), \
                    contextlib.redirect_stderr(io.StringIO()) as said, self.assertRaises(SystemExit):
                sync.main()
            self.assertIn("full installation", said.getvalue())

    def test_active_or_invalid_stays_uninstalled(self):
        self.cli.return_value["results"] = [dict(status="running")]
        with self.assertRaisesRegex(SystemExit, "active"):
            self.run_sync()
        self.cli.return_value.update(results=[], passed=False)
        with self.assertRaisesRegex(SystemExit, "Invalid"):
            self.run_sync()
        self.assertFalse((self.root / "README.md").exists())

    def test_live_update_is_limited_to_files_outside_the_running_workflow(self):
        self.run_sync()
        self.cli.return_value.update(results=[dict(status="running")], waits=[dict(runId="waiting")])
        staged = self.root / "staged"
        staged.write_text("launcher")
        sync.transaction(self.root, {"scripts/ticket.ts": staged, "docs/setup.md": staged})
        self.assertEqual((self.root / "scripts/ticket.ts").read_text(), "launcher")
        for rel in ("scripts/factory.ts", "skills/setup-factory/run_summary.py",
                    "extensions/behaviors/factory_kit.ts", "deno.json", "workflows/delivery.yaml"):
            with self.assertRaisesRegex(SystemExit, "waits"):
                sync.transaction(self.root, {"scripts/ticket.ts": staged, rel: staged})

    def test_maintenance_drains_before_install_and_can_be_cancelled_by_exact_pin(self):
        import sys
        (self.root / ".swamp.yaml").touch()
        self.cli.return_value["waits"] = [dict(runId="legacy")]
        marker = self.root / sync.MAINTENANCE
        def run(action, pin):
            with patch.object(sys, "argv", ["sync", str(self.root), action, "--pin", pin]), \
                    contextlib.redirect_stdout(io.StringIO()):
                sync.main()
        with patch("time.sleep", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            run("--queue", self.args.pin)
        self.assertEqual(json.loads(marker.read_text())["pin"], self.args.pin)
        self.assertFalse((self.root / sync.LOCK).exists())
        with self.assertRaisesRegex(SystemExit, "Another kit revision"):
            run("--cancel-queue", "wrong")
        run("--cancel-queue", self.args.pin)
        self.assertFalse(marker.exists())
        def finish(_):
            self.assertTrue(marker.exists())
            self.cli.return_value["waits"] = []
        with patch("time.sleep", side_effect=finish):
            run("--queue", self.args.pin)
        self.assertFalse(marker.exists())
        self.assertEqual(json.loads((self.root / sync.LOCK).read_text())["pin"], self.args.pin)

    def test_parallel_install_preserves_running_runtime_and_serializes_two_sessions(self):
        import os
        import subprocess
        if self.installed.get("modelsLayout"):
            # The launchers of such a controller already import from extensions/models.
            self.policy(modelsLayout=True)
            self.preview()
        self.run_sync()
        old = (self.root / "workflows/workflow-factory-deliver.yaml").read_bytes()
        # Simulate one earlier installation and a live, unpinned run.
        self.cli.return_value.update(results=[dict(status="running")],waits=[dict(runId="waiting")])
        self.args.parallel=True
        self.args.apply=False
        self.args.pin=None
        output=io.StringIO()
        with self.assertRaisesRegex(SystemExit,"Review changes"),contextlib.redirect_stdout(output):
            sync.sync(self.root,self.args)
        self.args.pin=output.getvalue().splitlines()[0].split()[-1]
        self.args.apply=True
        self.run_sync()
        self.run_sync()
        self.assertEqual(old,(self.root/"workflows/workflow-factory-deliver.yaml").read_bytes())
        lock=json.loads((self.root/sync.LOCK).read_text())
        revision=lock["runtime"]["revision"]
        runtime=sync.check_runtime(self.root,revision)
        self.assertEqual(runtime["workflow"],"factory-deliver-r"+revision)
        self.assertTrue(lock["runtime"]["launchers"])
        self.cli.return_value.update(results=[dict(runId="waiting",status="suspended",
                                    workflowName=runtime["workflow"],workflowId=runtime["id"])])
        sync.require_compatible(self.root)
        (self.root/".swamp.yaml").touch()
        repo=self.root/"src"
        subprocess.run(["git","init","-q",str(repo)],check=True)
        (self.root/"factory-kit.yaml").write_text(json.dumps(dict(schemaVersion=2,project=dict(name="fixture"),
            delivery=dict(defaultLane="guided"),targets=[dict(name="api",kind="backend",repoPath="src",
            stage5Gates=[dict(id="suite",kind="test",command="true")])])))
        stub=self.root/"swamp"
        stub.write_text("""#!/bin/sh
case "$2" in
history) echo '{"results":[]}' ;;
waits) echo '{"waits":[],"unreadableWaits":[]}' ;;
run) cat > "ran-$$"; sleep 0.2 ;;
*) exit 1 ;;
esac
""")
        stub.chmod(0o700)
        def launch(item,path,*locks):
            ticket=self.root/(item+".json")
            ticket.write_text(json.dumps(dict(workItem=item,goal="safe concurrency",ticketBrief="example",
                              outOfScope="Other paths", criteria=["One: when safe, run"],coordination=dict(paths=[path],locks=locks))))
            return subprocess.Popen(["deno","task","factory","deliver","api",ticket.name,"--confirm-spend"],
                cwd=self.root,env=dict(os.environ,PATH=str(self.root)+":"+os.environ["PATH"]),
                text=True,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
        def finish(p):
            _,error=p.communicate(timeout=40)
            return p.returncode,error
        pair=[launch("a","src/api","schema"),launch("b","docs","schema")]
        results=list(map(finish,pair))
        self.assertEqual(sorted(rc for rc,_ in results),[0,1],results)
        self.assertIn("lock schema","".join(error for _,error in results))
        self.assertEqual(len(list(self.root.glob("ran-*"))),1)
        # Shared files are only a warning, whichever session gets the controller lock first.
        results=list(map(finish,[launch("e","lib"),launch("f","lib/handler.ts")]))
        self.assertEqual([rc for rc,_ in results],[0,0],results)
        self.assertEqual("".join(error for _,error in results).count("Overlap with "),1,results)
        self.assertEqual(len(list(self.root.glob("ran-*"))),3)
        code,error=finish(launch("c","unrelated"))
        self.assertEqual(code,0,error)
        # The copied ticket launcher runs the source from the controller, not from beside itself.
        original=(self.root/"factory-kit.yaml").read_text()
        profile=json.loads(original)
        profile["tickets"]=dict(workRoot="work",source="integrations/example/source.sh",options=dict(tracker="example"))
        profile["targets"][0].update(project="EX",ticketOptions=dict(board="api"))
        (self.root/"factory-kit.yaml").write_text(json.dumps(profile))
        source=self.root/"integrations/example/source.sh"
        source.parent.mkdir(parents=True)
        source.write_text("""test "$1" = verify && python3 -c '
import json, sys
request = json.load(sys.stdin)
if request["key"] != "EX-1":
    sys.exit("Refused by {tracker} for {board}".format(**request["context"]))
print(json.dumps(dict(key=request["key"])))
'
""")
        (self.root/"brief.json").write_text(json.dumps(dict(goal="safe concurrency",ticketBrief="example",
                                                            outOfScope="Other paths",criteria=["One: when safe, run"])))
        def check(key):
            done=subprocess.run(["deno","task","ticket",key,"brief.json","--check"],cwd=self.root,capture_output=True,
                                text=True,timeout=40,env=dict(os.environ,PATH=str(self.root)+":"+os.environ["PATH"]))
            return done.returncode,done.stdout+done.stderr
        self.assertIn("factory/launchers/",json.loads((self.root/"deno.json").read_text())["tasks"]["ticket"])
        code,said=check("EX-1")
        self.assertEqual(code,0,said)
        self.assertIn("No delivery started",said)
        code,said=check("EX-2")
        self.assertIn("Refused by example for api",said)
        self.assertEqual((code,len(list(self.root.glob("ran-*")))),(1,4))
        source.unlink()
        self.assertIn("Missing ticket source",check("EX-1")[1])
        (self.root/"factory-kit.yaml").write_text(original)
        marker=self.root/sync.MAINTENANCE
        marker.write_text('{"pin":"next"}')
        self.assertIn("maintenance reserved",finish(launch("d","different"))[1])
        self.assertEqual(len(list(self.root.glob("ran-*"))),4)
        # A changed archived module must never be reused by a suspended delivery.
        (self.root/runtime["skills"]/"formal-model/budget.py").write_text("changed")
        with self.assertRaisesRegex(SystemExit,"Modified pinned"):
            sync.require_compatible(self.root)

    def test_site_settings_preserve_local_files_and_pin_rendered_changes(self):
        policy = self.root / sync.POLICY
        policy.parent.mkdir()
        policy.write_text(json.dumps(dict(modelsLayout=True, localNames=True, guidedDefault=not self.installed.get("guidedDefault"),
            projectReadme=True, extraReadOnlyDirs=["/srv/specs"],
            deliveryInserts={"preflight": "      - name: report-ticket"})))
        (self.root / "README.md").write_text("Local")
        with self.assertRaisesRegex(SystemExit, "pin"):
            self.run_sync()
        with tempfile.TemporaryDirectory() as tmp:
            files, meta = sync.render(self.root, Path(tmp))
            self.args.pin = meta["pin"]
        self.run_sync()
        lock = (self.root / sync.LOCK).read_bytes()
        self.run_sync()
        self.assertEqual(lock, (self.root / sync.LOCK).read_bytes())
        self.assertEqual((self.root / "README.md").read_text(), "Local")
        self.assertTrue((self.root / "extensions/models/factory_kit.ts").is_file())
        self.assertFalse((self.root / "extensions/behaviors").exists())
        text = (self.root / "workflows/workflow-factory-deliver.yaml").read_text()
        for expected in ("name: factory-deliver", "default: guided", "report-ticket", "/srv/specs"):
            self.assertIn(expected, text)
        policy.write_text('{"unknown": true}')
        with self.assertRaisesRegex(SystemExit, "Invalid kit-local"):
            self.run_sync()

    def test_local_change_pin_and_redirect(self):
        self.run_sync()
        (self.root / "README.md").write_text("local")
        with self.assertRaisesRegex(SystemExit, "local edits"):
            self.run_sync()
        self.args.pin = "wrong"
        with self.assertRaisesRegex(SystemExit, "pin"):
            self.run_sync()
        with self.assertRaisesRegex(SystemExit, "redirected"):
            sync.safe(self.root, "../outside")



class DeliverTests(unittest.TestCase):
    """Run the whole `factory deliver` command. Unit tests call its checks, so they cannot tell if it stops using them."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        (self.root / ".swamp").mkdir()
        (self.root / ".swamp.yaml").touch()
        # A launcher from a parallel installation only accepts its own pinned skills folder.
        for name in {"skills", *(path.name for path in sync.KIT.glob("skills-r*"))}:
            (self.root / name / "formal-model").mkdir(parents=True)
            (self.root / name / "formal-model/budget.py").touch()
        subprocess.run(["git", "init", "-q", str(self.root / "src")], check=True)
        self.plan = self.root / "rollout.yaml"
        self.plan.write_text(json.dumps(dict(name="sample", targets=dict(api=dict(repoPath="src")),
                                             nodes=[dict(id="first", target="api", ticketRef="EX-1")])))
        self.calls = self.root / "calls"
        stub = self.root / "bin/swamp"
        stub.parent.mkdir()
        stub.write_text("""#!/bin/sh
echo "$1 $2" >> calls
case "$2" in
history) echo '{"results":[]}' ;;
waits) echo '{"waits":[],"unreadableWaits":[]}' ;;
run) cat > payload.json ;;
*) exit 1 ;;
esac
""")
        stub.chmod(0o700)

    def deliver(self, lane, item, target=None, **profile):
        """Exit code, error text and every call that reached swamp."""
        (self.root / "factory-kit.yaml").write_text(json.dumps(dict(
            schemaVersion=2, project=dict(name="example"), delivery=dict(defaultLane="guided"),
            targets=[dict(name="api", kind="backend", repoPath="src", project="EX",
                          stage5Gates=[dict(id="suite", kind="test", command="true")], **(target or {}))], **profile)))
        ticket = dict(workItem=item, lane=lane, goal="Add a loan reminder", ticketBrief="Example",
                      outOfScope="Fines", criteria=["Reminder: when a loan is due, send one email"])
        if item.startswith("ex-"):
            ticket["issueKey"] = item.upper()
        (self.root / "ticket.json").write_text(json.dumps(ticket))
        self.calls.unlink(missing_ok=True)
        # The installed task, with its own permissions.
        *command, script = shlex.split(json.loads((sync.KIT / "deno.json").read_text())["tasks"]["factory"])
        done = subprocess.run([*command, str(sync.KIT / script), "deliver", "api", "ticket.json", "--confirm-spend"],
                              cwd=self.root, capture_output=True, text=True, timeout=60,
                              env=dict(os.environ, NO_COLOR="1", PATH=str(self.root / "bin") + os.pathsep + os.environ["PATH"]))
        return done.returncode, done.stderr, self.calls.read_text().splitlines() if self.calls.exists() else []

    @unittest.skipIf(os.name == "nt", "The stub swamp is a shell script, which Windows cannot start as a program")
    def test_deliver_starts_nothing_that_belongs_to_the_ticket_launcher(self):
        rollout = dict(rollout=dict(manifest="rollout.yaml", resolveBranches=True))
        # This case does start, which shows that the stub records its calls.
        code, said, calls = self.deliver("design-only", "fix-readme", **rollout)
        self.assertEqual((code, calls.count("workflow run")), (0, 1), said)
        payload = json.loads((self.root / "payload.json").read_text())
        self.assertEqual((payload["workItem"], payload["lane"]), ("fix-readme", "design-only"))

        def refused(reason, lane, item, **options):
            with self.subTest(reason=reason, lane=lane, item=item):
                code, said, calls = self.deliver(lane, item, **options)
                self.assertIn(reason, said)
                self.assertEqual((code, calls), (1, []), said)
        refused("Rollout branches need a ticket key", "guided", "fix-readme", **rollout)
        for lane in ("design-only", "guided"):
            refused("This ticket is in the rollout. Launch it with scripts/ticket.ts", lane, "ex-1", **rollout)
            for item in ("fix-readme", "ex-2"):
                refused("This target has a ticket source. Launch it with scripts/ticket.ts", lane, item,
                        target=dict(ticketOptions=dict(board="api")),
                        tickets=dict(workRoot="work", source="integrations/example/source.sh"))
        self.plan.unlink()
        for lane in ("design-only", "guided"):
            for item in ("fix-readme", "ex-1"):
                refused("Missing rollout file rollout.yaml", lane, item, **rollout)


class SummaryTests(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location(
            "run_summary", Path(__file__).resolve().parents[1] / "skills/setup-factory/run_summary.py")
        self.summary = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.summary)
        self.job = dict(name="build", status="failed", completedAt="2024-01-01T10:00:00.000Z",
                        steps=[dict(name="build", status="failed")])
        self.history = dict(id="example", status="failed", startedAt="2024-01-01T09:00:00.000Z",
                            inputs=dict(issueKey="EX-123", workItem="ex-123", criteria=["verified"]), jobs=[self.job])
        self.records = [dict(call="run-1", content=dict(usage=dict(
            model="claude-test", inputTokens=80, costUsd=6.654326)))]

    def summarise(self, **missing):
        def cli(*args):
            if args[0] == "workflow":
                return self.history
            return dict(dict(total=len(self.records), limited=False, results=self.records), **missing)
        # No telemetry database and no prices, wherever the tests run.
        with patch.object(self.summary, "swamp", side_effect=cli), patch.object(Path, "is_file", return_value=False), \
                patch.object(self.summary, "projection", return_value=None):
            return self.summary.summarise("example")

    def succeed(self, sha="a" * 40):
        self.job.update(status="succeeded", steps=[dict(name="require-pr-evidence", status="succeeded")])
        state = dict(state="pr-ready", prReady=True, verifiedSha=sha, prHeadSha=sha)
        review = dict(reviewedSha=sha, needsRepair=False, verdict="approve", score=9)
        self.records.extend([dict(call="outcome-state-ex-123", content=state),
                             dict(call="gemini-ex-123-outcome-verifier", behavior="factory", version=1, content=review)])
        return state, review

    def test_output_has_the_documented_shape(self):
        data = self.summarise()
        self.assertEqual(json.loads(json.dumps(data)), data)
        self.assertEqual(list(data), ["version", "run", "outcome", "branch", "verifiedSha", "jobs", "review",
                                      "usage", "summary"])
        self.assertEqual(data["run"], dict(id="example", status="failed", startedAt="2024-01-01T09:00:00.000Z",
                                           completedAt=None, inputs=self.history["inputs"]))
        self.assertEqual((data["version"], data["outcome"], data["branch"]), (1, "failed", "factory/ex-123"))
        self.assertEqual(data["jobs"], [dict(name="build", status="failed", completedAt="2024-01-01T10:00:00.000Z")])
        self.assertEqual((data["verifiedSha"], data["review"]), (None, None))
        self.assertEqual(data["usage"], dict(projection=None, byModel={"claude-test": dict(
            calls=1, priced=1, inputTokens=80, outputTokens=0, cacheReadTokens=0, cacheWriteTokens=0, costUsd=6.654326)}))

    def test_success_requires_matching_evidence(self):
        state, review = self.succeed()
        self.history.update(status="running")
        state["prHeadSha"] = "b" * 40
        data = self.summarise()
        self.assertEqual((data["outcome"], data["verifiedSha"], data["review"]["approved"]), ("failed", None, False))
        state["prHeadSha"] = state["verifiedSha"]
        data = self.summarise()
        self.assertEqual((data["outcome"], data["verifiedSha"]), ("succeeded", "a" * 40))
        self.assertEqual(data["review"], dict(approved=True, score=9, sha="a" * 40))
        self.assertIn("Outcome verifier approved (9/10).", data["summary"])
        # An approval of another commit, or one that still asks for repairs, proves nothing.
        for change in (dict(reviewedSha="c" * 40), dict(needsRepair=True), dict(verdict="revise")):
            with patch.dict(review, change):
                data = self.summarise()
                self.assertEqual((data["outcome"], data["review"]),
                                 ("succeeded", dict(approved=False, score=9, sha=review["reviewedSha"])))
                self.assertNotIn("Outcome verifier approved", data["summary"])
        self.job["steps"][0]["status"] = "failed"
        self.job["status"] = "failed"
        self.assertEqual(self.summarise()["outcome"], "failed")

    def test_usage_counts_review_versions_once_and_keeps_reported_cost(self):
        review = dict(call="gemini-ex-123-outcome-verifier", behavior="factory", version=1,
                      content=dict(model="gemini-fixture", inputTokens=60, outputTokens=10))
        self.records.extend([review, review, dict(review, version=2),
                             dict(call="run-security", content=dict(usage=dict(
                                 model="gpt-fixture", costUsd=0, inputTokens=200, outputTokens=10)))])
        data = self.summarise()
        models = data["usage"]["byModel"]
        self.assertEqual({name: (row["calls"], row["priced"], row["inputTokens"]) for name, row in models.items()},
                         {"claude-test": (1, 1, 80), "gemini-fixture": (2, 0, 120), "gpt-fixture": (1, 1, 200)})
        self.assertEqual(models["claude-test"]["costUsd"], 6.654326)
        self.assertIn("| gemini-fixture | 2 | 120 | 20 | 0 | 0 | — | — | 0/2 |", data["summary"])
        self.assertIn("$0.00 | — | 1/1", data["summary"])

    def test_estimates_stay_apart_from_reported_cost(self):
        self.records.append(dict(call="run-2", content=dict(usage=dict(
            model="gpt-fixture", inputTokens=200, outputTokens=10))))
        # Every count is different, so that none can stand in for another.
        cost = dict(calls=5, reportedUsd=6.65, estimatedUsd=1.5, equivalentUsd=8.15, covered=3, unpriced=2,
                    qualified=1, supervisorTurns=0, supervisorUsd=None)
        ticket = dict(cost, calls=11, covered=4, unpriced=7, qualified=6, supervisorTurns=8, supervisorUsd=0.25)
        prices = dict(status="disabled", catalogue="2024-01-01", run=cost, ticket=ticket,
                      models={"gpt-fixture": dict(estimatedUsd=1.5, covered=1)})
        with patch.object(self.summary, "swamp", side_effect=lambda *args: self.history if args[0] == "workflow" else dict(
                total=2, limited=False, results=self.records)), patch.object(Path, "is_file", return_value=False), \
                patch.object(self.summary, "projection", return_value=prices) as projection:
            data = self.summary.summarise("example")
        self.assertEqual(len(projection.call_args.args[0]), 2)
        self.assertEqual(data["usage"]["projection"], prices)
        self.assertEqual(data["usage"]["byModel"]["gpt-fixture"]["priced"], 0)
        self.assertIn("| gpt-fixture | 1 | 200 | 10 | 0 | 0 | — | $1.50 | 1/1 |", data["summary"])
        amounts = " · $6.65 reported · $1.50 added estimates · $8.15 API equivalent · "
        self.assertIn("This workflow" + amounts + "3/5 priced · 2 unknown · 1 qualified estimates. "
                      "Includes 0 linked supervisor turns (—).\n", data["summary"])
        self.assertIn("Ticket including locally synced attempts" + amounts + "4/11 priced · 7 unknown · "
                      "6 qualified estimates. Includes 8 linked supervisor turns ($0.25).\n", data["summary"])

    def test_unfinished_and_cancelled_deliveries(self):
        for status in ("suspended", "waiting", "paused"):
            self.history.update(status=status)
            self.assertIsNone(self.summarise()["outcome"])
        self.assertIn("It has not finished.", self.summarise()["summary"])
        self.history.update(status="cancelled")
        self.assertEqual(self.summarise()["outcome"], "cancelled")
        self.history.update(status="running")
        self.assertEqual(self.summarise()["outcome"], "failed")
        self.job["steps"][0]["error"] = "cancelled"
        self.assertEqual(self.summarise()["outcome"], "cancelled")
        self.job.update(status="running", steps=[])
        del self.job["completedAt"]
        data = self.summarise()
        self.assertEqual((data["outcome"], data["jobs"]), (None, [dict(name="build", status="running", completedAt=None)]))

    def test_a_design_only_run_succeeds_once_its_note_is_saved(self):
        self.history["inputs"]["lane"] = "design-only"
        saved = dict(name="save-design-note", status="succeeded")
        later = dict(name="final-verification", status="skipped", steps=[dict(name="require-pr-evidence", status="skipped")])
        self.history.update(status="running", jobs=[self.job, later, dict(name="lifecycle-report", status="running")])
        self.job.update(status="succeeded", steps=[saved])
        data = self.summarise()
        self.assertEqual((data["outcome"], data["verifiedSha"], data["review"]), ("succeeded", None, None))
        self.assertNotIn("It has not finished.", data["summary"])
        self.history["status"] = "succeeded"
        self.assertEqual(self.summarise()["outcome"], "succeeded")
        saved["status"] = self.job["status"] = "failed"
        self.assertEqual(self.summarise()["outcome"], "failed")
        # The same steps in a delivery that should have opened a pull request prove nothing.
        saved["status"] = self.job["status"] = "succeeded"
        self.history["inputs"]["lane"] = "guided"
        self.assertEqual(self.summarise()["outcome"], "failed")

    def test_only_an_unfinished_run_has_no_outcome(self):
        import itertools
        ended, waiting = ("succeeded", "failed", "skipped"), ("pending", "running", "waiting", "waiting_signal", "suspended")
        seen = set()
        for lane, status, first, second, reporter, evidence in itertools.product(
                ("design-only", "guided"), ("succeeded", "failed", "cancelled", "running", "suspended", "pending"),
                (*ended, "cancelled", *waiting), (*ended, *waiting), (None, "pending", "running", "failed"), ended):
            jobs = [dict(name="design-and-build", status=first), dict(name="final-verification", status=second, steps=[
                dict(name="require-pr-evidence", status=evidence)])]
            if reporter:
                jobs.append(dict(name="lifecycle-report", status=reporter))
            result, sha = self.summary.outcome(dict(status=status, inputs=dict(lane=lane), jobs=jobs), {}, "ex-123")
            finished = status in ended or status == "running" and first in ended and second in ended
            cancelled = "cancelled" in (status, first)
            self.assertEqual(result is None, not finished and not cancelled, (lane, jobs, status))
            self.assertIsNone(sha)
            seen.add(result)
        self.assertEqual(seen, {None, "failed", "cancelled"})

    def test_the_reporting_job_is_not_part_of_the_delivery(self):
        before = self.summarise()
        self.history["jobs"].append(dict(name="lifecycle-report", status="cancelled", completedAt="2024-01-01T11:00:00.000Z",
                                         steps=[dict(name="report-finish", status="cancelled")]))
        self.assertEqual(self.summarise(), before)
        self.history["jobs"].append(dict(name="repair", status="succeeded", completedAt="2024-01-01T10:30:00+00:00", steps=[]))
        self.history["jobs"].append(dict(name="pr-writeup", status="skipped", completedAt="2024-01-01T12:00:00.000Z"))
        # Swamp's own names, statuses and times, with skipped jobs included.
        self.assertEqual([tuple(j.values()) for j in self.summarise()["jobs"]], [
            ("build", "failed", "2024-01-01T10:00:00.000Z"), ("repair", "succeeded", "2024-01-01T10:30:00+00:00"),
            ("pr-writeup", "skipped", "2024-01-01T12:00:00.000Z")])

    def test_incomplete_or_mismatched_evidence_is_refused(self):
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            self.summarise(limited=True)
        with self.assertRaisesRegex(ValueError, "Incomplete"):
            self.summarise(total=5)
        self.history["id"] = "another"
        with self.assertRaisesRegex(ValueError, "mismatch"):
            self.summarise()
        with self.assertRaisesRegex(ValueError, "Invalid run ID"):
            self.summary.summarise("example; true")

    def test_diagnostic_redacts_payload(self):
        result = self.summary.subprocess.CompletedProcess([], 1, "private ticket text", "HTTP 503 PRIVATE")
        with patch.object(self.summary.subprocess, "run", return_value=result):
            with self.assertRaisesRegex(ValueError, r"workflow history exited 1 \(HTTP 503\)$") as error:
                self.summary.swamp("workflow", "history", "get", "example")
            self.assertNotIn("private", str(error.exception).lower())

    def test_shared_cost_reader_matches_adjacent_extension(self):
        kit = Path(__file__).resolve().parents[1]
        relative = Path("sdlc-telemetry/extensions/behaviors/_lib")
        lib = kit.parent / relative
        if not lib.is_dir():
            lib = kit.parent / "swamp-extensions" / relative
        if not lib.is_dir():
            self.skipTest("Standalone checkout")
        for name in ("accounting.ts", "price_reader.ts"):
            self.assertEqual((kit/"skills/setup-factory"/name).read_bytes(),(lib/name).read_bytes())


if __name__ == "__main__":
    unittest.main()
