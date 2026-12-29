import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import analysis
import discover


class StaticChecks(unittest.TestCase):
    def test_typed_lint_bounds_each_compiler_process(self):
        paths = [f"src/view{i}.ts" for i in range(101)]
        with patch.object(analysis, "run") as run:
            run.return_value.stdout = "[]"
            self.assertEqual(analysis.run_check("eslint", {}, self.repo, paths, self.repo), [])
            batches = [json.loads(c.kwargs["data"]) for c in run.call_args_list]
            self.assertEqual([len(batch) for batch in batches], [48, 48, 5])
            self.assertEqual(sum(batches, []), paths)

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = Path(tmp.name).resolve()

    def write(self, name, text):
        path = self.repo / name
        path.parent.mkdir(exist_ok=True, parents=True)
        path.write_text(text)
        return path

    def test_scanner_rejects_missing_tampered_or_untrusted_installations(self):
        helper = Path(__file__).resolve().parents[1] / "setup-factory/betterleaks.py"
        cwd = self.repo / "empty"
        cwd.mkdir()

        def run(*args):
            return subprocess.run(
                [sys.executable, "-I", str(helper), *args],
                env={"HOME": str(self.repo), "PATH": str(self.repo / "empty")},
                cwd=cwd, capture_output=True, text=True, timeout=10,
            )

        self.assertEqual(json.loads(run().stdout)["status"], "missing")
        self.assertEqual(run("--scan").returncode, 2)
        archive = self.write("wrong.tar.gz", "untrusted")
        self.assertIn("archive checksum", run("--install", "--archive", str(archive)).stderr)
        fake = self.write(".local/bin/betterleaks", "#!/bin/sh\nexit 0\n")
        fake.chmod(0o755)
        self.assertEqual(json.loads(run().stdout)["status"], "mismatch")
        self.assertEqual(run("--scan").returncode, 2)
        self.assertIn("Refusing to overwrite", run("--install", "--archive", str(archive)).stderr)
        self.assertEqual(fake.read_text(), "#!/bin/sh\nexit 0\n")

    def test_mixed_repository_and_existing_tools(self):
        self.write("go.mod", "module example.com/app")
        self.write(
            ".github/workflows/api.yml", "run: go vet ./...\n# golangci-lint run"
        )
        self.write(
            "web/admin/package.json",
            json.dumps(
                {
                    "dependencies": {"vue": "3", "eslint": "10"},
                    "scripts": {
                        "test": "touch NEVER",
                        "build": "vue-tsc && vite build",
                    },
                }
            ),
        )
        self.write("web/admin/src/View.vue", "")
        self.write("vendor/demo/package.json", "{}")
        self.write("web/admin/node_modules/fake/Package.swift", "")
        self.write("ios/App.xcodeproj/project.pbxproj", "")
        self.write("ios/.swiftlint.yml", "")
        with patch("subprocess.run", side_effect=AssertionError):
            data = discover.discover(self.repo)
            self.assertEqual(data, discover.discover(self.repo))
        go, swift, vue = data["scopes"]
        self.assertEqual([s["stack"] for s in data["scopes"]], ["go", "swift", "vue"])
        self.assertIn("vet", go["ciReferences"])
        self.assertIn("golangci", go["recommend"])
        self.assertIn("swiftlint", swift["evidence"])
        self.assertIn("types", vue["evidence"])
        self.assertIn("script:test", vue["verifyWiring"])
        self.assertEqual(vue["root"], "web/admin")
        self.assertFalse((self.repo / "NEVER").exists())
        analysis.validate(data["proposal"])
        for scope in data["proposal"]["scopes"]:
            self.assertEqual(set(scope["checks"].values()), {"observe"})

    def test_symlinks_and_invalid_manifests(self):
        (self.repo / "package.json").symlink_to("/etc/hosts")
        self.write("web/package.json", "bad")
        d = discover.discover(self.repo)
        self.assertTrue(d["warnings"])
        self.assertEqual(d["scopes"], [])
        with self.assertRaises(ValueError):
            analysis.resolve(self.repo, "package.json")

    def test_invalid_policy(self):
        for root, checks in [
            ("../outside", {"domain": "block"}),
            (".", {"arbitrary": "block"}),
            (".", {"eslint": "bad"}),
        ]:
            with self.assertRaises(ValueError):
                analysis.validate(
                    {"version": 1, "scopes": [dict(root=root, checks=checks)]}
                )

    def test_new_lines_only_and_legacy_baseline(self):
        def git(*args):
            return subprocess.check_output(
                [
                    "git",
                    "-c",
                    "user.name=User",
                    "-c",
                    "user.email=test@example.org",
                    "-c",
                    "commit.gpgsign=false",
                    *args,
                ],
                cwd=self.repo,
                text=True,
            ).strip()

        git("init", "-q")
        name = "Tests/One file.swift"
        self.write(name, "Task.sleep()\n")
        git("add", ".")
        git("commit", "-qm", "before")
        base = git("rev-parse", "HEAD")
        self.write(name, "Task.sleep()\nTask.sleep()\n")
        git("commit", "-qam", "after")
        head = git("rev-parse", "HEAD")
        plan = {
            "version": 1,
            "sharedApi": [],
            "scopes": [dict(root=".", checks={"swift-policy": "block"})],
        }

        def scan(phase):
            return analysis.scan(self.repo, plan, phase, base, head, self.repo)[0]

        baseline = scan("baseline")
        self.assertEqual(baseline["blocked"], 0)
        self.assertEqual(baseline["rules"][0]["count"], 2)
        self.assertEqual(scan("pre-review")["blocked"], 1)
        plan["scopes"][0]["checks"]["swift-policy"] = "advise"
        self.assertEqual(scan("final")["blocked"], 0)
        with patch.object(analysis, "run_check", side_effect=FileNotFoundError()):
            self.assertEqual(scan("final")["status"], "unavailable")
            self.assertEqual(scan("final")["blocked"], 0)
            plan["scopes"][0]["checks"]["swift-policy"] = "block"
            self.assertEqual(scan("final")["blocked"], 1)
        self.assertEqual(git("status", "--porcelain"), "")

    def test_shared_api_names_come_from_the_profile(self):
        paths = ["ScreenList.swift", "Network.swift", "JobQueue.swift"]
        for path in paths:
            self.write(path, "let api = Network.shared // Network.shared\n// Network.shared\nTask.sleep()\nStore.main\n")

        def rows(*shared):
            return analysis.run_check("swift-policy", {}, self.repo, paths, self.repo, shared)

        screen = {"filePrefix": "Screen", "access": "Network.shared"}
        job = {"filePrefix": "Job", "access": "Store.main"}
        self.assertEqual(rows(), [])
        self.assertEqual(rows(screen), [("ScreenList.swift", 1, "shared-api")])
        self.assertEqual(rows(screen, job, job), [("ScreenList.swift", 1, "shared-api"), ("JobQueue.swift", 4, "shared-api")])
        plan = {"version": 1, "scopes": [dict(root=".", checks={"swift-policy": "advise"})]}
        for shared in ([], [screen], [screen, job]):
            analysis.validate(dict(plan, sharedApi=shared))
        for shared in (False, {}, screen, "Screen", ["Screen"], [{}], [dict(screen, access=" ")],
                       [dict(screen, files="x")], [screen, {"access": "Network.shared"}]):
            with self.subTest(shared), self.assertRaisesRegex(ValueError, "Expected sharedApi"):
                analysis.validate(dict(plan, sharedApi=shared))
        for shared in ([], [screen]):
            with self.assertRaisesRegex(ValueError, "Expected sharedApi"):
                analysis.validate(dict(plan, sharedApi=shared, scopes=[dict(root=".", checks={"swiftlint": "advise"})]))

    def test_a_profile_without_the_shared_api_names_stops_with_a_clear_message(self):
        subprocess.run(["git", "init", "-q", str(self.repo)], check=True)
        scopes = [dict(root=".", checks={"swiftlint": "advise"}), dict(root="app", checks={"swift-policy": "observe"})]
        for missing in ({}, {"sharedApi": None}):
            profile = self.write("example.json", json.dumps(dict(version=1, scopes=scopes, **missing)))
            for phase, code in (("baseline", 2), ("pre-review", 1), ("final", 1)):
                with self.subTest(phase=phase, missing=missing):
                    run = subprocess.run(
                        [sys.executable, "-B", analysis.__file__, str(profile), "--phase", phase],
                        cwd=self.repo, capture_output=True, text=True)
                    said = run.stderr if phase == "baseline" else run.stdout
                    self.assertEqual(run.returncode, code)
                    self.assertRegex(said, r'^block example\.json: swift-policy needs "sharedApi" beside "version"')
                    self.assertRegex(said, "List each filePrefix and access .* or use an empty list to turn that rule off")
                    self.assertNotIn("Traceback", run.stderr)


if __name__ == "__main__":
    unittest.main()
