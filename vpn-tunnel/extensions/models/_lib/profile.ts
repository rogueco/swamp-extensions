/**
 * OpenVPN profile cleanup.
 *
 * The profile text is a secret (it holds private keys). Nothing in this module
 * logs it, and error messages name only directives and line numbers, never
 * line contents.
 */

/** Raised for a profile the extension refuses to run. Messages hold no secrets. */
export class ProfileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProfileError";
  }
}

/** How to treat TLS for servers OpenSSL 3 rejects by default. */
export type TlsCompat = "default" | "legacy-provider" | "seclevel0";

/** Options for {@link sanitizeProfile}. */
export interface SanitizeOptions {
  /** Add `remote-cert-tls server` (default true). */
  remoteCertTls: boolean;
  /** TLS compatibility mode for old servers. */
  tlsCompat: TlsCompat;
  /** Path the container writes the username/password file to. */
  authFilePath: string;
  /** Whether a username and password were supplied. */
  hasCredentials: boolean;
  /** Extra directives from the definition, appended after cleanup. */
  extraDirectives: string[];
}

/** The cleaned profile and a non-secret summary of what changed. */
export interface SanitizedProfile {
  /** The profile to run. Secret: never log or persist it. */
  text: string;
  /** True when the server expects a username and password. */
  needsCredentials: boolean;
  /** Names of directives removed or replaced, for the run record. */
  adjustments: string[];
  /** SHA-256 of the inline client certificate (or pkcs12), or null without one. */
  certFingerprint: string | null;
  /** Normalized `remote` endpoints from the profile (used only to scope the session identity to a server). */
  remotes: string[];
}

/** Directives the cleanup always sets itself, so any copy in the profile is dropped. */
const MANAGED = new Set([
  "port",
  "lport",
  "bind",
  "nobind",
  "verb",
  "reneg-sec",
  "cipher",
  "data-ciphers",
  "data-ciphers-fallback",
  "ncp-ciphers",
  "ncp-disable",
  "persist-remote-ip",
]);

/**
 * Directives that run host programs, touch host files, or only make sense on
 * the desktop client. They are dropped; the container supplies its own hooks.
 */
const HOST_ONLY = new Set([
  "config",
  "script-security",
  "up",
  "down",
  "route-up",
  "route-pre-down",
  "ipchange",
  "iproute",
  "tls-verify",
  "auth-user-pass-verify",
  "client-connect",
  "client-disconnect",
  "learn-address",
  "plugin",
  "management",
  "log",
  "log-append",
  "syslog",
  "daemon",
  "writepid",
  "status",
  "status-version",
  "cd",
  "chroot",
  "user",
  "group",
  "dev-node",
  "register-dns",
  "block-outside-dns",
  "route-method",
  "ip-win32",
  "win-sys",
  "service",
  "tap-sleep",
  "dhcp-renew",
  "dhcp-release",
  "show-net-up",
  "windows-driver",
  "msg-channel",
  "askpass",
  "auth-retry",
  "setenv",
  "setenv-safe",
]);

/** Directives whose argument is a file that must instead be an inline block. */
const FILE_DIRECTIVES = new Set([
  "ca",
  "cert",
  "key",
  "tls-auth",
  "tls-crypt",
  "tls-crypt-v2",
  "pkcs12",
  "dh",
  "extra-certs",
  "secret",
  "crl-verify",
  "http-proxy-user-pass",
]);

/** True for directives a definition may not inject through `extraDirectives`. */
export function isForbiddenExtraDirective(line: string): boolean {
  if (/[\r\n]/.test(line) || /^\s*</.test(line)) return true;
  const name = directiveName(line);
  if (name === null) return false;
  return HOST_ONLY.has(name) || name.startsWith("management") ||
    FILE_DIRECTIVES.has(name) || name === "config";
}

/** Tokenize an OpenVPN directive line, handling single/double quotes and backslash escapes. */
function tokenize(line: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < line.length) {
        current += line[++i];
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < line.length) {
      inToken = true;
      current += line[++i];
      continue;
    }
    if (ch === "'" || ch === '"') {
      inToken = true;
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    inToken = true;
    current += ch;
  }
  if (inToken) tokens.push(current);
  return tokens;
}

/** The first token of a directive line, or null for blank lines and comments. */
export function directiveName(line: string): string | null {
  const trimmed = line.trim();
  if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith(";")) {
    return null;
  }
  // Match the whole first word. `key\b` would also match `key-direction`,
  // which silently breaks tls-auth (the server rejects every packet's HMAC).
  const first = tokenize(trimmed)[0];
  return first ? first.replace(/^--/, "") : null;
}

