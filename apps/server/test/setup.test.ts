import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Box } from "../src/providers/index.ts";
import { prepareVm, setupStamp, startT3, t3Port, type VmCredentials } from "../src/vm/runtime.ts";

// A curl that logs every URL and answers only GitHub CLI release downloads, with a fake gh of the asked version,
// and only when GH_DOWNLOADS is set. Everything else fails, as GitHub's API does for anonymous calls from boxd.
const fakeCurl = `#!/bin/bash
for url; do :; done
echo "$url" >> "$CURL_LOG"
case "$url" in
  https://github.com/cli/cli/releases/download/*)
    [ -n "\${GH_DOWNLOADS:-}" ] || exit 22
    version="\${url##*/gh_}"; version="\${version%%_linux*}"
    dir="$(mktemp -d)"; mkdir -p "$dir/gh/bin"
    printf '#!/bin/sh\\necho "gh version %s (test)"\\n' "$version" > "$dir/gh/bin/gh"; chmod +x "$dir/gh/bin/gh"
    tar -cz -C "$dir" gh ;;
  *) exit 22 ;;
esac
`;

// An npm that logs what it was asked to install and leaves each agent CLI in the prefix. The first BROKEN of those
// do not run, as npm leaves a package when the download of its native binary fails.
const fakeNpm = [
  "#!/bin/bash",
  'echo "$*" >> "$NPM_LOG"',
  "prefix=",
  "while [ $# -gt 0 ]; do",
  '  case "$1" in',
  '    --prefix) prefix="$2"; shift ;;',
  "    @openai/codex|@anthropic-ai/claude-code)",
  '      name=codex; [ "$1" = @openai/codex ] || name=claude',
  '      mkdir -p "$prefix/bin" "$prefix/lib/node_modules/$1"',
  '      count=$(cat "$NPM_LOG.broken" 2>/dev/null || echo 0)',
  '      if [ "$count" -lt "${BROKEN:-0}" ]; then echo $((count + 1)) > "$NPM_LOG.broken"; code=1; else code=0; fi',
  '      printf \'#!/bin/sh\\nexit %s\\n\' "$code" > "$prefix/bin/$name"; chmod +x "$prefix/bin/$name" ;;',
  "  esac",
  "  shift",
  "done",
  "",
].join("\n");

let dir: string;
let t3: ReturnType<typeof Bun.serve>;
let t3Up: boolean;
/** Every command run on the fake VM, its stdin and what it printed. */
let runs: { command: string; stdin?: string; stdout: string; stderr: string }[];
let env: Record<string, string>;

/** The VM's /workspace, moved into the temporary folder, and T3's port to the fake T3 server. */
const local = (text: string) => text.replaceAll("/workspace", dir).replaceAll(`127.0.0.1:${t3Port}/`, `127.0.0.1:${t3.port}/`);

