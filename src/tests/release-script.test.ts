import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * Tests for release.sh, ported from caddy-mcp's release-metadata tests. Most
 * read the script's text; where the subject is a self-contained shell
 * function, the real function runs in bash instead.
 */
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const releaseSh = readFileSync(resolve(repoRoot, "release.sh"), "utf-8");

// The text of one top-level shell function in release.sh, from `name() {` to
// the `}` that closes it in column 0 -- so a test can run the real function in
// bash instead of pattern-matching its source.
function shellFunction(source: string, name: string): string {
  const match = source.match(new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}$`, "m"));
  if (!match) throw new Error(`release.sh no longer defines ${name}()`);
  return match[0];
}

// Run `script` in bash after the named release.sh functions, with `args` as
// "$@" and `env` added to the environment. Returns bash's exit status and
// trimmed stdout. A value whose exact bytes matter goes through `env`: on
// Windows the arguments reach bash through one command line, which Cygwin/MSYS
// bash re-splits, and a trailing CR does not survive that.
function runShell(
  source: string,
  names: string[],
  script: string,
  args: string[] = [],
  env: Record<string, string> = {},
) {
  const defs = names.map((name) => shellFunction(source, name)).join("\n");
  const result = spawnSync("bash", ["-c", `${defs}\n${script}`, "release-test", ...args], {
    encoding: "utf-8",
    env: { ...process.env, ...env },
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: (result.stdout ?? "").trim() };
}

describe("release.sh mcp-publisher", () => {
  it("pins mcp-publisher 1.8.23 and verifies its tarball against an embedded hash per platform", () => {
    expect(releaseSh).toMatch(/^ {2}MCP_PUBLISHER_VERSION=1\.8\.23$/m);
    expect(releaseSh).not.toContain("releases/latest");
    expect(releaseSh).toMatch(
      /"https:\/\/github\.com\/modelcontextprotocol\/registry\/releases\/download\/v\$\{MCP_PUBLISHER_VERSION\}\/mcp-publisher_\$\{OS\}_\$\{ARCH\}\.tar\.gz"/,
    );
    // The official v1.8.23 tarball hashes, all six platforms.
    const hashes = Object.fromEntries(
      [...releaseSh.matchAll(/^ {4}([a-z]+_[a-z0-9]+)\) +MP_SHA256=([0-9a-f]+) ;;$/gm)].map((m) => [m[1], m[2]]),
    );
    expect(hashes).toEqual({
      darwin_amd64: "6f322f40c026617fa52d12fc759a180cb39a1b5faa4f6952d214985cb5dbb734",
      darwin_arm64: "8de65360d7f6334132f71418459eed525932f57f664bfaf1b9923b9df35c3a00",
      linux_amd64: "d338561760933e87af6dfce4673b0b9e76d2bb7b954f8d090a9285a77a2d449c",
      linux_arm64: "e51a5525015dafba9ec38a5a2efc624b9a224c0a5f6263332656b6e7ed53edf8",
      windows_amd64: "69addf31645af2fb8f2ca488efb5176237441f4b18e36f4fd55f9520a8980bcc",
      windows_arm64: "fb9ca557dcdcf13936b50f1ad06049c728d26c0682d99ce1ffc186bdcb2bbdd6",
    });
    // An unknown platform fails closed unless MCP_PUBLISHER names a binary.
    expect(releaseSh).toMatch(/^ {4}\*\) MP_SHA256="" ;;$/m);
    expect(releaseSh).toMatch(
      /else\n {4}\[ -n "\$MP_SHA256" \] \|\| fail "No pinned mcp-publisher checksum for \$\{OS\}\/\$\{ARCH\} -- set MCP_PUBLISHER/,
    );
    // A mismatch refuses before anything is extracted.
    const check = releaseSh.indexOf('if [ "$MP_GOT_SHA" != "$MP_SHA256" ]; then');
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(releaseSh.indexOf('tar xzf "$MP_TMP/mp.tar.gz"'));
    expect(releaseSh).toContain("refusing to install it");
    // A hash that cannot be computed reaches that message instead of set -e.
    expect(releaseSh).toContain('MP_GOT_SHA=$(mp_sha256 "$MP_TMP/mp.tar.gz") || true');
    // Cached or fresh, the binary must report the pinned version.
    expect(releaseSh).toMatch(/\*"mcp-publisher \$\{MCP_PUBLISHER_VERSION\} "\*\) ;;/);
  });

  it("reuses a cached mcp-publisher only at an os/arch path with a sidecar naming the pinned hash", () => {
    expect(releaseSh).toMatch(
      /MP="\$HOME\/\.local\/bin\/mcp-publisher-v\$\{MCP_PUBLISHER_VERSION\}-\$\{OS\}_\$\{ARCH\}"/,
    );
    expect(releaseSh).toMatch(/MP_SIDECAR="\$\{MP\}\.sha256"/);
    expect(releaseSh).toMatch(/\[ "\$\(sed -n 's\/\^tarball=\/\/p' "\$MP_SIDECAR"\)" = "\$MP_SHA256" \]/);
    expect(releaseSh).toMatch(/\[ "\$\(sed -n 's\/\^binary=\/\/p' "\$MP_SIDECAR"\)" = "\$\(mp_sha256 "\$MP"\)" \]/);
    expect(releaseSh).toMatch(
      /printf 'tarball=%s\\nbinary=%s\\n' "\$MP_SHA256" "\$\(mp_sha256 "\$MP"\)" > "\$MP_SIDECAR"/,
    );
    // The sidecar is written only after the tarball hash check.
    expect(releaseSh.indexOf('if [ "$MP_GOT_SHA" != "$MP_SHA256" ]; then')).toBeLessThan(
      releaseSh.indexOf('> "$MP_SIDECAR"'),
    );
    // Windows arch comes from the environment: x64 Git Bash on ARM64 says x86_64.
    expect(releaseSh).not.toMatch(/^\s*ARCH=\$\(uname -m/m);
    expect(releaseSh).toMatch(/ARCH=\$\(mcp_publisher_arch "\$OS" "\$\(uname -m\)" "\$\{PROCESSOR_ARCHITEW6432:-\}"/);
  });

  // Args: os, uname -m, PROCESSOR_ARCHITEW6432, PROCESSOR_ARCHITECTURE,
  // PROCESSOR_IDENTIFIER.
  it.each([
    [
      "Git Bash under x64 emulation on ARM64",
      ["windows", "x86_64", "", "AMD64", "ARMv8 (64-bit) Family 8 Model 1"],
      "arm64",
    ],
    ["native ARM64 Windows", ["windows", "x86_64", "", "ARM64", "ARMv8 (64-bit)"], "arm64"],
    ["WOW64 on ARM64", ["windows", "i686", "ARM64", "x86", "ARMv8 (64-bit)"], "arm64"],
    ["x64 Windows", ["windows", "x86_64", "", "AMD64", "Intel64 Family 6 Model 154"], "amd64"],
    ["linux aarch64", ["linux", "aarch64", "", "", ""], "arm64"],
    ["linux x86_64", ["linux", "x86_64", "", "", ""], "amd64"],
    ["darwin arm64", ["darwin", "arm64", "", "", ""], "arm64"],
    ["darwin x86_64", ["darwin", "x86_64", "", "", ""], "amd64"],
  ])("mcp_publisher_arch: %s", (_label, args, expected) => {
    const { status, stdout } = runShell(releaseSh, ["mcp_publisher_arch"], 'mcp_publisher_arch "$@"', args);
    expect(status).toBe(0);
    expect(stdout).toBe(expected);
  });
});

describe("release.sh MCP Registry credential", () => {
  // aws-mcp v2.7.6: `gh auth token` gave a gho_ token, the registry answered
  // 401 "This type of token is not accepted" -- after npm and the GitHub
  // release. A classic PAT in MCP_REGISTRY_TOKEN is the one supported route.
  it("is checked in pre-flight, before step 1, and again at step 7", () => {
    const preflight = releaseSh.indexOf("if [ -f server.json ]; then\n  resolve_registry_auth\n");
    expect(preflight, "pre-flight no longer resolves the registry credential").toBeGreaterThanOrEqual(0);
    expect(releaseSh.indexOf("resolve_registry_auth() {"), "called before it is defined").toBeLessThan(preflight);
    expect(preflight, "resolved after step 1").toBeLessThan(releaseSh.indexOf('step 1 "'));
    expect(releaseSh).toMatch(/if ! registry_token_accepted "\$MCP_REGISTRY_LOGIN_TOKEN"; then/);
    expect(releaseSh).toMatch(/^ {2}\[\[ "\$1" =~ \^ghp_\[A-Za-z0-9\]\+\$ \]\]$/m);
    // Re-resolved at step 7 (house rule: re-read at each step boundary).
    const step7 = releaseSh.indexOf('step 7 "Publish to MCP Registry"');
    expect(step7).toBeGreaterThan(0);
    expect(releaseSh.indexOf("\n  resolve_registry_auth\n", step7), "step 7 does not re-resolve").toBeGreaterThan(
      step7,
    );
    // No gh-token fallback: it yields a refused credential.
    expect(releaseSh).not.toMatch(/=\$\(gh auth token/);
    expect(releaseSh).not.toMatch(/MCP_REGISTRY_TOKEN:=/);
    expect(releaseSh).not.toMatch(/^\s*MCP_REGISTRY_TOKEN=/m);
  });

  // Behavioural, run in bash: a `ghp_*` glob accepted a bare "ghp_" and a
  // token with a trailing CR (a CRLF line in ~/.bash_profile), which passed
  // pre-flight and then failed the login after npm and the GitHub release had
  // shipped. The token goes through the environment: Cygwin/MSYS bash drops a
  // trailing CR from argv.
  it.each([
    ["a real-shaped classic PAT", `ghp_${"A1b2C3d4E5".repeat(3)}xyzzy0`, 0],
    ["a bare ghp_", "ghp_", 1],
    ["a classic PAT with a trailing CR", `ghp_${"A1b2C3d4E5".repeat(3)}xyzzy0\r`, 1],
    ["a classic PAT with a trailing space", `ghp_${"A1b2C3d4E5".repeat(3)}xyzzy0 `, 1],
    ["a gho_ OAuth token", `gho_${"A1b2C3d4E5".repeat(3)}xyzzy0`, 1],
    ["a fine-grained github_pat_ token", "github_pat_11AAAAAAA0abcdefghijkl_mnopqrstuvwxyz", 1],
    ["an empty value", "", 1],
  ])("registry_token_accepted: %s", (_label, token, expected) => {
    const { status } = runShell(
      releaseSh,
      ["registry_token_accepted"],
      'registry_token_accepted "$RELEASE_TEST_TOKEN"',
      [],
      { RELEASE_TEST_TOKEN: token },
    );
    expect(status).toBe(expected);
  });
});

describe("release.sh resume after the push", () => {
  // A resume after the push: origin/main moving past the release commit made
  // pre-flight fail ("main is not up to date"), and pulling moved HEAD off the
  // tag, so the resume could not run at all. With v$VERSION on origin at HEAD,
  // only origin/main containing HEAD is required, and step 4 pushes nothing.
  it("needs only origin/main to contain HEAD when the tag is on origin at HEAD, and skips the push", () => {
    const body = shellFunction(releaseSh, "assert_up_to_date_with_origin");
    expect(body).toMatch(
      /if release_tag_pushed_at_head; then\n {4}if ! git merge-base --is-ancestor HEAD origin\/main; then/,
    );
    expect(body.indexOf("release_tag_pushed_at_head")).toBeLessThan(body.indexOf("local_head=$(git rev-parse HEAD)"));
    const tagCheck = shellFunction(releaseSh, "release_tag_pushed_at_head");
    expect(tagCheck).toMatch(/git ls-remote --tags origin "refs\/tags\/v\$\{VERSION\}"/);
    expect(tagCheck).toMatch(/\[ "\$\(git rev-parse "v\$\{VERSION\}\^\{commit\}"\)" = "\$\(git rev-parse HEAD\)" \]/);
    // Pre-flight runs the check, before step 1.
    const call = releaseSh.indexOf("\nassert_up_to_date_with_origin\n");
    expect(call).toBeGreaterThan(releaseSh.indexOf("assert_up_to_date_with_origin() {"));
    expect(call).toBeLessThan(releaseSh.indexOf('step 1 "'));
    // Step 4 re-reads both conditions and skips the push.
    const step4 = releaseSh.indexOf('step 4 "Push to origin"');
    expect(step4).toBeGreaterThan(0);
    const skip = releaseSh
      .slice(step4)
      .search(
        /if release_tag_pushed_at_head && git merge-base --is-ancestor HEAD origin\/main; then\n {2}info "[^"]*nothing to push"/,
      );
    expect(skip).toBeGreaterThan(0);
    expect(step4 + skip).toBeLessThan(releaseSh.indexOf("git push origin main --follow-tags", step4));
  });

  // The same check, run in bash against a scratch clone and its bare origin.
  it("release_tag_pushed_at_head is true only for a pushed tag, the same object on origin, naming HEAD", () => {
    const dir = mkdtempSync(join(tmpdir(), "tfcwd-resume-"));
    try {
      const script = [
        "set -e",
        'cd "$1"',
        "git init -q --bare origin.git",
        "git init -q -b main work && cd work",
        "git config user.email t@example.com && git config user.name t && git config commit.gpgsign false && git config tag.gpgsign false",
        "git remote add origin ../origin.git",
        "git commit -q --allow-empty -m one",
        "VERSION=1.0.0",
        "git tag -a v1.0.0 -m v1.0.0",
        "release_tag_pushed_at_head && echo pushed-before || echo unpushed",
        "git push -q origin main --follow-tags",
        "release_tag_pushed_at_head && echo pushed || echo unpushed-after",
        "git commit -q --allow-empty -m two",
        "release_tag_pushed_at_head && echo still-at-head || echo moved",
        "git checkout -q --detach v1.0.0",
        "git tag -d v1.0.0 >/dev/null && git tag -a v1.0.0 -m other",
        "release_tag_pushed_at_head && echo same-object || echo other-object",
        "VERSION=2.0.0",
        "release_tag_pushed_at_head && echo has-2 || echo no-2",
      ].join("\n");
      const { status, stdout } = runShell(releaseSh, ["release_tag_pushed_at_head"], script, [dir]);
      expect(status).toBe(0);
      expect(stdout.split(/\r?\n/)).toEqual(["unpushed", "pushed", "moved", "other-object", "no-2"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("release.sh runs from the workstation only", () => {
  // Releases run end-to-end from the workstation; there is no CI mode to hand
  // a publish off to, and none of its dead branches should come back.
  it("has no CI mode: no IS_CI, release.yml hand-off, GITHUB_REF_NAME version or --provenance publish", () => {
    expect(releaseSh).not.toMatch(
      /IS_CI|release\.yml|GITHUB_REF_NAME|NODE_AUTH_TOKEN|--provenance|gh run (list|watch)|\.github\/workflows/,
    );
    expect(releaseSh).not.toMatch(/github actions|oidc|attestation/i);
  });

  it("has no GitHub Actions workflow to hand a release to", () => {
    expect(existsSync(resolve(repoRoot, ".github", "workflows"))).toBe(false);
  });
});

describe("release.sh registry login", () => {
  // Lines that are not comments: what the shell runs or prints.
  const code = releaseSh
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
  const logins = code.split("\n").filter((line) => /"\$MP" login github/.test(line));

  // `login github -token <PAT>` put the PAT in the process list for as long as
  // the login ran. mcp-publisher reads MCP_GITHUB_TOKEN when -token is empty
  // (cmd/publisher/auth/github-at.go, v1.3.6 through the pinned v1.8.23).
  it("hands the checked token over in MCP_GITHUB_TOKEN on every login, never as -token", () => {
    // The first login and the refresh before each retry.
    expect(logins.length).toBe(2);
    for (const login of logins) {
      expect(login).toMatch(/^\s*MCP_GITHUB_TOKEN="\$MCP_REGISTRY_LOGIN_TOKEN" mcp_bounded "\$MP" login github /);
    }
    // No -token (or --token) on any command line or printed hint.
    expect(code).not.toMatch(/login github -{1,2}token/);
    expect(code).not.toMatch(/-{1,2}token </);
  });

  // The login line exactly as release.sh writes it, run against a stand-in
  // mcp-publisher: an assignment in front of the shell function mcp_bounded
  // has to reach the process it runs, with and without timeout(1), and the
  // token must not be among its arguments.
  // timeout(1) is coreutils: stock macOS has none, so that case runs only
  // where bash can find it.
  const hasTimeout = spawnSync("bash", ["-c", "command -v timeout"]).status === 0;
  it.each([
    ["without timeout(1)", ""],
    ...(hasTimeout ? [["through timeout(1)", "timeout"]] : []),
  ])("delivers the token in the environment, not argv, %s", (_label, timeoutBin) => {
    const login = (logins[0] ?? "").replace(/>\/dev\/null.*$/, "").trim();
    expect(login).toMatch(/^MCP_GITHUB_TOKEN=/);
    const dir = mkdtempSync(join(tmpdir(), "tfcwd-login-"));
    try {
      const fake = join(dir, "fake-mcp-publisher").replace(/\\/g, "/");
      writeFileSync(fake, '#!/bin/sh\necho "env=${MCP_GITHUB_TOKEN:-unset} args=$*"\n');
      const script = [
        "set -euo pipefail",
        "MCP_TIMEOUT_READY=1",
        `MCP_TIMEOUT_BIN='${timeoutBin}'`,
        "MCP_PUBLISH_TIMEOUT_S=60",
        "MCP_PUBLISH_KILL_AFTER_S=5",
        `MP='${fake}'`,
        'chmod +x "$MP"',
        login,
        'echo "after=${MCP_GITHUB_TOKEN:-unset}"',
      ].join("\n");
      const { status, stdout } = runShell(releaseSh, ["mcp_bounded"], script, [], {
        MCP_GITHUB_TOKEN: "",
        MCP_REGISTRY_LOGIN_TOKEN: "ghp_FakeToken123",
      });
      expect(status).toBe(0);
      expect(stdout).toContain("env=ghp_FakeToken123 args=login github");
      expect(stdout).not.toMatch(/args=.*ghp_/);
      // Scoped to the one command: the release script's own shell keeps none.
      expect(stdout).toContain("after=unset");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
