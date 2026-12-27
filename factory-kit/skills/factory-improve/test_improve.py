"""All fixtures are synthetic. No credentials, models or external services required."""
from contextlib import contextmanager
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import advisor
import checks
import evidence
import improve as im


def stamp(day):
    return f"2026-12-{day:02}T12:00:00.000Z"


def ticket(i, day=1, hit=True):
    return dict(ticket=f"private-{i}", topics=["account-boundary"], ops=[], reviews=1, priced=0,
                end=stamp(day), done=True, gates=["missing-formal"] if hit else [], code=None,
                seconds=20, activeSeconds=300, reviewRecords=1, gateRecords=1, cost=0)


@contextmanager
def scratch():
    old = Path.cwd()
    with tempfile.TemporaryDirectory() as tmp:
        try:
            os.chdir(tmp)
            yield Path(tmp)
        finally:
            os.chdir(old)


class Improvement(unittest.TestCase):
    def setUp(self):
        self.cfg = dict(projects=[dict(name="example", root=".")])
        self.state = {"projects": {}}
        self.rows = {str(i): ticket(i) for i in range(3)}

    def run_at(self, day, mode="scheduled"):
        with patch.object(evidence, "collect", return_value=self.rows):
            return im.run(self.cfg, self.state, stamp(day), mode)

    def test_receipts_and_findings(self):
        self.assertFalse(list(evidence.findings("All checks passed, no stale user data.")))
        self.assertIn("state-ordering", list(evidence.findings("| DDD-2 | high | stale response |")))
        self.assertFalse(list(evidence.findings("High: 0 stale data")))
        self.assertEqual(evidence.gate_facts({"failedGates": [{"kind": "test", "reason": "Exit 1"}]}),
                         ["test-failed"])

    def test_fixtures(self):
        for k in checks.CATALOG:
            self.assertEqual(len(checks.fixtures([k])), 2)
        self.assertEqual(len(checks.fixtures(["lint-bypass", "test-delay"])), 3)
        with self.assertRaises(ValueError):
            checks.fixtures(["shell-command"])
        self.assertEqual(checks.replay(["test-delay"], self.rows.values()), (set(), set()))

    def test_diff_is_commit_scoped(self):
        with scratch() as d:
            def git(*args):
                return evidence.git(d, *args).strip()
            git("init", "-q")
            def commit():
                git("add", ".")
                git("-c", "user.name=Fixture", "-c", "user.email=test@example.invalid",
                    "commit", "-qm", "fixture")
                return git("rev-parse", "HEAD")
            file = d / "AppTests.swift"
            file.write_text("// swiftlint:disable x\n")
            base = commit()
            file.write_text("await Task.sleep(1)\n")
            head = commit()
            file.write_text("try! other()\n")
            self.assertEqual(evidence.scan(evidence.added(d, base, head)), ["test-delay"])

    def test_dedupe_and_rolling_window(self):
        with scratch():
            self.rows["2"] = ticket(1)
            self.assertEqual(self.run_at(2)["proposals"], 0)
            self.assertEqual(self.run_at(9)["analysed"], 0)
            self.rows["3"] = ticket(3, 9)
            self.assertEqual(self.run_at(10)["proposals"], 1)
            self.assertEqual(self.run_at(10, "manual")["analysed"], 0)
            self.assertNotIn("private-", (im.HOME / "summary.json").read_text())
            self.assertTrue((im.HOME / "proposals/example/missing-formal/PR.md").exists())

    def test_due(self):
        s = dict(collected=stamp(1), seen=["a"])
        opt = im.settings(self.cfg, {})
        with patch.object(evidence, "completed", return_value={"a", "b"}):
            self.assertFalse(im.due({}, s, opt, stamp(1)))
        with patch.object(evidence, "completed", return_value=set(range(10))):
            self.assertTrue(im.due({}, s, opt, stamp(1)))
        self.assertTrue(im.due({}, s, opt, stamp(2)))

    def test_council_support_requires_same_ticket(self):
        rows = list(self.rows.values())
        for row in rows:
            row["code"] = ["async-tests"]
        self.assertFalse(im.corroborated(["async-tests"], rows))
        rows[0]["topics"].append("state-ordering")
        self.assertEqual(im.corroborated(["async-tests"], rows), {"private-0"})
        self.assertEqual(evidence.scan([("App.swift", "await refresh()"),
                                        ("AppTests.swift", "func testStaleReply()")]), [])

    def test_expiry_is_not_new_evidence(self):
        s = {}
        opt = im.settings({"windowDays": 3}, {})
        self.rows["2"] = ticket(2, 3)
        self.assertTrue(im.snapshot(s, self.rows, stamp(3), opt, True))
        self.assertFalse(im.snapshot(s, {}, stamp(5), opt, True))

    def test_owner_only(self):
        args = im.argparse.Namespace(project="example", rule="missing-formal", action="Mandatory",
                                     reason="fixture", ticket="private-3", avoided=None)
        with scratch():
            self.run_at(2)
            with self.assertRaises(ValueError):
                im.decide(args, self.cfg, self.state, stamp(2))
            self.rows.update({str(i): ticket(i, 3, i == 3) for i in range(3, 13)})
            self.run_at(4)
            rule = self.state["projects"]["example"]["rules"]["missing-formal"]
            self.assertEqual(rule["stage"], "Advisory")
            args.action = "false"
            im.decide(args, self.cfg, self.state, stamp(4))
            args.action = "Mandatory"
            with self.assertRaises(ValueError):
                im.decide(args, self.cfg, self.state, stamp(4))
            for action in ("confirmed", "Mandatory", "Reviewed", "Retired"):
                args.action = action
                im.decide(args, self.cfg, self.state, stamp(4))
            self.assertEqual(rule["stage"], "Retired")

    def test_shared(self):
        with scratch():
            self.cfg["projects"].append(dict(name="second", root="."))
            self.run_at(3)
            report = json.loads((im.HOME / "summary.json").read_text())
            self.assertEqual(report["shared"][0]["support"], {"example": 3, "second": 3})

    def test_unavailable_source(self):
        with scratch():
            self.run_at(2)
            with patch.object(evidence, "collect", side_effect=OSError):
                result = im.run(self.cfg, self.state, stamp(5), "manual")
            self.assertEqual(result["errors"], 1)
            project = json.loads((im.HOME / "summary.json").read_text())["projects"][0]
            self.assertTrue(project["error"])
            self.assertEqual(project["tickets"], 3)

    @patch.dict(os.environ, OPENAI_API_KEY="fixture")
    def test_budget_and_cache(self):
        state = {}
        cfg = dict(provider="openai", monthlyUSD=.1)
        def request(n):
            return advisor.choose({"missing-count": n}, {}, cfg, state, lambda: None, stamp(1))
        with patch.object(advisor, "api", side_effect=TimeoutError) as api:
            request(3)
            request(3)
            self.assertEqual(request(4)[1], "Budget held")
            self.assertEqual(api.call_count, 1)
            self.assertEqual(advisor.totals(state, stamp(1))["reserved"], .1)
        state.clear()
        result = {"rules": [{"detector": "missing-count"}, {"detector": "invented"}]}
        with patch.object(advisor, "api", return_value=dict(usage=dict(input_tokens=100, output_tokens=20),
                output=[dict(content=[dict(text=json.dumps(result), type="output_text")])])) as api:
            self.assertEqual(request(3)[0], [["missing-count"]])
            request(3)
            self.assertEqual(api.call_count, 1)
            self.assertGreater(advisor.totals(state, stamp(1))["spend"], 0)


if __name__ == "__main__":
    unittest.main()