interface DirectiveLine {
  kind: "directive";
  name: string;
  tokens: string[];
  lineNo: number;
  text: string;
}

interface BlockLine {
  kind: "block";
  name: string;
  startLineNo: number;
  bodyLines: string[];
  text: string;
}

type Line = DirectiveLine | BlockLine;

const BLOCK_OPEN = /^\s*<([A-Za-z0-9_-]+)>\s*$/;
const BLOCK_CLOSE = /^\s*<\/([A-Za-z0-9_-]+)>\s*$/;
const INLINE_REF = /^(\[\[inline\]\]|\[inline\])$/i;
const ENCRYPTED_KEY =
  /BEGIN ENCRYPTED PRIVATE KEY|Proc-Type:\s*4,\s*ENCRYPTED/i;

function parse(profile: string): Line[] {
  const raw = profile.replace(/^\uFEFF/, "").split(/\r?\n/);
  const out: Line[] = [];
  for (let i = 0; i < raw.length; i++) {
    const open = BLOCK_OPEN.exec(raw[i]);
    if (open) {
      const name = open[1];
      const startLineNo = i + 1;
      const bodyLines: string[] = [];
      const body: string[] = [raw[i].trim()];
      let closed = false;
      for (i++; i < raw.length; i++) {
        const close = BLOCK_CLOSE.exec(raw[i]);
        if (close && close[1] === name) {
          body.push(raw[i].trim());
          closed = true;
          break;
        }
        const cleaned = raw[i].replace(/\s+$/, "");
        bodyLines.push(cleaned);
        body.push(cleaned);
      }
      if (!closed) {
        throw new ProfileError(`profile has an unterminated <${name}> block`);
      }
      out.push({
        kind: "block",
        name,
        startLineNo,
        bodyLines,
        text: body.join("\n"),
      });
      continue;
    }
    const name = directiveName(raw[i]);
    if (name === null) continue;
    const trimmed = raw[i].trim();
    out.push({
      kind: "directive",
      name,
      tokens: tokenize(trimmed),
      lineNo: i + 1,
      text: trimmed,
    });
  }
  return out;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(text),
  );
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Clean an OpenVPN profile for a headless container:
 *
 * - refuses more than one `<cert>`, `<key>`, or `<pkcs12>` block;
 * - refuses inline `<auth-user-pass>` blocks and passphrase-encrypted `<key>` blocks;
 * - sanitizes directives inside `<connection>` blocks;
 * - drops file references (`ca`, `cert`, `key`, ...) that have an inline
 *   block, and refuses ones that do not;
 * - drops desktop-only and script directives;
 * - prepends `nobind`, `reneg-sec 0`, `verb 3`, the data-cipher list and
 *   `remote-cert-tls server` (unless opted out).
 */
