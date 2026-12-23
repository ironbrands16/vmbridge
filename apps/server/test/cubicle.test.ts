import { describe, expect, test } from "bun:test";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import type { ExecInput, OutputChunk } from "@opencoredev/sandbox-sdk/provider";
import { boxName, cubicleNative } from "../src/providers/cubicle-native.ts";
import { providers } from "../src/providers/index.ts";
import { sdkDriver } from "../src/providers/sdk.ts";

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: string;
}

/** `bytes` is a finished output stream. `open` is one that never ends, as a running command's does not. `after` holds the answer. */
type Answer = { status?: number; json?: unknown; bytes?: string; open?: true; after?: Promise<void> };

/** A fake Cubicle API: `route` answers each call, and every call is recorded. */
function fakeCubicle(route: (call: Call) => Answer, key = () => "cbk_secret", idleMs?: number) {
  const calls: Call[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const body = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : String(init?.body ?? "");
    const call = { method: init?.method ?? "GET", path: url.pathname.replace(/^\/v1/, ""), query: url.searchParams, headers: new Headers(init?.headers), body };
    calls.push(call);
    const answer = route(call);
    await answer.after;
    if (answer.open) {
      const signal = init?.signal;
      return new Response(new ReadableStream<Uint8Array>({ start: (controller) => signal?.addEventListener("abort", () => controller.error(signal.reason)) }));
    }
    if (answer.bytes !== undefined) return new Response(answer.bytes, { status: 200, headers: { "content-type": "application/octet-stream" } });
    if (answer.status === 204) return new Response(null, { status: 204 });
    return Response.json(answer.json ?? {}, { status: answer.status ?? 200 });
  };
  return { calls, provider: cubicleNative(key, fetch, idleMs) };
}

const box = (state: string, labels: Record<string, string> = {}) => ({
  id: "box-1",
  name: "vmb-vm-1",
  org: { id: "org-1", name: "acme" },
  createdBy: { id: "key-1", identity: "vmbridge" },
  baseImage: "debian-cloud",
  isDesktop: false,
  size: "default",
  labels,
  state,
  failure: null,
  createdAt: "2026-12-22T10:00:00Z",
});
const command = (state: string, exitCode: number | null = null) => ({ id: "cmd-1", state, exitCode, failure: null, startedAt: "2026-12-22T10:00:01Z" });
const done = { ...command("complete", 0), stdout: "", stderr: "" };
const refused = (status: number, code: string, more: Record<string, unknown> = {}) => ({ status, json: { error: { code, message: "Cubicle's own words.", ...more } } });

/** Runs a command through the driver and collects what it prints. */
async function run(provider: ReturnType<typeof cubicleNative>, input: Partial<ExecInput> = {}) {
  const chunks: OutputChunk[] = [];
  const result = await provider.exec("box-1", { command: "echo hi", cwd: "/workspace", env: {}, timeoutMs: 60_000, onChunk: (chunk) => chunks.push(chunk), ...input });
  return { result, chunks };
}

