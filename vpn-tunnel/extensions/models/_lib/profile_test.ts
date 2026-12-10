import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "jsr:@std/assert@1.0.13";
import {
  directiveName,
  ProfileError,
  type SanitizeOptions,
  sanitizeProfile,
} from "./profile.ts";

const OPTS: SanitizeOptions = {
  remoteCertTls: true,
  tlsCompat: "default",
  authFilePath: "/run/vpn/auth",
  hasCredentials: false,
  extraDirectives: [],
};

// Placeholder profile shaped like a typical exported desktop profile.
const PROFILE = [
  "dev tun",
  "persist-tun",
  "port 1195",
  "cipher AES-256-CBC",
  "client",
  "remote 203.0.113.10 1194 udp",
  "key client.pem",
  "cert client.pem",
  "ca ca.pem",
  "key-direction 0",
  "<tls-auth>",
  "FAKE-STATIC-KEY",
  "</tls-auth>",
  "<ca>",
  "FAKE-CA",
  "</ca>",
  "<key>",
  "FAKE-KEY",
  "</key>",
  "<cert>",
  "FAKE-CERT",
  "</cert>",
].join("\r\n");

function directives(text: string): string[] {
  return text.split("\n").map((l) => l.trim()).filter((l) =>
    l !== "" && !l.startsWith("#") && !l.startsWith("<") &&
    !l.startsWith("FAKE")
  );
}

Deno.test("directiveName matches the whole first word", () => {
  assertEquals(directiveName("key-direction 0"), "key-direction");
  assertEquals(directiveName("  key client.pem"), "key");
  assertEquals(directiveName("# key x"), null);
  assertEquals(directiveName("; key x"), null);
  assertEquals(directiveName(""), null);
});

Deno.test("keeps key-direction while dropping key/cert/ca file references", async () => {
  const out = await sanitizeProfile(PROFILE, OPTS);
  const d = directives(out.text);
  assert(d.includes("key-direction 0"), "key-direction must survive");
  assert(!d.some((l) => /^(key|cert|ca) /.test(l)), "file references removed");
  assert(!d.includes("port 1195"));
  assertStringIncludes(out.text, "<key>\nFAKE-KEY\n</key>");
  assertEquals(out.adjustments, [
    "ca (file reference)",
    "cert (file reference)",
    "cipher",
    "key (file reference)",
    "port",
  ]);
});

Deno.test("adds the required header directives", async () => {
  const d = directives((await sanitizeProfile(PROFILE, OPTS)).text);
  for (
    const line of [
      "nobind",
      "reneg-sec 0",
      "verb 3",
      "data-ciphers AES-256-GCM:AES-128-GCM:CHACHA20-POLY1305:AES-256-CBC",
      "data-ciphers-fallback AES-256-CBC",
      "remote-cert-tls server",
    ]
  ) assert(d.includes(line), `missing ${line}`);
});

Deno.test("remote-cert-tls opt-out strips remote-cert-tls server but keeps other values", async () => {
  const out = await sanitizeProfile(
    PROFILE + "\nremote-cert-tls server\nremote-cert-tls client",
    {
      ...OPTS,
      remoteCertTls: false,
    },
  );
  const d = directives(out.text);
  assert(!d.includes("remote-cert-tls server"));
  assert(d.includes("remote-cert-tls client"));
});

Deno.test("refuses more than one cert or key block", async () => {
  const two = PROFILE + "\n<cert>\nFAKE-CERT-2\n</cert>";
  const err = await assertRejects(
    () => sanitizeProfile(two, OPTS),
    ProfileError,
  );
  assertStringIncludes(err.message, "2 <cert> blocks");
  const keys = PROFILE + "\n<key>\nFAKE-KEY-2\n</key>";
  await assertRejects(() => sanitizeProfile(keys, OPTS), ProfileError, "<key>");
});

Deno.test("refuses a file reference without an inline block, without echoing contents", async () => {
  const profile =
    "client\nremote 203.0.113.10 1194\nca /etc/secret/ca.pem\n<cert>\nX\n</cert>\n<key>\nY\n</key>";
  const err = await assertRejects(
    () => sanitizeProfile(profile, OPTS),
    ProfileError,
  );
  assertStringIncludes(err.message, '"ca" on line 3');
  assert(
    !err.message.includes("/etc/secret"),
    "message must not echo the line",
  );
});

