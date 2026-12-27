"""Small detector language. Model output selects IDs and conjunctions only."""
from evidence import PROXIES, gate_facts, scan

# title, intervention, passing example, failing example
CODE = {
    "async-tests": ("Async change without a timing test signal", "Inspect cancellation and late-reply coverage.",
                    ["FlowTests.swift", "func cancel()"], ["Flow.swift", "await load()"]),
    "identity-tests": ("Identity change without a session test signal", "Check account switching and sign-out tests.",
                       ["AccountTests.swift", "func signOut()"], ["Account.swift", "store.accountID = id"]),
    "contract-tests": ("Wire change without a contract test signal", "Inspect serialization compatibility tests.",
                       ["DataTests.swift", "func decode()"], ["Data.swift", "enum CodingKeys {}"]),
    "test-delay": ("Fixed delays in tests", "Prefer a controllable clock or observable completion. Inspect intended timing tests.",
                   ["FlowTests.swift", "await event.value"], ["FlowTests.swift", "try await Task.sleep(for: .seconds(1))"]),
    "lint-bypass": ("New lint suppressions", "Check the justification and narrow the suppression.",
                    ["service.go", "// Checked error"], ["service.go", "//nolint:errcheck"]),
    "unchecked-crash": ("Swift crash paths", "Handle failure or explain why execution cannot reach this line.",
                        ["Service.swift", "try load()"], ["Service.swift", "try! load()"]),
}
GATES = {
    "missing-test-name": ("Unnamed test failures", "Preserve test identifiers or classify runner failures separately.",
                          "test", "No failing test name reported"),
    "missing-formal": ("Missing required formal command", "Validate the selected formal plan before launching a builder.",
                       "tla", "Declare a required tla command"),
    "missing-invariants": ("Missing critical invariants", "Require the invariant list when a formal plan is selected.",
                           "tla", "Missing critical invariant list"),
    "formal-timeout": ("Formal budget overrun", "Review state bounds and the total time allocation.",
                       "tla", "Formal check timed out or budget exhausted"),
    "missing-count": ("Unknown test counts", "Add a parser fixture for the affected runner.",
                      "test", "test count unavailable"),
}
CATALOG = {**GATES, **CODE}


def source(ids):
    if ids and all(k in CODE for k in ids):
        return "code"
    if ids and all(k in GATES for k in ids):
        return "gates"
    raise ValueError("Unsupported check")


def check(ids, sample):
    hits = scan(sample["added"]) if source(ids) == "code" else gate_facts(sample)
    return set(ids) <= set(hits)


def fixtures(ids):
    def sample(bad):
        if source(ids) == "code":
            lines = [CODE[k][3 if k in bad else 2] for k in ids]
            lines.extend(CODE[k][3] for k in ids if k in PROXIES and k not in bad)
            return {"added": lines}
        return {"failedGates": [dict(kind=GATES[k][2], reason=GATES[k][3]) for k in bad]}
    cases = [{"sample": sample([k for k in ids if k != skip]), "match": False} for skip in ids]
    cases.append({"sample": sample(ids), "match": True})
    if not all(check(ids, item["sample"]) == item["match"] for item in cases):
        raise ValueError("Fixture failure")
    return cases


def replay(ids, rows):
    # A conjunction must hold within one delivery. Reruns do not create extra votes.
    known, hits = set(), set()
    key = source(ids)
    for row in rows:
        if row[key] is None:
            continue
        known.add(row["ticket"])
        if set(ids) <= set(row[key]):
            hits.add(row["ticket"])
    return known, hits


def title(ids):
    return " + ".join(CATALOG[k][0] for k in ids)


def advice(ids):
    return " ".join(CATALOG[k][1] for k in ids)


def draft(rule, report):
    ids = rule["ids"]
    where = "a changed-lines lint check before review" if source(ids) == "code" else "a receipt audit after verification"
    return f"""# {title(ids)}

Local draft for {report['scope']} · {report['stage']}

Add {where}. {advice(ids)}
Match all of {', '.join(ids)} within a single delivery.
Review the attached rule.json and fixtures.json with the owner before integration.
Use the bundled improve.py check command with the proposed rule and the documented input format.

## Evidence

- Historical matches in {report['historyHits']} of {report['historyKnown']} assessable tickets.
- Shadow matches in {report['hits']} of {report['sample']} subsequent completed tickets.
- Owner confirmed {report['confirmed']} matches and {report['false']} false positives.
- {report['recommendation']}

A match is a review prompt. No defect or cost saving is assumed.
Keep the existing council and delivery gates. Roll back by removing the opted-in check.
"""