describe("Cubicle Boxes", () => {
  test("a new Box gets the size, VM Bridge's labels, a name from its key, a 60 minute idle pause and /workspace", async () => {
    const labels = { vmbridge: "b1", "sandbox-sdk": "1", "sandbox-sdk-key": "vm-1" };
    const { calls, provider } = fakeCubicle((call) => {
      if (call.method === "GET" && call.path === "/boxes") return { json: { items: [], next: null } };
      if (call.path === "/boxes/box-1/commands") return { json: done };
      return { json: box("running", labels) };
    });
    const driver = sdkDriver({ id: "cubicle", provider, sleep: "pause", create: { idleTimeoutMs: 60 * 60_000 } });
    const created = await driver.create({ key: "vm-1", size: providers.cubicle.sizes[1]!, labels: { vmbridge: "b1" }, ports: [3773] });

    expect(created.id).toBe("box-1");
    const create = calls.find((call) => call.method === "POST" && call.path === "/boxes")!;
    expect(create.headers.get("authorization")).toBe("Bearer cbk_secret");
    expect(JSON.parse(create.body)).toMatchObject({ name: "vmb-vm-1", size: "default", baseImage: "debian-cloud", labels, pauseOnIdleSeconds: 3600 });
    const setup = calls.find((call) => call.path === "/boxes/box-1/commands")!;
    expect(JSON.parse(setup.body).argv[2]).toContain("sudo -n install -d");
  });

  test("a Box from a base snapshot boots from its disk and is given its labels again", async () => {
    const { calls, provider } = fakeCubicle((call) => (call.path === "/boxes/box-1/commands" ? { json: done } : { json: box("running") }));
    await provider.create({ key: "vm-2", labels: { vmbridge: "b1" }, from: "snap-1" });

    const body = JSON.parse(calls[0]!.body);
    expect(body).toMatchObject({ snapshotId: "snap-1", includeMemory: false, labels: { vmbridge: "b1", "sandbox-sdk-key": "vm-2" } });
    expect(body.baseImage).toBeUndefined();
  });

  test("a size the plan does not allow is refused with what to do about it, and nothing is left behind", async () => {
    const { calls, provider } = fakeCubicle(() => refused(403, "plan_required"));
    const error = await provider.create({ key: "vm-1", labels: {}, size: { cpu: 16, memoryMb: 32 * 1024, diskGb: 160 } }).catch((cause: unknown) => cause);

    expect(error).toBeInstanceOf(SandboxError);
    expect((error as SandboxError).code).toBe("quota");
    expect((error as SandboxError).message).toContain("Pick a smaller VM size or upgrade the plan");
    expect(calls).toHaveLength(1);
  });

  test("a size Cubicle does not have is refused before anything is created", async () => {
    const { calls, provider } = fakeCubicle(() => ({ json: box("running") }));
    await expect(provider.create({ key: "vm-1", labels: {}, size: { cpu: 3, memoryMb: 8 * 1024 } })).rejects.toMatchObject({ code: "unsupported" });
    expect(calls).toHaveLength(0);
  });

  test("only a running Box counts as running, so VM Bridge never connects to one still starting", async () => {
    const states = ["running", "starting", "paused", "pausing", "unknown", "failed"];
    const { provider } = fakeCubicle(() => ({ json: { items: states.map((state, index) => ({ ...box(state), id: `box-${index}` })), next: null } }));
    expect((await provider.list({})).map((info) => info.state)).toEqual(["running", "paused", "paused", "paused", "paused", "stopped"]);
  });

  test("a Box that is being deleted is gone", async () => {
    const { provider } = fakeCubicle(() => ({ json: box("deleting") }));
    await expect(provider.connect("box-1")).rejects.toMatchObject({ code: "not_found" });
  });

  test("keys that are not valid Box names still get one each", () => {
    expect(boxName("1a2b3c4d5e6f")).toBe("vmb-1a2b3c4d5e6f");
    expect(boxName("User:42")).toMatch(/^vmb-user-42-[0-9a-f]{8}$/);
    expect(boxName("user-42")).not.toBe(boxName("User:42"));
    expect(boxName("x".repeat(200))).toMatch(/^[a-z0-9][a-z0-9-]{0,62}$/);
  });
});

