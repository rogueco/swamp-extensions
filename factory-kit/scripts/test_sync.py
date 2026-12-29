import argparse
import contextlib
import importlib.util
import io
import json
from pathlib import Path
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

    def test_reporting_is_opt_in_and_uses_kit_owned_hooks(self):
        policy = self.root / sync.POLICY
        policy.parent.mkdir()
        with tempfile.TemporaryDirectory() as tmp:
            def render():
                files, lock = sync.render(self.root, Path(tmp))
                return files["workflows/workflow-factory-deliver.yaml"].read_text()
            if self.installed.get("squeezeReporting"):
                self.assertEqual(render().count("name: hub-finish"), 1)
            else:
                self.assertNotIn("name: hub-finish", render())
                policy.write_text(json.dumps(dict(squeezeReporting=True)))
            workflow = render()
            self.assertEqual(workflow.count("bash skills/setup-factory/hub-report-run.sh"), 2)
            self.assertIn("name: hub-begin", workflow)
            self.assertIn("name: hub-finish", workflow)
            for name in ("hub-begin", "hub-finish"):
                step=workflow.split("      - name: "+name+"\n",1)[1].split("\n      - name:",1)[0]
                self.assertIn("\n        allowFailure: true",step)
            policy.write_text(json.dumps(dict(squeezeReporting=True,deliveryInserts={"jobs":"duplicate"})))
            with self.assertRaisesRegex(SystemExit, "Reconcile"):
                render()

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
        sync.transaction(self.root, {"scripts/squeeze.ts": staged, "docs/setup.md": staged})
        self.assertEqual((self.root / "scripts/squeeze.ts").read_text(), "launcher")
        for rel in ("scripts/factory.ts", "skills/setup-factory/hub_report.py",
                    "extensions/behaviors/factory_kit.ts", "deno.json", "workflows/delivery.yaml"):
            with self.assertRaisesRegex(SystemExit, "waits"):
                sync.transaction(self.root, {"scripts/squeeze.ts": staged, rel: staged})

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