/** A VM whose commands run here in bash. Files the program writes are base64, so they are moved into `dir` too. */
const box = {
  run: async (command: string, options: { stdin?: string } = {}) => {
    const stdin = local(options.stdin ?? "").replace(
      /(<<'VMBRIDGE_FILE'\n)([A-Za-z0-9+/=\n]*)(VMBRIDGE_FILE)/g,
      (_, start: string, data: string, end: string) => `${start}${Buffer.from(local(Buffer.from(data, "base64").toString())).toString("base64")}\n${end}`,
    );
    // Not spawnSync: the program calls the fake T3 server, which answers on this event loop.
    const run = Bun.spawn(["bash", "-c", local(command)], { stdin: Buffer.from(stdin), env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text(), run.exited]);
    runs.push({ command, stdin: options.stdin, stdout, stderr });
    return { ok: exitCode === 0, exitCode, stdout, stderr, output: stdout + stderr };
  },
  files: { read: async (path: string) => readFileSync(local(path), "utf8") },
} as unknown as Box;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vmbridge-setup-"));
  t3Up = false;
  runs = [];
  t3 = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => (t3Up ? Response.json({ orchestrationProtocolVersion: 2 }) : new Response(null, { status: 503 })),
  });
  const bin = join(dir, "bin");
  mkdirSync(bin);
  // t3 and codex are on the image; claude is not.
  for (const [name, text] of Object.entries({ curl: fakeCurl, npm: fakeNpm, t3: "#!/bin/sh\n", codex: "#!/bin/sh\n" })) {
    writeFileSync(join(bin, name), text);
    chmodSync(join(bin, name), 0o755);
  }
  // The binary itself: a version manager's shim may need more of the environment than these tests give it.
  symlinkSync(Bun.spawnSync(["node", "-p", "process.execPath"]).stdout.toString().trim(), join(bin, "node"));
  // Only the fakes and the system's own tools, so agent CLIs installed on this machine do not count.
  env = { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, CURL_LOG: join(dir, "curl.log"), NPM_LOG: join(dir, "npm.log") };
});
afterEach(() => {
  t3.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

const log = (name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8").trim().split("\n") : []);
const vmFile = (path: string) => join(dir, ".vmbridge", path);

describe("VM setup", () => {
  test("on a Kubi VM, installs the agents' screen tools and registers them with Claude Code, Codex and OpenCode", async () => {
    // The screen has xdotool and scrot; sudo only records what it was asked.
    for (const [name, text] of Object.entries({ xdotool: "#!/bin/sh\n", scrot: "#!/bin/sh\n", sudo: '#!/bin/sh\necho "$*" >> "$SUDO_LOG"\n' })) {
      writeFileSync(join(dir, "bin", name), text);
      chmodSync(join(dir, "bin", name), 0o755);
    }
    env.SUDO_LOG = join(dir, "sudo.log");
    const kubiBox = { ...box, id: "scr_1" } as unknown as Box;
    mkdirSync(vmFile("claude"), { recursive: true });
    // What Claude Code keeps there itself, and a server the user added.
    writeFileSync(vmFile("claude/.claude.json"), JSON.stringify({ numStartups: 3, mcpServers: { mine: { type: "stdio", command: "mine" } } }));
    const claude = () => JSON.parse(readFileSync(vmFile("claude/.claude.json"), "utf8")) as { numStartups: number; mcpServers: Record<string, { args?: string[] }> };

    await prepareVm(kubiBox, "1.0.0", { screen: { kubiKey: "kubi_agents" } }, "fingerprint");
    expect(runs.at(-1)!.stderr).not.toContain("Could not set up the browser and desktop tools");
    expect(log("npm.log")).toContain("install -g --prefix /workspace/.vmbridge/npm --no-audit --no-fund --loglevel=error @playwright/mcp@0.0.86".replace("/workspace", dir));
    expect(claude().numStartups).toBe(3);
    expect(Object.keys(claude().mcpServers)).toEqual(["mine", "browser", "desktop", "kubi"]);
    expect(claude().mcpServers.desktop!.args).toEqual(["/workspace/.vmbridge/desktop-mcp.cjs".replace("/workspace", dir), "scr_1"]);
    expect(log("sudo.log")).toEqual([`-n install -D -m 644 ${dir}/.vmbridge/codex-system.toml /etc/codex/config.toml`]);
    const vmEnv = readFileSync(vmFile("env"), "utf8");
    expect(vmEnv).toContain("export KUBI_API_KEY='kubi_agents'");
    expect(vmEnv).toContain(`export OPENCODE_CONFIG='${dir}/.vmbridge/opencode.json'`);
    // Only the env file holds the key.
    for (const file of ["browser-mcp.sh", "desktop-mcp.cjs", "opencode.json", "codex-system.toml", "claude/.claude.json"]) {
      expect(readFileSync(vmFile(file), "utf8")).not.toContain("kubi_agents");
    }

    // As npm would leave it, so later connects skip the install.
    mkdirSync(vmFile("npm/lib/node_modules/@playwright/mcp"), { recursive: true });
    writeFileSync(vmFile("npm/lib/node_modules/@playwright/mcp/package.json"), '{"version":"0.0.86"}');

    // The key is removed: Kubi's own server goes, a copy the user changed stays.
    const changed = { ...claude().mcpServers, kubi: { type: "http", url: "https://mcp.trykubi.com", headers: { Authorization: "Bearer kubi_mine" } } };
    await prepareVm(kubiBox, "1.0.0", { screen: {} }, "fingerprint");
    expect(Object.keys(claude().mcpServers)).toEqual(["mine", "browser", "desktop"]);
    expect(claude().mcpServers.desktop!.args).toEqual(["/workspace/.vmbridge/desktop-mcp.cjs".replace("/workspace", dir)]);
    expect(readFileSync(vmFile("env"), "utf8")).not.toContain("KUBI_API_KEY=");
    writeFileSync(vmFile("claude/.claude.json"), JSON.stringify({ mcpServers: changed }));
    await prepareVm(kubiBox, "1.0.0", { screen: {} }, "fingerprint");
    expect(Object.keys(claude().mcpServers)).toContain("kubi");
    expect(log("npm.log").filter((line) => line.includes("@playwright/mcp"))).toHaveLength(1);
  });

  test("other VMs get no screen tools", async () => {
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    for (const file of ["browser-mcp.sh", "desktop-mcp.cjs", "opencode.json", "codex-system.toml", "claude/.claude.json"]) expect(existsSync(vmFile(file))).toBe(false);
    expect(readFileSync(vmFile("env"), "utf8")).not.toMatch(/KUBI_API_KEY=|OPENCODE_CONFIG=/);
    expect(log("npm.log").join("\n")).not.toContain("@playwright/mcp");
  });

  test("finishes without the GitHub CLI when GitHub refuses its download", async () => {
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    expect(runs.at(-1)!.stderr).toContain("Could not install the GitHub CLI");
    expect(existsSync(vmFile("gh"))).toBe(false);
    expect(readdirSync(vmFile("")).filter((name) => name.startsWith("gh."))).toEqual([]);
    expect(log("curl.log").filter((url) => url.includes("api.github.com"))).toEqual([]);
  });

  test("installs the pinned GitHub CLI from its release download, without GitHub's API, once", async () => {
    env.GH_DOWNLOADS = "1";
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    const urls = log("curl.log");
    expect(urls).toHaveLength(1);
    expect(urls[0]).toMatch(/^https:\/\/github\.com\/cli\/cli\/releases\/download\/v[\d.]+\/gh_[\d.]+_linux_(amd64|arm64)\.tar\.gz$/);
    expect(Bun.spawnSync([vmFile("gh/bin/gh"), "--version"]).stdout.toString()).toStartWith("gh version ");

    // Setup runs again, and finds the pinned gh already there.
    rmSync(vmFile("setup-stamp"));
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    expect(log("curl.log")).toHaveLength(1);
  });

  test("installs only what is missing, then skips setup until the T3 version changes", async () => {
    // OpenCode's CLI installs in the background, and may or may not have started by the time the log is read.
    const installs = () => log("npm.log").filter((line) => !line.includes("@opencode/cli@"));
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    expect(installs()).toEqual([expect.stringMatching(/ t3@1\.0\.0$/), expect.stringMatching(/ @anthropic-ai\/claude-code$/)]);
    expect(readFileSync(vmFile("setup-stamp"), "utf8")).toBe(setupStamp("1.0.0"));

    await prepareVm(box, "1.0.0", {}, "fingerprint");
    expect(installs()).toHaveLength(2);
    expect(log("curl.log")).toHaveLength(1);

    await prepareVm(box, "1.0.1", {}, "fingerprint");
    // Claude Code went in with the first setup and still runs, so only T3 is installed.
    expect(installs().slice(2)).toEqual([expect.stringMatching(/ t3@1\.0\.1$/)]);
    expect(readFileSync(vmFile("setup-stamp"), "utf8")).toBe(setupStamp("1.0.1"));
  });

  test("T3's runtime downloads while npm installs the agent CLIs, and setup waits for both", async () => {
    // A launcher that takes a moment to download, and an npm that notes when it runs. Each writes to the same log.
    writeFileSync(join(dir, "bin", "t3"), '#!/bin/sh\necho "t3 start" >> "$NPM_LOG"; sleep 1; echo "t3 done" >> "$NPM_LOG"\n');
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    const order = log("npm.log").filter((line) => !line.includes("@opencode/cli@")).map((line) => line.replace(/^install .* /, "npm "));
    expect(order.toSorted()).toEqual(["npm @anthropic-ai/claude-code", "npm t3@1.0.0", "t3 done", "t3 start"]);
    // The download starts once T3 is installed, and the agents' install starts before it ends.
    expect(order.indexOf("npm t3@1.0.0")).toBeLessThan(order.indexOf("t3 start"));
    expect(order.indexOf("npm @anthropic-ai/claude-code")).toBeLessThan(order.indexOf("t3 done"));
    expect(readFileSync(vmFile("setup-stamp"), "utf8")).toBe(setupStamp("1.0.0"));
  }, 15_000);

  test("an agent CLI npm left without its binary is installed again, and setup fails if it still does not run", async () => {
    const claudeInstalls = () => log("npm.log").filter((line) => line.endsWith(" @anthropic-ai/claude-code"));
    env.BROKEN = "1";
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    expect(claudeInstalls()).toHaveLength(2);
    expect(Bun.spawnSync([vmFile("npm/bin/claude"), "--version"]).exitCode).toBe(0);
    expect(readFileSync(vmFile("setup-stamp"), "utf8")).toBe(setupStamp("1.0.0"));

    // Broken every time: setup stops before its stamp, so the next connect runs it again.
    rmSync(join(dir, "npm.log.broken"));
    rmSync(vmFile("npm/bin/claude"));
    env.BROKEN = "9";
    await expect(prepareVm(box, "1.0.1", {}, "fingerprint")).rejects.toThrow();
    expect(runs.at(-1)!.stderr).toContain("@anthropic-ai/claude-code installed but does not run, twice.");
    expect(claudeInstalls()).toHaveLength(4);
    expect(readFileSync(vmFile("setup-stamp"), "utf8")).toBe(setupStamp("1.0.0"));
  });

  test("a T3 runtime download cut off partway is tried once more", async () => {
    // Fails the first time, as the launcher does when the connection drops, then works.
    writeFileSync(join(dir, "bin", "t3"), `#!/bin/sh\n[ -e "${dir}/tried" ] && exit 0\ntouch "${dir}/tried"; echo "t3: terminated" >&2; exit 1\n`);
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    expect(runs.at(-1)!.stderr).toContain("t3: terminated");
    expect(readFileSync(vmFile("setup-stamp"), "utf8")).toBe(setupStamp("1.0.0"));
  });

  test("one exec writes the sign-ins from stdin and reports T3, its sign-ins and the skills manifest", async () => {
    const credentials: VmCredentials = {
      github: { token: "github_pat_secret", login: "octo", name: "Octo Cat", email: "octo@example.test" },
      claudeOAuthToken: "claude-secret",
    };
    await prepareVm(box, "1.0.0", credentials, "fingerprint");
    // As T3 and skills would leave them.
    t3Up = true;
    mkdirSync(vmFile("t3"));
    writeFileSync(vmFile("t3/credentials"), "fingerprint");
    writeFileSync(vmFile("t3/version"), "1.0.0\n");
    writeFileSync(vmFile("skills.json"), '{"fingerprint":"f1","skills":{}}');
    runs = [];

    const prepared = await prepareVm(box, "1.0.0", credentials, "fingerprint");
    expect(runs).toHaveLength(1);
    // The sign-ins travel on stdin, never in the command line.
    expect(runs[0]!.command).toBe("bash -s");
    expect(readFileSync(vmFile("git-credentials"), "utf8")).toBe("https://octo:github_pat_secret@github.com\n");
    expect(readFileSync(vmFile("env"), "utf8")).toContain("export CLAUDE_CODE_OAUTH_TOKEN='claude-secret'");
    expect(prepared).toEqual({
      codexAuth: null,
      skillsManifest: '{"fingerprint":"f1","skills":{}}',
      t3: { descriptor: '{"orchestrationProtocolVersion":2}', credentials: "fingerprint", version: "1.0.0" },
    });
  });

  test("switches OpenCode on in T3 with an OpenCode sign-in, keeping what the user set", async () => {
    const settings = () => JSON.parse(readFileSync(vmFile("t3/userdata/settings.json"), "utf8"));
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    expect(existsSync(vmFile("t3/userdata/settings.json"))).toBe(false);

    await prepareVm(box, "1.0.0", { opencodeApiKey: "opencode-secret" }, "fingerprint");
    expect(settings()).toEqual({ providerInstances: { opencode: { driver: "opencode", enabled: true } } });

    // A VM whose user changed other settings, then switched OpenCode off in T3.
    const changed = { defaultThreadEnvMode: "worktree", providerInstances: { opencode: { driver: "opencode", enabled: false } } };
    writeFileSync(vmFile("t3/userdata/settings.json"), JSON.stringify(changed));
    await prepareVm(box, "1.0.0", { opencodeApiKey: "opencode-secret" }, "fingerprint");
    expect(settings()).toEqual(changed);

    // Other settings stay when OpenCode is switched on.
    writeFileSync(vmFile("t3/userdata/settings.json"), JSON.stringify({ defaultThreadEnvMode: "worktree" }));
    await prepareVm(box, "1.0.0", { opencodeApiKey: "opencode-secret" }, "fingerprint");
    expect(settings()).toEqual({ defaultThreadEnvMode: "worktree", providerInstances: { opencode: { driver: "opencode", enabled: true } } });
  });

  test("keeps a Codex sign-in the VM refreshed later than VM Bridge's, and hands it back", async () => {
    const auth = (refreshed: string) => JSON.stringify({ last_refresh: refreshed, tokens: { refresh_token: refreshed } });
    await prepareVm(box, "1.0.0", { codexAuthJson: auth("2026-01-01T00:00:00Z") }, "fingerprint");
    expect(readFileSync(vmFile("codex/auth.json"), "utf8")).toBe(auth("2026-01-01T00:00:00Z"));

    // Codex on the VM refreshed on its own.
    writeFileSync(vmFile("codex/auth.json"), auth("2026-01-02T00:00:00Z"));
    const kept = await prepareVm(box, "1.0.0", { codexAuthJson: auth("2026-01-01T00:00:00Z") }, "fingerprint");
    expect(kept.codexAuth).toBe(auth("2026-01-02T00:00:00Z"));
    expect(readFileSync(vmFile("codex/auth.json"), "utf8")).toBe(auth("2026-01-02T00:00:00Z"));

    // VM Bridge refreshed since: the VM gets its file.
    const replaced = await prepareVm(box, "1.0.0", { codexAuthJson: auth("2026-01-03T00:00:00Z") }, "fingerprint");
    expect(replaced.codexAuth).toBeNull();
    expect(readFileSync(vmFile("codex/auth.json"), "utf8")).toBe(auth("2026-01-03T00:00:00Z"));
    expect(readdirSync(vmFile("codex"))).toEqual(["auth.json"]);
  });

  /** What every command printed, with base64 words decoded too, as an encoded secret is still one. */
  const printed = () =>
    runs.flatMap(({ stdout, stderr }) => [stdout, stderr, ...`${stdout} ${stderr}`.split(/\s+/).map((word) => Buffer.from(word, "base64").toString())]).join("\n");

  test("a Codex sign-in the VM refreshed is never printed, as a provider may keep what commands print", async () => {
    const auth = (refreshed: string, token: string) => JSON.stringify({ last_refresh: refreshed, tokens: { refresh_token: token } });
    await prepareVm(box, "1.0.0", { codexAuthJson: auth("2026-01-01T00:00:00Z", "codex-old") }, "fingerprint");
    writeFileSync(vmFile("codex/auth.json"), auth("2026-01-02T00:00:00Z", "codex-secret"));
    const kept = await prepareVm(box, "1.0.0", { codexAuthJson: auth("2026-01-01T00:00:00Z", "codex-old") }, "fingerprint");

    expect(kept.codexAuth).toContain("codex-secret");
    expect(printed()).not.toContain("codex-secret");
  });

  test("a damaged Codex sign-in on the VM is replaced, and not quoted in an error", async () => {
    const ours = JSON.stringify({ last_refresh: "2026-01-01T00:00:00Z", tokens: { refresh_token: "ours" } });
    await prepareVm(box, "1.0.0", { codexAuthJson: ours }, "fingerprint");
    writeFileSync(vmFile("codex/auth.json"), '{"tokens":{"refresh_token":"codex-secret"}');
    const prepared = await prepareVm(box, "1.0.0", { codexAuthJson: ours }, "fingerprint");

    expect(prepared.codexAuth).toBeNull();
    expect(readFileSync(vmFile("codex/auth.json"), "utf8")).toBe(ours);
    expect(printed()).not.toContain("codex-secret");
  });

  test("a newer Codex sign-in that cannot be read fails the setup, as it may be another account's", async () => {
    const auth = (refreshed: string) => JSON.stringify({ last_refresh: refreshed });
    await prepareVm(box, "1.0.0", { codexAuthJson: auth("2026-01-01T00:00:00Z") }, "fingerprint");
    writeFileSync(vmFile("codex/auth.json"), auth("2026-01-02T00:00:00Z"));
    const unreadable = { ...box, files: { read: async () => Promise.reject(new Error("The download broke off.")) } } as unknown as Box;
    await expect(prepareVm(unreadable, "1.0.0", { codexAuthJson: auth("2026-01-01T00:00:00Z") }, "fingerprint")).rejects.toThrow("Codex sign-in");
  });

  test("a new T3 session token is never printed: it comes back in a file only the VM's user can read, then removed", async () => {
    t3Up = true;
    await prepareVm(box, "1.0.0", {}, "fingerprint");
    writeFileSync(join(dir, "bin", "t3"), "#!/bin/sh\necho t3-session-secret\n");
    const modes: number[] = [];
    const reading = {
      ...box,
      files: {
        read: async (path: string) => {
          if (path.includes("/t3-session-")) modes.push(statSync(local(path)).mode & 0o777);
          return readFileSync(local(path), "utf8");
        },
      },
    } as unknown as Box;
    const server = await startT3(reading, null);

    expect(server.token).toBe("t3-session-secret");
    expect(modes).toEqual([0o600]);
    expect(printed()).not.toContain("t3-session-secret");
    expect(readdirSync(vmFile("")).filter((name) => name.startsWith("t3-session-"))).toEqual([]);
  });
});