Deno.test("drops host scripts and desktop-only directives", async () => {
  const profile = PROFILE +
    "\nscript-security 2\nup /bin/evil.sh\niproute /bin/evil.sh\nblock-outside-dns\nmanagement 127.0.0.1 7505\nlog C:/x.log";
  const d = directives((await sanitizeProfile(profile, OPTS)).text);
  for (
    const name of [
      "script-security",
      "up",
      "iproute",
      "block-outside-dns",
      "management",
      "log",
    ]
  ) {
    assert(
      !d.some((l) => l.split(" ")[0] === name),
      `${name} should be removed`,
    );
  }
});

Deno.test("auth-user-pass requires credentials and is pointed at the tmpfs file", async () => {
  const profile = PROFILE + "\nauth-user-pass C:/creds.txt";
  await assertRejects(
    () => sanitizeProfile(profile, OPTS),
    ProfileError,
    "auth-user-pass",
  );
  const out = await sanitizeProfile(profile, { ...OPTS, hasCredentials: true });
  assert(out.needsCredentials);
  const d = directives(out.text);
  assert(d.includes("auth-user-pass /run/vpn/auth"));
  assert(d.includes("auth-nocache"));
});

Deno.test("tls-auth file line with a direction becomes key-direction", async () => {
  const profile =
    "client\nremote 203.0.113.10 1194\ntls-auth ta.key 1\n<tls-auth>\nZ\n</tls-auth>";
  const d = directives((await sanitizeProfile(profile, OPTS)).text);
  assert(d.includes("key-direction 1"));
  assert(!d.some((l) => l.startsWith("tls-auth ")));
});

Deno.test("tlsCompat modes add the OpenSSL workarounds", async () => {
  const legacy = directives(
    (await sanitizeProfile(PROFILE, { ...OPTS, tlsCompat: "legacy-provider" }))
      .text,
  );
  assert(legacy.includes("providers legacy default"));
  const sec = directives(
    (await sanitizeProfile(PROFILE, { ...OPTS, tlsCompat: "seclevel0" })).text,
  );
  assert(sec.includes("tls-cipher DEFAULT:@SECLEVEL=0"));
});

Deno.test("extraDirectives are appended but scripts are refused", async () => {
  const ok = await sanitizeProfile(PROFILE, {
    ...OPTS,
    extraDirectives: ["pull-filter ignore redirect-gateway"],
  });
  assert(directives(ok.text).includes("pull-filter ignore redirect-gateway"));
  await assertRejects(
    () =>
      sanitizeProfile(PROFILE, { ...OPTS, extraDirectives: ["up /bin/sh"] }),
    ProfileError,
    '"up"',
  );
});

Deno.test("cert fingerprint ignores whitespace and differs per cert", async () => {
  const a = await sanitizeProfile(PROFILE, OPTS);
  const b = await sanitizeProfile(
    PROFILE.replace("FAKE-CERT", "FAKE-CERT  "),
    OPTS,
  );
  const c = await sanitizeProfile(
    PROFILE.replace("FAKE-CERT", "OTHER-CERT"),
    OPTS,
  );
  assertEquals(a.certFingerprint, b.certFingerprint);
  assert(a.certFingerprint !== c.certFingerprint);
  assertEquals(a.certFingerprint?.length, 64);
});

Deno.test("unterminated blocks and empty profiles are refused", async () => {
  await assertRejects(
    () => sanitizeProfile("client\n<ca>\nX", OPTS),
    ProfileError,
    "unterminated",
  );
  await assertRejects(
    () => sanitizeProfile("  \n", OPTS),
    ProfileError,
    "empty",
  );
});