class ReportingTests(unittest.TestCase):
    def setUp(self):
        spec = importlib.util.spec_from_file_location(
            "hub_report", Path(__file__).resolve().parents[1] / "skills/setup-factory/hub_report.py")
        self.hub = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(self.hub)
        self.base = "factory-deliver-example"
        self.history = dict(id="example", status="failed", startedAt="2024-01-01T09:00:00.000Z",
                            inputs=dict(issueKey="EX-1", workItem="ex-1", hubProject="example",
                                        hubWorkflow="example-build", criteria=["verified"]),
                            jobs=[dict(name="build", status="failed", completedAt="2024-01-01T10:00:00.000Z",
                                       steps=[dict(name="build", status="failed")])])
        self.row = dict(runId=self.base, status="failed", issueKey="EX-1", workflow="example-build",
                        kind="build", usage=dict(cost_usd=4.123456, input_tokens=60),
                        receipt=dict(state="failed"), finishedAt="2024-01-01T09:30:00.000Z")
        self.ledger = [self.row]
        self.records = [dict(call="run-1", content=dict(usage=dict(
            model="claude-test", inputTokens=80, costUsd=6.654326)))]
        self.sent = []

    def run_report(self, action="auto"):
        def cli(*args, payload=None):
            if args[0]=="workflow":
                return self.history
            if args[0]=="data":
                rows = self.ledger if "modelName" in args[2] else self.records
                return dict(total=len(rows), limited=False, results=rows)
            self.sent.append((args[3],payload))
            state = self.hub.FINAL.get(payload.get("result"),"running")
            return dict(status="succeeded",dataArtifacts=[dict(attributes=self.row),dict(
                attributes=dict(operation="report",value=dict(run=dict(state=state),unmatched_outcomes=["missing"])))])
        with patch.object(self.hub,"swamp",side_effect=cli), patch.object(Path,"exists",return_value=False), \
                patch.dict(self.hub.os.environ,HUB_DRY_RUN="0"), contextlib.redirect_stdout(io.StringIO()) as buf:
            self.hub.report("example","example","EX-1","ex-1",action,"example-build")
        return [json.loads(line) for line in buf.getvalue().splitlines()]

    def test_resume_after_failure_and_repeat_finish(self):
        self.assertEqual(self.run_report("begin"),[])
        receipt = self.run_report()
        self.assertEqual([s[0] for s in self.sent],["reportHandStarted","finish"])
        payload = self.sent[-1][1]
        self.assertEqual(payload["runId"],self.base+"-r2")
        self.assertEqual((payload["costUsd"],payload["inputTokens"]),(2.53087,20))
        self.assertEqual(receipt[-1],dict(hubRun=self.base+"-r2",status="failed",unmatchedCount=1))
        self.ledger.append(dict(self.row,runId=self.base+"-r2",usage=dict(cost_usd=2.53087,input_tokens=20),
                                finishedAt="2024-01-01T10:01:00.000Z"))
        self.run_report()
        self.assertEqual(len(self.sent),3)
        self.assertEqual(self.sent[-1],("finish",payload))
        self.records[0]["content"]["usage"]["costUsd"]=8
        self.run_report()
        self.assertEqual(self.sent[-1][1]["costUsd"],3.876544)
        self.assertEqual(self.sent[-1][1]["runId"],self.base+"-r2")

    def test_fail_resume_success_requires_matching_evidence(self):
        job=self.history["jobs"][0]
        job.update(status="succeeded",steps=[dict(name="require-pr-evidence",status="succeeded")])
        self.history.update(status="running")
        sha="a"*40
        state=dict(state="pr-ready",prReady=True,verifiedSha=sha,prHeadSha="b"*40)
        self.records.extend([dict(call="outcome-state-ex-1",content=state),
                             dict(call="gemini-ex-1-outcome-verifier",behavior="factory",version=1,content=dict(
                                 reviewedSha=sha,needsRepair=False,verdict="approve",score=9))])
        self.assertEqual(self.run_report()[-1]["status"],"failed")
        state["prHeadSha"]=sha
        self.assertEqual(self.run_report()[-1]["status"],"ready")
        self.assertEqual(self.sent[-1][1]["outcomesMet"],["verified"])
        self.assertEqual(self.sent[-1][1]["costUsd"],2.53087)

    def test_usage_counts_review_versions_once_and_preserves_reported_cost(self):
        review = dict(call="gemini-ex-1-outcome-verifier",behavior="factory",version=1,
                      content=dict(model="gemini-fixture",inputTokens=60,outputTokens=10))
        self.records.extend([review,review,dict(review,version=2),
                             dict(call="run-security",content=dict(usage=dict(
                                 model="gpt-fixture",costUsd=0,inputTokens=200,outputTokens=10)))])
        self.run_report()
        payload=self.sent[-1][1]
        self.assertIn("| gemini-fixture | 2 | 120 | 20 |",payload["summary"])
        self.assertIn("2/4 priced",payload["summary"])
        self.assertIn("$0.00 | — | 1/1",payload["summary"])
        self.assertEqual(payload["costUsd"],2.53087)
        self.assertEqual(payload["inputTokens"],20)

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

    def test_cancel_and_suspend(self):
        self.history.update(status="suspended")
        self.assertEqual(self.run_report(),[])
        self.history.update(status="cancelled")
        self.assertEqual(self.run_report()[-1]["status"],"cancelled")
        self.history.update(status="running")
        self.history["jobs"][0]["steps"][0]["error"]="cancelled"
        self.assertEqual(self.run_report()[-1]["status"],"cancelled")

    def test_running_ref_pending_finish_and_missing_usage(self):
        self.row.update(status="running",receipt=dict(state="running"),report=dict(status="failed"))
        self.run_report()
        self.assertEqual([s[0] for s in self.sent],["finish"])
        self.row.update(report=dict(status="cancelled"))
        with self.assertRaisesRegex(ValueError,"pending"):
            self.run_report()
        self.row.update(status="failed",receipt=dict(state="failed"),report=dict(status="failed"))
        self.records=[]
        with self.assertRaisesRegex(ValueError,"below acknowledged"):
            self.run_report()
        self.assertEqual(len(self.sent),1)

    def test_diagnostic_redacts_payload(self):
        result = self.hub.subprocess.CompletedProcess([],1,"private ticket text",
            "This run is final; its result cannot change. PRIVATE")
        with patch.object(self.hub.subprocess,"run",return_value=result):
            with self.assertRaisesRegex(ValueError,"This run is final") as exc:
                self.hub.swamp("behavior","run","reporter","finish",payload={"runId":"ref"})
            self.assertNotIn("private",str(exc.exception).lower())


if __name__ == "__main__":
    unittest.main()
