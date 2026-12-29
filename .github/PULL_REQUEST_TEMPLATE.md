## Summary

- Extension(s) affected:
- What changed and why:

## Checklist

- [ ] Extension stays self-contained in its own folder
- [ ] `deno task check`, `deno task lint`, `deno task fmt:check`, and `deno task test` pass
- [ ] `swamp extension quality manifest.yaml` passes
- [ ] `version` in `manifest.yaml` (and model `version`, if applicable) bumped and `RELEASE_NOTES.md` updated when behavior changes
- [ ] Docs and tests use placeholder values only (RFC 5737 addresses, `example.com`), never real infrastructure or secrets
- [ ] Ran the privacy check before upload and reviewed every outgoing commit for private references, including file names and commit messages
- [ ] Invented every new or changed fixture and example, rather than adapting real work
- [ ] Read each new file as a stranger would before adding its line to `.github/release-files`
