# Contributing

Bug reports and feature requests are welcome: open a
[GitHub issue](https://github.com/rogueco/swamp-extensions/issues) with the
extension name (for example `@rogueco/vpn-tunnel`), the method you ran, and what
you expected against what happened.

**Redact before you post.** Logs from these extensions can contain internal
hostnames, IP addresses and VPN details. Remove them, and never paste a VPN
profile, certificate, key or password.

Pull requests are reviewed case by case. For anything beyond a small fix, open
an issue first to discuss it. Changes should:

- keep each extension self-contained in its own folder (see the README layout);
- pass `deno task check`, `deno task lint`, `deno task fmt:check`,
  `deno task test` and `swamp extension quality manifest.yaml`;
- bump the extension's `version` in `manifest.yaml` and add a
  `RELEASE_NOTES.md` entry when behavior changes;
- use placeholder values in docs and tests (RFC 5737 addresses such as
  `192.0.2.10`, `example.com` names), never real infrastructure;
- add a line for each new file to the extension's list in
  [`.github/release-files`](.github/PRIVACY.md#adding-a-file).

Before pushing any branch, follow the [privacy checklist](.github/PRIVACY.md).
