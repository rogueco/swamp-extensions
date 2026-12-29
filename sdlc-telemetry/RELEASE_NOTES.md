# 2026.12.29.1

The webhook sends one documented payload for each `exportScope`, and `format` accepts `generic` only. Full export still needs `exportScope: full`. The dashboard guide adds a sample-data walkthrough and a list of every option.

# 2026.12.28.2

Show archived rollout plans separately. Keep historical ticket states and recorded costs without counting retired decisions or applying live ticket updates to them.

# 2026.12.28.1

New rollout tables default to four active tickets to match Factory Kit. Existing rollout settings are preserved.

# 2026.12.27.4

Resolves standalone dashboard storage under the selected controller, records check counts and requires affirmative review evidence for approval metrics.

# 2026.12.27.3

Scopes SQLite to the selected controller. Protects rollout decisions, separates project costs and counts lifetime activity beyond the latest 100 runs.

# 2026.12.27.2

Includes the loopback dashboard and its dependencies in the registry archive. The dashboard runs separately from the collector.