Deno.test("drops setenv and config and rejects extraDirectives injection", async () => {
  const profile = PROFILE +
    "\nsetenv VPN_DOCKER_SUBNET 192.0.2.0/28\nconfig /etc/evil.ovpn";
  const d = directives((await sanitizeProfile(profile, OPTS)).text);
  assert(!d.some((l) => /^(setenv|config)\b/.test(l)));

  await assertRejects(
    () =>
      sanitizeProfile(PROFILE, {
        ...OPTS,
        extraDirectives: ["setenv VPN_DOCKER_SUBNET 192.0.2.0/28"],
      }),
    ProfileError,
    '"setenv"',
  );
  await assertRejects(
    () =>
      sanitizeProfile(PROFILE, {
        ...OPTS,
        extraDirectives: ["iproute /bin/sh"],
      }),
    ProfileError,
    '"iproute"',
  );
  await assertRejects(
    () =>
      sanitizeProfile(PROFILE, {
        ...OPTS,
        extraDirectives: ["keepalive 10 60\nup /bin/sh"],
      }),
    ProfileError,
    "single lines",
  );
  await assertRejects(
    () =>
      sanitizeProfile(PROFILE, {
        ...OPTS,
        extraDirectives: ["<ca>"],
      }),
    ProfileError,
    "inline block tags",
  );
});

Deno.test("sanitizes directives inside <connection> blocks", async () => {
  const profile = [
    "client",
    "<connection>",
    "remote 203.0.113.10 1194 udp",
    "port 1195",
    "setenv VPN_DNS_MODE off",
    "up /bin/evil.sh",
    "</connection>",
    "<ca>",
    "FAKE-CA",
    "</ca>",
    "<cert>",
    "FAKE-CERT",
    "</cert>",
    "<key>",
    "FAKE-KEY",
    "</key>",
  ].join("\n");
  const out = await sanitizeProfile(profile, OPTS);
  assertStringIncludes(
    out.text,
    "<connection>\nremote 203.0.113.10 1194 udp\n</connection>",
  );
  assert(!out.text.includes("/bin/evil.sh"));
  assert(!out.text.includes("setenv"));
  assertEquals(out.remotes, ["203.0.113.10:1194"]);

  const withFileRef = profile.replace(
    "up /bin/evil.sh",
    "tls-crypt /etc/secret.key",
  );
  await assertRejects(
    () => sanitizeProfile(withFileRef, OPTS),
    ProfileError,
    '"tls-crypt" on line 6',
  );
});

Deno.test("refuses inline <auth-user-pass>, encrypted <key>, duplicate <pkcs12> and bare http-proxy-user-pass", async () => {
  await assertRejects(
    () =>
      sanitizeProfile(
        PROFILE + "\n<auth-user-pass>\nalice\nsecret\n</auth-user-pass>",
        OPTS,
      ),
    ProfileError,
    "<auth-user-pass>",
  );
  await assertRejects(
    () =>
      sanitizeProfile(
        PROFILE.replace(
          "FAKE-KEY",
          "-----BEGIN ENCRYPTED PRIVATE KEY-----\nABC\n-----END ENCRYPTED PRIVATE KEY-----",
        ),
        OPTS,
      ),
    ProfileError,
    "passphrase-encrypted",
  );
  await assertRejects(
    () =>
      sanitizeProfile(
        "client\nremote 203.0.113.10 1194\n<pkcs12>\nA\n</pkcs12>\n<pkcs12>\nB\n</pkcs12>",
        OPTS,
      ),
    ProfileError,
    "2 <pkcs12> blocks",
  );
  await assertRejects(
    () => sanitizeProfile(PROFILE + "\nhttp-proxy-user-pass", OPTS),
    ProfileError,
    "http-proxy-user-pass",
  );
});

Deno.test("handles BOM, [[INLINE]], quoted tls-auth paths, and pkcs12 fingerprints", async () => {
  const profile = "\uFEFF" + [
    "client",
    "remote 203.0.113.10 1194",
    'tls-auth "my ta.key" 1',
    "tls-crypt-v2 [[INLINE]]",
    "<tls-auth>",
    "FAKE-TA",
    "</tls-auth>",
    "<tls-crypt-v2>",
    "FAKE-TC2",
    "</tls-crypt-v2>",
    "<pkcs12>",
    "FAKE-P12",
    "</pkcs12>",
  ].join("\n");
  const out = await sanitizeProfile(profile, OPTS);
  const d = directives(out.text);
  assert(d.includes("key-direction 1"));
  assert(d.includes("tls-crypt-v2 [[INLINE]]"));
  assertEquals(out.certFingerprint?.length, 64);
});