describe("Cubicle commands", () => {
  test("the command and its environment go up as a file, so Cubicle's command history shows neither", async () => {
    const { calls, provider } = fakeCubicle((call) => {
      if (call.method === "PUT") return { json: {} };
      if (call.path.endsWith("/stdout")) return { bytes: "hi\n" };
      if (call.path.endsWith("/stderr")) return { bytes: "" };
      if (call.method === "POST") return { status: 202, json: command("running") };
      return { json: command("complete", 3) };
    });
    const { result, chunks } = await run(provider, { command: "echo hi; exit 3", env: { GH_TOKEN: "it's secret" } });

    expect(result).toEqual({ exitCode: 3, timedOut: false });
    expect(chunks).toEqual([{ stream: "stdout", text: "hi\n" }]);
    const upload = calls.find((call) => call.method === "PUT")!;
    const path = upload.query.get("path")!;
    expect(path).toStartWith("/tmp/.sandbox-sdk/exec/");
    expect(upload.body).toBe(`rm -f -- '${path}'\nexport GH_TOKEN='it'\\''s secret'\ncd -- '/workspace' || exit 1\necho hi; exit 3\n`);
    const start = JSON.parse(calls.find((call) => call.method === "POST")!.body);
    expect(start).toEqual({ argv: ["bash", path], timeoutSeconds: 120 });
  });

  test("stdin too big for the request goes up as a file the command reads and removes", async () => {
    const { calls, provider } = fakeCubicle((call) => {
      if (call.path.endsWith("/stdout") || call.path.endsWith("/stderr")) return { bytes: "" };
      if (call.method === "POST") return { status: 202, json: command("running") };
      return { json: command("complete", 0) };
    });
    const stdin = "x".repeat(40_000);
    await run(provider, { command: "cat", stdin });

    const [input, script] = calls.filter((call) => call.method === "PUT");
    expect(input!.body).toBe(stdin);
    expect(script!.body).toContain(`exec < '${input!.query.get("path")}'`);
    expect(JSON.parse(calls.find((call) => call.method === "POST")!.body).stdin).toBeUndefined();
  });

  test("a delete refused while a snapshot is stored or used pauses the Box and is done only once the Box is gone", async () => {
    let deletes = 0;
    const { calls, provider } = fakeCubicle((call) => {
      // Cubicle refuses the pause as well while it still takes the snapshot.
      if (call.path.endsWith("/pause")) return deletes === 1 ? refused(409, "conflict", { reason: "box_busy" }) : { json: box("pausing") };
      if (call.method !== "DELETE") return { json: box("running") };
      deletes++;
      return deletes > 3 ? { status: 204 } : refused(409, "conflict", { reason: deletes === 1 ? "box_busy" : "in_use" });
    });
    const deleting = provider.destroy("box-1");
    await Bun.sleep(100);
    // Still on record at the caller, and still listed, while Cubicle holds the Box.
    expect(await Promise.race([deleting.then(() => "done"), Bun.sleep(1).then(() => "waiting")])).toBe("waiting");
    expect(deletes).toBe(1);
    await deleting;
    expect(deletes).toBe(4);
    const pauses = calls.filter((call) => call.path.endsWith("/pause"));
    // Asked again after the refusal, and not once it worked.
    expect(pauses).toHaveLength(2);
    expect(JSON.parse(pauses[0]!.body)).toMatchObject({ includeMemory: false });
  }, 15_000);

  test("a snapshot still used to make a Box is deleted once that is done", async () => {
    let deletes = 0;
    const { provider } = fakeCubicle((call) => {
      if (call.method !== "DELETE") return refused(404, "not_found");
      return ++deletes === 1 ? refused(409, "conflict", { reason: "in_use" }) : { status: 204 };
    });
    expect(await provider.deleteSnapshot("snap-1")).toBe(true);
    expect(deletes).toBe(2);
  }, 15_000);

  test("a delete refused for another reason fails", async () => {
    const { provider } = fakeCubicle(() => refused(403, "forbidden"));
    await expect(provider.destroy("box-1")).rejects.toBeInstanceOf(SandboxError);
  });

  test("a Box that never runs is deleted, and creating fails", async () => {
    const { calls, provider } = fakeCubicle((call) => {
      if (call.method === "POST" && call.path === "/boxes") return { json: box("creating") };
      if (call.method === "DELETE") return { status: 204 };
      return { json: { ...box("failed"), failure: "no room on the host" } };
    });
    await expect(provider.create({ key: "vm-1", labels: {} })).rejects.toBeInstanceOf(SandboxError);
    expect(JSON.parse(calls.find((call) => call.method === "POST")!.body).wait).toBeUndefined();
    expect(calls.some((call) => call.method === "DELETE" && call.path === "/boxes/box-1")).toBe(true);
  });

  test("a command stopped while its file goes up is never started", async () => {
    const stop = new AbortController();
    const { calls, provider } = fakeCubicle((call) => {
      if (call.method === "PUT") stop.abort();
      return { json: {} };
    });
    const { result } = await run(provider, { signal: stop.signal });
    expect(result).toEqual({ exitCode: null, timedOut: true });
    expect(calls.some((call) => call.path === "/boxes/box-1/commands")).toBe(false);
    expect(calls.some((call) => call.method === "DELETE")).toBe(true);
  });

  test("an upload that hangs ends when the command's time is up, and the command is never started", async () => {
    const { calls, provider } = fakeCubicle((call) => (call.method === "PUT" ? { open: true } : { json: {} }));
    const { result } = await run(provider, { timeoutMs: 50 });
    expect(result).toEqual({ exitCode: null, timedOut: true });
    expect(calls.some((call) => call.path === "/boxes/box-1/commands")).toBe(false);
  });

  test("a command that ends just before its cancel still counts as stopped, and its file is removed", async () => {
    const { calls, provider } = fakeCubicle((call) => {
      if (call.path.endsWith("/stdout") || call.path.endsWith("/stderr")) return { open: true };
      if (call.path.endsWith("/cancel")) return refused(409, "conflict", { reason: "command_ended" });
      if (call.method === "GET") return { json: command("complete", 0) };
      return { json: command("running") };
    });
    const { result } = await run(provider, { command: "sleep 600", timeoutMs: 20 });
    expect(result).toEqual({ exitCode: null, timedOut: true });
    expect(calls.some((call) => call.method === "DELETE")).toBe(true);
  });

  test("stdin that doubles in size as JSON goes up as a file", async () => {
    const { calls, provider } = fakeCubicle((call) => (call.method === "POST" ? { status: 202, json: done } : call.method === "GET" && !call.path.includes("/commands/") ? { json: {} } : call.method === "GET" && call.path.endsWith("cmd-1") ? { json: done } : { bytes: "" }));
    await run(provider, { command: "cat", stdin: "\\".repeat(20_000) });
    expect(calls.filter((call) => call.method === "PUT").length).toBe(2);
    expect(JSON.parse(calls.find((call) => call.method === "POST")!.body).stdin).toBeUndefined();
  });

  test("a start Cubicle accepted but never answered is found by its script and cancelled", async () => {
    let script = "";
    let cancelled = false;
    const { provider } = fakeCubicle((call) => {
      if (call.method === "PUT") script = call.query.get("path") ?? script;
      if (call.path.endsWith("/cancel")) cancelled = true;
      if (call.method === "POST" && call.path === "/boxes/box-1/commands") return refused(500, "internal");
      if (call.method === "GET" && call.path === "/boxes/box-1/commands") return { json: { items: [{ ...command("running"), argv: ["bash", script] }], next: null } };
      if (call.method === "GET") return { json: command("cancelled") };
      return { json: {} };
    });
    await expect(run(provider)).rejects.toBeInstanceOf(SandboxError);
    expect(cancelled).toBe(true);
  });

  test("a start that ran out of time is not called stopped while its command may still run", async () => {
    let script = "";
    const { provider } = fakeCubicle((call) => {
      if (call.method === "PUT") script = call.query.get("path") ?? script;
      if (call.method === "POST" && call.path === "/boxes/box-1/commands") return { open: true };
      if (call.path.endsWith("/cancel")) return refused(403, "forbidden");
      if (call.method === "GET" && call.path === "/boxes/box-1/commands") return { json: { items: [{ ...command("running"), argv: ["bash", script] }], next: null } };
      if (call.method === "GET") return refused(403, "forbidden");
      return { json: {} };
    });
    await expect(run(provider, { timeoutMs: 50 })).rejects.toBeInstanceOf(SandboxError);
  });

  /** A Box whose start never answers, with `newer` commands in its history before the one that was sent, if any. */
  const unanswered = (newer: number, listed: boolean) => {
    let script = "";
    const cancelled: string[] = [];
    const fake = fakeCubicle((call) => {
      if (call.method === "PUT") script = call.query.get("path") ?? script;
      if (call.method === "POST" && call.path === "/boxes/box-1/commands") return { open: true };
      if (call.path.endsWith("/cancel")) cancelled.push(call.path);
      if (call.method === "GET" && call.path === "/boxes/box-1/commands") {
        const createdAt = new Date().toISOString();
        const others = Array.from({ length: newer }, (_, index) => ({ ...command("running"), id: `other-${index}`, argv: ["bash", `/tmp/other-${index}`], createdAt }));
        // Two pages, as Cubicle answers a long history.
        const second = call.query.toString().includes("page-2");
        if (listed && !second) return { json: { items: others, next: "page-2" } };
        return { json: { items: listed ? [{ ...command("running"), argv: ["bash", script], createdAt }] : others, next: null } };
      }
      if (call.method === "GET") return { json: command("cancelled") };
      return { json: {} };
    });
    return { ...fake, cancelled };
  };

  test("a start that ran out of time is found and cancelled behind many newer commands", async () => {
    const { provider, cancelled } = unanswered(50, true);
    const { result } = await run(provider, { timeoutMs: 50 });
    expect(result).toEqual({ exitCode: null, timedOut: true });
    expect(cancelled).toEqual(["/boxes/box-1/commands/cmd-1/cancel"]);
  });

  test("a start that ran out of time and is not in the history is an error, as the command may still arrive", async () => {
    const { provider, cancelled } = unanswered(3, false);
    await expect(run(provider, { timeoutMs: 50 })).rejects.toMatchObject({ code: "timeout" });
    expect(cancelled).toEqual([]);
  });

  test("a delete that hangs does not hold up a command that was stopped", async () => {
    const { provider } = fakeCubicle((call) => {
      if (call.path.endsWith("/stdout") || call.path.endsWith("/stderr") || call.method === "DELETE") return { open: true };
      if (call.method === "GET") return { json: command("cancelled") };
      return { json: command("running") };
    });
    const started = Date.now();
    const { result } = await run(provider, { command: "sleep 600", timeoutMs: 20 });
    expect(result).toEqual({ exitCode: null, timedOut: true });
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 15_000);

  test("a start Cubicle refuses is reported as that, without a search of the command history", async () => {
    const { calls, provider } = fakeCubicle((call) => {
      if (call.method === "PUT") return { json: {} };
      if (call.method === "POST" && call.path.endsWith("/commands")) return { ...refused(409, "conflict", { reason: "box_not_running" }), after: Bun.sleep(80) };
      return { json: { items: [], next: null } };
    });
    // Its time is up by the time the refusal arrives, which must not turn it into a timeout.
    await expect(run(provider, { timeoutMs: 60 })).rejects.toBeInstanceOf(SandboxError);
    expect(calls.some((call) => call.method === "GET" && call.path.endsWith("/commands"))).toBe(false);
  });

  test("a cancel Cubicle refuses is tried once, not twice", async () => {
    let cancels = 0;
    const { provider } = fakeCubicle((call) => {
      if (call.method === "PUT") return { json: {} };
      if (call.path.endsWith("/cancel")) return (cancels++, refused(403, "forbidden"));
      if (call.method === "POST") return { status: 201, json: command("running") };
      if (call.path.endsWith("/stdout") || call.path.endsWith("/stderr")) return { open: true };
      return refused(403, "forbidden");
    });
    await expect(run(provider, { timeoutMs: 50 })).rejects.toBeInstanceOf(SandboxError);
    expect(cancels).toBe(1);
  });

  test("a command past its timeout is cancelled, and is over before the call returns", async () => {
    let cancelled = false;
    let readsAfterCancel = 0;
    const { calls, provider } = fakeCubicle((call) => {
      if (call.path.endsWith("/stdout") || call.path.endsWith("/stderr")) return { open: true };
      if (call.path.endsWith("/cancel")) cancelled = true;
      if (call.method === "POST") return { status: 202, json: command("running") };
      // Still running on the first read after the cancel, as a command that takes a moment to die is.
      if (call.method === "GET") return { json: command(cancelled && ++readsAfterCancel > 1 ? "cancelled" : "running") };
      return { json: {} };
    });
    const { result } = await run(provider, { command: "sleep 600", timeoutMs: 20 });

    expect(result).toEqual({ exitCode: null, timedOut: true });
    expect(cancelled).toBe(true);
    expect(readsAfterCancel).toBeGreaterThan(1);
    // The script is removed too, in case the command was stopped before it could remove itself.
    expect(calls.some((call) => call.method === "DELETE" && call.path === "/boxes/box-1/files")).toBe(true);
  });

  test("a command Cubicle ended, as a pause does, is an error and not a result", async () => {
    const { provider } = fakeCubicle((call) => {
      if (call.path.endsWith("/stdout") || call.path.endsWith("/stderr")) return { bytes: "" };
      if (call.method === "POST") return { status: 202, json: command("running") };
      if (call.method === "GET") return { json: { ...command("failed"), failure: "The Box was paused." } };
      return { json: {} };
    });
    await expect(run(provider)).rejects.toMatchObject({ code: "provider", message: expect.stringContaining("The Box was paused.") });
  });
});

describe("Cubicle previews", () => {
  const preview = (token: string) => ({ port: 3773, url: "https://p-abc.preview.cubicle.sh", token, browserUrl: "https://p-abc.preview.cubicle.sh/#t", createdAt: "2026-12-22T10:00:00Z", expiresAt: null });

  test("a port's preview is made once, because making it again would replace the token open connections use", async () => {
    let made = 0;
    const { provider } = fakeCubicle(() => ({ status: 201, json: preview(`token-${++made}`) }));
    const [first, second] = await Promise.all([provider.previewUrl("box-1", 3773), provider.previewUrl("box-1", 3773)]);

    expect(first).toEqual({ url: "https://p-abc.preview.cubicle.sh", headers: { "X-Cubicle-Preview-Token": "token-1" } });
    expect(second).toBe(first);
    expect(made).toBe(1);
  });

  test("sleep and wake each make the preview again, so a token replaced elsewhere is picked up", async () => {
    let made = 0;
    const { provider } = fakeCubicle((call) => (call.path.endsWith("/previews") ? { status: 201, json: preview(`token-${++made}`) } : { json: box(call.path.endsWith("/pause") ? "paused" : "running") }));
    const token = async () => (await provider.previewUrl("box-1", 3773)).headers!["X-Cubicle-Preview-Token"];
    expect(await token()).toBe("token-1");
    await provider.pause("box-1");
    expect(await token()).toBe("token-2");
    // A Box Cubicle paused by itself is only ever resumed.
    await provider.resume("box-1");
    expect(await token()).toBe("token-3");
    expect(await token()).toBe("token-3");
  });

  test("a preview still being made when the VM sleeps cannot replace the one made after it", async () => {
    let made = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const { provider } = fakeCubicle((call) => {
      if (!call.path.endsWith("/previews")) return { json: box(call.path.endsWith("/pause") ? "paused" : "running") };
      const token = ++made;
      return { status: 201, json: preview(`token-${token}`), after: token === 1 ? held : undefined };
    });
    const early = provider.previewUrl("box-1", 3773);
    await Bun.sleep(5);
    await provider.pause("box-1");
    await provider.resume("box-1");
    const late = provider.previewUrl("box-1", 3773);
    await Bun.sleep(20);
    // The second is not asked for until the first has been answered.
    expect(made).toBe(1);
    release();
    await early;
    expect((await late).headers).toEqual({ "X-Cubicle-Preview-Token": "token-2" });
    expect(made).toBe(2);
  });

  test("an API key changed while a preview waits its turn does not make that preview twice", async () => {
    let key = "cbk_1";
    let made = 0;
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const { provider } = fakeCubicle(
      () => {
        const token = ++made;
        return { status: 201, json: preview(`token-${token}`), after: token === 1 ? held : undefined };
      },
      () => key,
    );
    const first = provider.previewUrl("box-1", 3773);
    await Bun.sleep(5);
    key = "cbk_2";
    const waiting = provider.previewUrl("box-1", 3773);
    key = "cbk_3";
    release();
    await first;
    expect((await waiting).headers).toEqual({ "X-Cubicle-Preview-Token": "token-2" });
    expect((await provider.previewUrl("box-1", 3773)).headers).toEqual({ "X-Cubicle-Preview-Token": "token-2" });
    expect(made).toBe(2);
  });

  test("a pause Cubicle refuses keeps the preview, as open connections still use its token", async () => {
    let made = 0;
    const { provider } = fakeCubicle((call) => (call.path.endsWith("/previews") ? { status: 201, json: preview(`token-${++made}`) } : refused(403, "forbidden")));
    const first = await provider.previewUrl("box-1", 3773);
    await expect(provider.pause("box-1")).rejects.toBeInstanceOf(SandboxError);
    expect(await provider.previewUrl("box-1", 3773)).toBe(first);
  });

  test("a new API key makes the preview again, as the old key's token stops working with it", async () => {
    let key = "cbk_old";
    let made = 0;
    const { calls, provider } = fakeCubicle(() => ({ status: 201, json: preview(`token-${++made}`) }), () => key);
    await provider.previewUrl("box-1", 3773);
    key = "cbk_new";
    const again = await provider.previewUrl("box-1", 3773);

    expect(again.headers).toEqual({ "X-Cubicle-Preview-Token": "token-2" });
    expect(calls.map((call) => call.headers.get("authorization"))).toEqual(["Bearer cbk_old", "Bearer cbk_new"]);
  });
});

describe("Cubicle files", () => {
  test("a download that stops arriving is given up", async () => {
    const { provider } = fakeCubicle(() => ({ open: true }), undefined, 30);
    await expect(provider.files.read("box-1", "/workspace/a")).rejects.toMatchObject({ code: "timeout" });
  });

  test("the SDK's own cleanup after a stopped command is given up when it hangs", async () => {
    const { provider } = fakeCubicle((call) => (call.path.endsWith("/commands") ? { open: true } : { json: box("running") }));
    const started = Date.now();
    await expect(provider.files.remove("box-1", "/tmp/.sandbox-sdk/runs/1", { recursive: true })).rejects.toBeInstanceOf(SandboxError);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, 15_000);

  test("a path through a file is a missing file, and a file the VM's user may not read is not a refused key", async () => {
    const code = async (status: number, name: string, errno: string) => {
      const { provider } = fakeCubicle(() => refused(status, name, { errno }));
      return provider.files.read("box-1", "/x").then(() => "read", (error: SandboxError) => error.code);
    };
    expect(await code(404, "not_found", "ENOTDIR")).toBe("file_not_found");
    expect(await code(403, "forbidden", "EACCES")).toBe("provider");
    expect(await code(403, "forbidden", "EPERM")).toBe("provider");
  });

  test("a missing file is told apart from a missing Box", async () => {
    const { provider } = fakeCubicle((call) => (call.query.get("path") === "/nope" ? refused(404, "not_found", { errno: "ENOENT" }) : refused(404, "not_found")));
    await expect(provider.files.stat("box-1", "/nope")).rejects.toMatchObject({ code: "file_not_found" });
    await expect(provider.connect("box-gone")).rejects.toMatchObject({ code: "not_found" });
  });
});