export async function sanitizeProfile(
  profile: string,
  options: SanitizeOptions,
): Promise<SanitizedProfile> {
  if (profile.trim() === "") throw new ProfileError("profile is empty");
  const lines = parse(profile);

  const blockCount = new Map<string, number>();
  for (const line of lines) {
    if (line.kind === "block") {
      blockCount.set(line.name, (blockCount.get(line.name) ?? 0) + 1);
    }
  }
  if (blockCount.has("auth-user-pass")) {
    throw new ProfileError(
      "profile contains an inline <auth-user-pass> block; remove it and supply username/password from a vault",
    );
  }
  for (const name of ["cert", "key", "pkcs12"]) {
    const count = blockCount.get(name) ?? 0;
    if (count > 1) {
      throw new ProfileError(
        `profile has ${count} <${name}> blocks; strip it down to a single certificate and key`,
      );
    }
  }
  for (const line of lines) {
    if (
      line.kind === "block" && line.name === "key" &&
      ENCRYPTED_KEY.test(line.text)
    ) {
      throw new ProfileError(
        "profile has a passphrase-encrypted <key> block; headless containers cannot prompt for a key passphrase (decrypt the key before storing the profile in a vault)",
      );
    }
  }

  const hasKeyDirection = lines.some((l) =>
    l.kind === "directive" && l.name === "key-direction"
  );
  const adjustments = new Set<string>();
  const remotes = new Set<string>();
  const kept: string[] = [];
  let needsCredentials = false;
  let addedKeyDirection = false;

  const sanitizeDirective = (
    line: DirectiveLine,
    target: string[],
  ): void => {
    const { name, tokens, lineNo } = line;

    if (name === "remote" && tokens[1]) {
      const endpoint = tokens[2] ? `${tokens[1]}:${tokens[2]}` : tokens[1];
      remotes.add(endpoint.toLowerCase());
    }
    if (MANAGED.has(name)) {
      adjustments.add(name);
      return;
    }
    if (HOST_ONLY.has(name) || name.startsWith("management")) {
      adjustments.add(name);
      return;
    }
    if (
      name === "remote-cert-tls" &&
      (options.remoteCertTls || tokens[1]?.toLowerCase() === "server")
    ) {
      adjustments.add(name);
      return;
    }
    if (
      options.tlsCompat !== "default" &&
      (name === "tls-cipher" || name === "providers")
    ) {
      adjustments.add(name);
      return;
    }
    if (name === "auth-user-pass") {
      needsCredentials = true;
      if (tokens.length > 1) adjustments.add("auth-user-pass");
      target.push(`auth-user-pass ${options.authFilePath}`);
      return;
    }
    if (FILE_DIRECTIVES.has(name)) {
      const arg = tokens[1];
      if (name === "http-proxy-user-pass" && arg === undefined) {
        if (blockCount.has(name)) {
          adjustments.add(`${name} (file reference)`);
          return;
        }
        throw new ProfileError(
          `directive "${name}" on line ${lineNo} requires interactive credentials that cannot be prompted in a headless container`,
        );
      }
      if (arg === undefined || INLINE_REF.test(arg)) {
        target.push(line.text);
        return;
      }
      if (!blockCount.has(name)) {
        throw new ProfileError(
          `directive "${name}" on line ${lineNo} points at a file; paste the file into the profile as a <${name}> block`,
        );
      }
      // The inline block wins; keep a tls-auth direction the file line carried.
      if (name === "tls-auth" && tokens[2] !== undefined && !hasKeyDirection) {
        if (!addedKeyDirection) target.push(`key-direction ${tokens[2]}`);
        addedKeyDirection = true;
      }
      adjustments.add(`${name} (file reference)`);
      return;
    }
    target.push(line.text);
  };

  for (const line of lines) {
    if (line.kind === "block") {
      if (line.name === "connection") {
        const inner: string[] = [];
        for (let j = 0; j < line.bodyLines.length; j++) {
          const rawLine = line.bodyLines[j];
          const innerName = directiveName(rawLine);
          if (innerName === null) continue;
          const trimmed = rawLine.trim();
          sanitizeDirective({
            kind: "directive",
            name: innerName,
            tokens: tokenize(trimmed),
            lineNo: line.startLineNo + j + 1,
            text: trimmed,
          }, inner);
        }
        kept.push(["<connection>", ...inner, "</connection>"].join("\n"));
      } else {
        kept.push(line.text);
      }
      continue;
    }
    sanitizeDirective(line, kept);
  }

  if (needsCredentials && !options.hasCredentials) {
    throw new ProfileError(
      "profile uses auth-user-pass but no username/password was supplied",
    );
  }

  const header = [
    "# --- added by @rogueco/vpn-tunnel ---",
    "nobind",
    "reneg-sec 0",
    "verb 3",
    "persist-remote-ip",
    "data-ciphers AES-256-GCM:AES-128-GCM:CHACHA20-POLY1305:AES-256-CBC",
    "data-ciphers-fallback AES-256-CBC",
  ];
  if (options.remoteCertTls) header.push("remote-cert-tls server");
  if (options.tlsCompat === "legacy-provider") {
    header.push("providers legacy default");
  }
  if (options.tlsCompat === "seclevel0") {
    header.push("tls-cipher DEFAULT:@SECLEVEL=0");
  }
  if (needsCredentials) header.push("auth-nocache");
  header.push("# --- profile ---");

  const extras: string[] = [];
  for (const directive of options.extraDirectives) {
    if (/[\r\n]/.test(directive)) {
      throw new ProfileError("extraDirectives entries must be single lines");
    }
    if (/^\s*</.test(directive)) {
      throw new ProfileError(
        "extraDirectives may not contain inline block tags",
      );
    }
    if (isForbiddenExtraDirective(directive)) {
      throw new ProfileError(
        `extraDirectives may not set "${directiveName(directive)}"`,
      );
    }
    if (directiveName(directive) !== null) extras.push(directive.trim());
  }
  if (extras.length > 0) extras.unshift("# --- extraDirectives ---");

  const identityBlock =
    lines.find((l) => l.kind === "block" && l.name === "cert") ??
      lines.find((l) => l.kind === "block" && l.name === "pkcs12");
  const certFingerprint = identityBlock
    ? await sha256Hex(identityBlock.text.replace(/\s+/g, ""))
    : null;

  return {
    text: [...header, ...kept, ...extras].join("\n") + "\n",
    needsCredentials,
    adjustments: [...adjustments].sort(),
    certFingerprint,
    remotes: [...remotes].sort(),
  };
}
