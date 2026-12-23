import {
  Cubicle, CubicleApiError, CubicleBoxError, CubicleConnectionError, CubicleError, CubicleTimeoutError,
  type BoxInfo, type BoxSize, type Command, type Fetch, type FileInfo as CubicleFile,
} from "@cubicle-hq/sdk";
import { SandboxError, type ErrorCode } from "@opencoredev/sandbox-sdk";
import type { CreateInput, ExecInput, ExecResult, FileInfo, Preview, Provider, SandboxInfo } from "@opencoredev/sandbox-sdk/provider";

/**
 * Cubicle (cubicle.sh) through `@cubicle-hq/sdk`, which only uses `fetch`, so the same driver runs on Bun and on
 * Cloudflare Workers. A sandbox is a Box: a VM with its own kernel, from the headless `debian-cloud` image. Commands
 * and files run as the `cubicle` user, who has passwordless sudo.
 */

const keyLabel = "sandbox-sdk-key";
const baseImage = "debian-cloud";
/** Where each command's script, and stdin too big for the request, wait until the command starts. */
const execDir = "/tmp/.sandbox-sdk/exec";
/** Cubicle's longest command. Commands VM Bridge gives no timeout get this one. */
const maxCommandSeconds = 7 * 24 * 60 * 60;
/** How much longer than VM Bridge's own timeout Cubicle's is, so VM Bridge's fires first and Cubicle's only if it is gone. */
const timeoutMarginSeconds = 60;
/** stdin up to this many bytes goes in the request, whose JSON body is at most 64 KiB. More goes up as a file. */
const inlineStdinBytes = 32 * 1024;
/** How long a command may take to end once its output has, or once it was cancelled. */
const settleMs = 60_000;
/** Removing a command's files gets this long, so a slow delete never holds up a command that was stopped. */
const cleanupMs = 5000;
/** A download is given up when no more of the file arrives for this long. The SDK only limits the wait for its start. */
const downloadIdleMs = 30_000;
/** How far Cubicle's clock may be from this one when looking for a command by when it was sent. */
const clockSkewMs = 5 * 60_000;
// How long a new Box may take to run: Cubicle's own limits, 15 minutes when a snapshot's disk is copied first.
const bootMs = 5 * 60_000;
const busyMs = 15 * 60_000;
const busyStepMs = 3000;
const copyMs = 15 * 60_000;
/** Deadline for one of the driver's own commands in the VM, such as `mkdir`. */
const ownCommandSeconds = 60;

const sizes: Record<BoxSize, { cpu: number; memoryMb: number; diskGb: number }> = {
  small: { cpu: 2, memoryMb: 4 * 1024, diskGb: 40 },
  default: { cpu: 4, memoryMb: 8 * 1024, diskGb: 40 },
  large: { cpu: 8, memoryMb: 16 * 1024, diskGb: 80 },
  xlarge: { cpu: 16, memoryMb: 32 * 1024, diskGb: 160 },
};

const fail = (message: string, code: ErrorCode, sandboxId?: string, retryable = false) =>
  new SandboxError(message, { code, provider: "cubicle", sandboxId, retryable });

/** Refused only for now: a snapshot is still being stored, or a Box is still being made from it. */
const isBusy = (cause: unknown) => cause instanceof CubicleApiError && (cause.reason === "box_busy" || cause.reason === "in_use");

const errno = (cause: CubicleApiError) => (typeof cause.detail.errno === "string" ? cause.detail.errno : undefined);

function apiCode(cause: CubicleApiError): ErrorCode {
  if (cause.status === 401) return "auth";
  if (cause.status === 402 || cause.status === 429) return "quota";
  if (cause.status === 403) {
    // A file the VM's user may not touch, not a refused API key.
    if (errno(cause) === "EACCES" || errno(cause) === "EPERM") return "provider";
    if (cause.code === "plan_required" || cause.code === "quota_exceeded" || cause.code === "box_create_disabled") return "quota";
    return cause.code === "blocked" ? "unavailable" : "auth";
  }
  if (cause.status === 404) return errno(cause) === "ENOENT" || errno(cause) === "ENOTDIR" ? "file_not_found" : "not_found";
  // Every conflict, such as a Box that is not running or is busy with a snapshot. `sdkDriver` tries a wake again on this code.
  if (cause.status === 400 || cause.status === 409 || cause.status === 413) return "invalid_argument";
  if (cause.status === 503) return "unavailable";
  if (cause.status === 504) return "timeout";
  return "provider";
}

/** What to tell the user when the plan or the account, not VM Bridge, is why Cubicle said no. */
function apiMessage(cause: CubicleApiError) {
  if (cause.status === 401) return "Cubicle refused the API key. Check it, or create a new one at https://app.cubicle.sh.";
  if (cause.code === "plan_required") return "Your Cubicle plan does not allow this. Pick a smaller VM size or upgrade the plan at https://app.cubicle.sh.";
  if (cause.code === "quota_exceeded") return "Your Cubicle plan's limit is reached. Delete a VM or a snapshot, or upgrade the plan at https://app.cubicle.sh.";
  if (cause.code === "billing_required") return "Cubicle needs a payment method or credit on the account: https://app.cubicle.sh.";
  if (cause.code === "capacity") return "Cubicle has no room for this VM right now. Try again later.";
  return `Cubicle refused the request (HTTP ${cause.status} ${cause.reason ?? cause.code}): ${cause.message}`;
}

function mapError(cause: unknown, sandboxId?: string): SandboxError {
  if (cause instanceof SandboxError) return cause;
  if (cause instanceof CubicleApiError) {
    const code = apiCode(cause);
    const retryable = cause.status === 429 || cause.code === "capacity" || isBusy(cause) || cause.reason === "retry";
    return fail(apiMessage(cause), code, sandboxId, retryable);
  }
  if (cause instanceof CubicleTimeoutError) return fail(`Cubicle took too long: ${cause.message}`, "timeout", sandboxId);
  if (cause instanceof CubicleConnectionError) return fail(`Cubicle could not be reached: ${cause.message}`, "unavailable", sandboxId, true);
  if (cause instanceof CubicleBoxError) return fail(`The Cubicle Box failed: ${cause.box.failure ?? cause.message}`, "provider", sandboxId);
  if (cause instanceof CubicleError) return fail(`Cubicle: ${cause.message}`, cause.code === "missing_api_key" ? "auth" : "provider", sandboxId);
  if (cause instanceof Error && cause.name === "AbortError") return fail("The Cubicle request was aborted.", "aborted", sandboxId);
  return fail(`Cubicle request failed: ${cause instanceof Error ? cause.message : "unknown error"}`, "provider", sandboxId);
}

async function call<T>(sandboxId: string | undefined, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (cause) {
    throw mapError(cause, sandboxId);
  }
}

/**
 * Only `running` is reported as running: VM Bridge connects to a sleeping VM it sees running, and a Box that is
 * starting or whose host has not reported (`unknown`) may not be. A `failed` Box boots again when started.
 */
function sandboxState(box: BoxInfo): SandboxInfo["state"] {
  return box.state === "running" ? "running" : box.state === "failed" ? "stopped" : "paused";
}

function sandboxInfo(box: BoxInfo): SandboxInfo {
  const { [keyLabel]: key, ...labels } = box.labels;
  return { id: box.id, key, labels, state: sandboxState(box), createdAt: Date.parse(box.createdAt) };
}

/** A Box name for a key: unique in the organization, so two creates under one key cannot both succeed. */
export function boxName(key: string) {
  const plain = key.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "");
  if (plain === key && plain.length <= 59) return `vmb-${plain}`;
  // A key that loses characters or length gets a hash, so two such keys never share a name.
  let hash = 0x811c9dc5;
  for (let index = 0; index < key.length; index++) hash = Math.imul(hash ^ key.charCodeAt(index), 0x01000193) >>> 0;
  return ["vmb", plain.slice(0, 48).replace(/-+$/, ""), hash.toString(16).padStart(8, "0")].filter(Boolean).join("-");
}

function boxSize(size: CreateInput["size"]): BoxSize | undefined {
  if (size === undefined) return undefined;
  if (typeof size === "string") return size === "medium" ? "default" : size;
  const match = (Object.keys(sizes) as BoxSize[]).find((id) => sizes[id].cpu === size.cpu && sizes[id].memoryMb === size.memoryMb);
  if (!match || (size.diskGb !== undefined && size.diskGb !== sizes[match].diskGb)) {
    throw fail("Cubicle has no Box of this size. It has 2 vCPU with 4 GB, 4 with 8, 8 with 16 and 16 with 32.", "unsupported");
  }
  return match;
}

/**
 * Cubicle reports a snapshot as complete while it still copies it to durable storage, and until that ends it refuses to
 * delete the Box it came from, or the snapshot, as busy. Seen live: after a base snapshot of a new Box, deletes got a 409
 * for about 5 minutes. While a new Box is still being filled from the snapshot the refusal is `in_use` instead.
 * `whileBusy` runs after each refusal, and may fail.
 */
async function unbusy<T>(action: () => Promise<T>, limitMs = busyMs, whileBusy?: () => Promise<void>): Promise<T> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    try {
      return await action();
    } catch (cause) {
      if (!isBusy(cause) || Date.now() >= deadline) throw cause;
      await whileBusy?.().catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, busyStepMs));
    }
  }
}

const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

/**
 * The file a command runs from. Cubicle keeps each command's arguments for 7 days where every member of the
 * organization can read them, and its environment until it ends. So the command and its environment go up as a file only
 * the VM's user can read, which removes itself as it starts. The arguments Cubicle keeps are then only `bash` and the file's path.
 */
export function commandScript(input: Pick<ExecInput, "command" | "cwd" | "env">, self: string, stdinPath?: string) {
  const lines = [`rm -f -- ${quote(self)}`];
  if (stdinPath) lines.push(`exec < ${quote(stdinPath)}`, `rm -f -- ${quote(stdinPath)}`);
  for (const [name, value] of Object.entries(input.env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw fail(`"${name}" is not a valid environment variable name.`, "invalid_argument");
    lines.push(`export ${name}=${quote(value)}`);
  }
  lines.push(`cd -- ${quote(input.cwd)} || exit 1`, input.command, "");
  return lines.join("\n");
}

async function execute(cubicle: Cubicle, id: string, input: ExecInput): Promise<ExecResult> {
  const stopped = { exitCode: null, timedOut: true };
  if (input.signal?.aborted) return stopped;
  // The time a command may take counts from here, so sending its files is part of it.
  const deadline = input.timeoutMs > 0 ? Date.now() + input.timeoutMs : undefined;
  const over = () => input.signal?.aborted === true || (deadline !== undefined && Date.now() >= deadline);
  const commands = cubicle.boxes.commands(id);
  const files = cubicle.boxes.files(id);
  const tag = crypto.randomUUID();
  const script = `${execDir}/${tag}`;

  let stdin = input.stdin;
  let stdinPath: string | undefined;
  if (stdin !== undefined && (stdin.includes("\0") || new TextEncoder().encode(JSON.stringify(stdin)).length > inlineStdinBytes)) {
    stdinPath = `${script}.in`;
    stdin = undefined;
  }
  // A file this does not get to in time stays in the VM, where only the VM's user can read it.
  const discard = async () => {
    const signal = AbortSignal.timeout(cleanupMs);
    await Promise.all([script, stdinPath].map((path) => path && files.remove(path, { signal }).catch(() => {})));
  };

  // Cubicle runs each command in its own session and kills that whole process group when it is cancelled.
  const stop = async (commandId: string) => {
    const refused = await commands.cancel(commandId, { signal: AbortSignal.timeout(settleMs) }).then(() => undefined, (cause: unknown) => cause);
    // Cubicle refuses to cancel a command that ended by itself a moment before. Only one that may still run is an error.
    const ended = await commands.wait(commandId, { timeoutMs: settleMs }).catch(() => undefined);
    if (!ended) throw refused ? mapError(refused, id) : fail("Cubicle did not confirm that the command stopped.", "timeout", id);
  };

  // A start whose answer never arrived may still have been accepted. Its command is found in the Box's history by the
  // script's path, which no other command has, and cancelled, so nothing runs on after the caller was told it failed.
  // The history is newest first, so it is read back to when the command was sent, for at most a minute. Answers whether
  // the command was found and is over: one that is not found may still arrive.
  const cancelUnanswered = async (sentAt: number) => {
    for await (const command of commands.list({ signal: AbortSignal.timeout(settleMs) })) {
      if (command.argv[1] === script) {
        await stop(command.id);
        return true;
      }
      if (Date.parse(command.createdAt) < sentAt - clockSkewMs) return false;
    }
    return false;
  };

  let sentAt: number | undefined;
  let started: Command;
  try {
    // An upload that hangs ends with the command's own time, or when the caller stops it.
    const limits = [input.signal, deadline === undefined ? undefined : AbortSignal.timeout(Math.max(0, deadline - Date.now()))].filter((signal) => signal !== undefined);
    const upload = limits.length > 0 ? { signal: AbortSignal.any(limits) } : undefined;
    const sent = await (async () => {
      if (stdinPath) await files.write(stdinPath, input.stdin!, upload);
      await files.write(script, commandScript(input, script, stdinPath), upload);
    })().then(() => undefined, (cause: unknown) => ({ cause }));
    // Stopped or out of time while its files went up: the command is never started.
    if (over()) {
      await discard();
      return stopped;
    }
    if (sent) throw sent.cause;
    const timeoutSeconds = input.timeoutMs > 0 ? Math.min(maxCommandSeconds, Math.ceil(input.timeoutMs / 1000) + timeoutMarginSeconds) : maxCommandSeconds;
    // The key lets the SDK send the request again after a lost answer without running the command twice.
    sentAt = Date.now();
    started = await commands.start(["bash", script], { stdin, timeoutSeconds, idempotencyKey: tag, signal: upload?.signal });
  } catch (cause) {
    // Its files go first, so a command that still arrives finds nothing to run.
    await discard();
    // Refused outright, so there is no command to look for, and the refusal says more than a timeout.
    if (sentAt !== undefined && cause instanceof CubicleApiError && cause.status < 500) throw mapError(cause, id);
    // Stopped is only reported when the command is confirmed over.
    const settled = sentAt !== undefined && (await cancelUnanswered(sentAt).catch(() => false));
    if (over()) {
      if (settled) return stopped;
      throw fail("The command ran out of time or was stopped before Cubicle confirmed it, so it may still have run.", input.signal?.aborted ? "aborted" : "timeout", id);
    }
    throw mapError(cause, id);
  }

  const cancel = () => stop(started.id).finally(discard);

  const reading = new AbortController();
  const pump = async (stream: "stdout" | "stderr") => {
    const decoder = new TextDecoder();
    for await (const bytes of commands[stream](started.id, { signal: reading.signal })) {
      const text = decoder.decode(bytes, { stream: true });
      if (text) input.onChunk({ stream, text });
    }
    const rest = decoder.decode();
    if (rest) input.onChunk({ stream, text: rest });
  };
  // Both streams end when the command does.
  const output = Promise.all([pump("stdout"), pump("stderr")]).then(() => "ended" as const);

  let interrupt!: () => void;
  const interrupted = new Promise<"interrupted">((resolve) => { interrupt = () => resolve("interrupted"); });
  const timer = deadline === undefined ? undefined : setTimeout(interrupt, Math.max(0, deadline - Date.now()));
  input.signal?.addEventListener("abort", interrupt, { once: true });
  if (input.signal?.aborted) interrupt();

  try {
    if ((await Promise.race([output, interrupted])) === "interrupted") {
      reading.abort();
      void output.catch(() => {});
      await cancel();
      return stopped;
    }
    const ended = await commands.wait(started.id, { timeoutMs: settleMs });
    if (ended.state === "complete") return { exitCode: ended.exitCode, timedOut: false };
    await discard();
    if (ended.state === "timeout" || ended.state === "cancelled") return stopped;
    // A pause, a delete or a host restart ends a running command as failed.
    throw fail(`Cubicle could not finish the command: ${ended.failure ?? ended.state}`, "provider", id);
  } catch (cause) {
    reading.abort();
    void output.catch(() => {});
    if (!(cause instanceof SandboxError)) await cancel().catch(() => {});
    throw mapError(cause, id);
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener("abort", interrupt);
  }
}

function fileInfo(entry: CubicleFile): FileInfo {
  return {
    path: entry.path,
    type: entry.type === "dir" ? "directory" : entry.type === "symlink" ? "symlink" : "file",
    size: entry.size,
    modifiedAt: Date.parse(entry.modifiedAt),
    mode: Number.parseInt(entry.mode, 8),
  };
}

export function cubicleNative(apiKey: () => string, fetch?: Fetch, idleMs = downloadIdleMs) {
  let current: { key: string; cubicle: Cubicle } | undefined;
  // A preview's token is given once, when it is made, and making it again replaces the token every open connection
  // uses. So each port's preview is made once and kept until the VM sleeps or wakes, when no connection is open, or the
  // API key changes. A token replaced outside VM Bridge, as in Cubicle's dashboard, is then made again too.
  const previews = new Map<string, Promise<Preview>>();
  // The last request to make each port's preview. The next one waits for it: a forgotten request that reached Cubicle
  // late would replace the newer token.
  const making = new Map<string, Promise<unknown>>();
  const forget = (id: string) => {
    for (const name of previews.keys()) if (name.startsWith(`${id}:`)) previews.delete(name);
  };
  const client = () => {
    const key = apiKey();
    if (current?.key !== key) {
      // Tokens made with a key stop working when the key is revoked.
      previews.clear();
      current = { key, cubicle: new Cubicle({ apiKey: key, fetch }) };
    }
    return current.cubicle;
  };

  /** One of the driver's own commands in the VM. Its arguments hold paths only, never file contents or secrets. */
  const own = (id: string, script: string, args: string[] = [], signal?: AbortSignal) =>
    call(id, async () => {
      const result = await client().boxes.exec(id, ["sh", "-c", script, "sh", ...args], { timeoutSeconds: ownCommandSeconds, signal });
      if (result.exitCode !== 0) throw fail(`Cubicle command failed (${result.exitCode}): ${result.stderr.trim().slice(0, 300)}`, "provider", id);
      return result.stdout;
    });

  /** Reads a whole file, for as long as more of it keeps arriving. */
  const download = async (id: string, path: string) => {
    const idle = new AbortController();
    const stream = await client().boxes.files(id).read(path, { format: "stream", signal: idle.signal });
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      for (;;) {
        timer = setTimeout(() => idle.abort(), idleMs);
        const { done, value } = await reader.read();
        clearTimeout(timer);
        if (done) return new Uint8Array(Buffer.concat(chunks));
        chunks.push(value);
      }
    } catch {
      throw idle.signal.aborted ? fail(`Cubicle stopped sending ${path}.`, "timeout", id, true) : fail(`The download of ${path} from Cubicle broke off.`, "unavailable", id, true);
    } finally {
      clearTimeout(timer);
    }
  };

  const list = (labels: Record<string, string>) =>
    call(undefined, async () => {
      const found: SandboxInfo[] = [];
      for await (const box of client().boxes.list({ labels, limit: 200 })) found.push(sandboxInfo(box));
      return found;
    });

  return {
    name: "cubicle",
    // The Box name comes from the key and is unique in the organization.
    keyMode: "exact",
    commandShell: "bash",
    capabilities: new Set(["pause", "snapshot", "snapshot-delete", "size"] as const),

    /** The key's identity, so a wrong key or a read-only one is refused before any VM is made. */
    verify: () =>
      call(undefined, async () => {
        const me = await client().me();
        if (me.apiKey?.scope === "read") throw fail("This Cubicle API key can only read. Make one with write access.", "auth");
      }),

    async create(input) {
      input.signal?.throwIfAborted();
      // Refused, never dropped: Cubicle has no hard lifetime, no network policy and no environment set at create.
      if (input.timeoutMs) throw fail("Cubicle has no maximum lifetime for a Box.", "unsupported");
      if (input.network !== undefined && input.network !== "all") throw fail("Cubicle has no network policy for a Box.", "unsupported");
      if (Object.keys(input.env ?? {}).length > 0) throw fail("Cubicle sets no environment at create.", "unsupported");
      const size = boxSize(input.size);
      // Asked for without waiting, so the Box's ID is known before it boots and a boot that fails or takes too long
      // still ends with the Box deleted.
      const box = await call(undefined, () =>
        client().boxes.create(
          {
            name: input.key ? boxName(input.key) : undefined,
            // A Box made from a snapshot starts without the snapshot's labels, so they are always given.
            labels: { ...input.labels, ...(input.key ? { [keyLabel]: input.key } : {}) },
            size,
            ...(input.from === undefined ? { baseImage } : { snapshotId: input.from, includeMemory: false }),
            // Cubicle counts commands, file transfers and traffic to previews as activity, and nothing inside the VM.
            pauseOnIdleSeconds: input.idleTimeoutMs ? Math.max(60, Math.ceil(input.idleTimeoutMs / 1000)) : null,
          },
          { wait: false, signal: input.signal },
        ),
      );
      try {
        await call(box.id, () => client().boxes.waitUntilReady(box.id, { timeoutMs: input.from === undefined ? bootMs : copyMs, signal: input.signal }));
        // The SDK runs commands in /workspace, which the `cubicle` user cannot create alone.
        await own(box.id, `sudo -n install -d -o "$(id -u)" -g "$(id -g)" /workspace && mkdir -p ${execDir}`);
        return sandboxInfo(await call(box.id, () => box.info()));
      } catch (error) {
        await unbusy(() => client().boxes.delete(box.id, { wait: false }), 60_000).catch(() => {});
        throw error;
      }
    },

    async find(key) {
      return (await list({ [keyLabel]: key })).find((sandbox) => sandbox.key === key);
    },

    connect: (id) =>
      call(id, async () => {
        const box = await client().boxes.get(id);
        if (box.state === "deleting") throw fail("The Cubicle Box was deleted.", "not_found", id);
        return sandboxInfo(box);
      }),

    list,

    /**
     * Returns once the Box is gone, which can take minutes while Cubicle still stores its snapshot. It is paused
     * meanwhile, without its memory, so it costs nothing and does not count as a running Box.
     */
    async destroy(id) {
      forget(id);
      let paused = false;
      await call(id, () =>
        unbusy(
          () => client().boxes.delete(id),
          busyMs,
          async () => {
            if (paused) return;
            // Refused too while the snapshot is still being taken, so it is asked again until it works.
            await client().boxes.pause(id, { includeMemory: false, wait: false, signal: AbortSignal.timeout(cleanupMs) });
            paused = true;
          },
        ),
      );
    },

    exec: (id, input) => execute(client(), id, input),

    files: {
      // Cubicle's write makes missing parent folders, and moves the finished file into place.
      writeCreatesParents: true,
      read: (id, path) =>
        call(id, async () => {
          try {
            return await download(id, path);
          } catch (cause) {
            // Cubicle reads no symlinks, so a link is followed in the VM first.
            if (!(cause instanceof CubicleApiError) || errno(cause) !== "ELOOP") throw cause;
            return download(id, (await own(id, 'realpath -- "$1"', [path])).trim());
          }
        }),
      async write(id, path, data) {
        await call(id, () => client().boxes.files(id).write(path, data));
      },
      list: (id, path) =>
        call(id, async () => {
          const entries: FileInfo[] = [];
          for await (const entry of client().boxes.files(id).list(path)) entries.push(fileInfo(entry));
          return entries;
        }),
      stat: (id, path) => call(id, async () => fileInfo(await client().boxes.files(id).getInfo(path))),
      async remove(id, path, { recursive }) {
        // The SDK removes its own folder for a command that was stopped before it reports it, and does not mind a failure.
        const signal = path.startsWith("/tmp/.sandbox-sdk/runs/") ? AbortSignal.timeout(cleanupMs) : undefined;
        if (recursive) await own(id, 'rm -rf -- "$1"', [path], signal);
        else await call(id, () => client().boxes.files(id).remove(path));
      },
      async mkdir(id, path) {
        await own(id, 'mkdir -p -- "$1"', [path]);
      },
    },

    previewUrl(id, port) {
      client();
      const name = `${id}:${port}`;
      const made = previews.get(name);
      if (made) return made;
      const before = making.get(name);
      const pending = call(id, async () => {
        await before?.catch(() => {});
        const { boxes } = client();
        // An API key changed during the wait emptied the cache, yet this preview is made with the new key: keep it.
        if (!previews.has(name)) previews.set(name, pending);
        const preview = await boxes.previews(id).create(port);
        // Cubicle's edge removes this header before the request reaches the VM.
        return { url: preview.url, headers: { "X-Cubicle-Preview-Token": preview.token } };
      });
      previews.set(name, pending);
      making.set(name, pending);
      void pending
        .catch(() => {
          if (previews.get(name) === pending) previews.delete(name);
        })
        .finally(() => {
          if (making.get(name) === pending) making.delete(name);
        });
      return pending;
    },

    native: (id) => client().boxes.ref(id),

    async pause(id) {
      await call(id, () => client().boxes.pause(id));
      // Only once it sleeps: a pause that failed leaves connections open that still use the token.
      forget(id);
    },

    async resume(id) {
      // Before the start, so a preview made as soon as the VM runs is kept. Covers a pause Cubicle made on its own.
      forget(id);
      await call(id, () => client().boxes.start(id));
    },

    async snapshot(id, options) {
      if (options?.expiresInMs) throw fail("Cubicle keeps a snapshot until it is deleted.", "unsupported", id);
      // A snapshot without memory is the disk as after a power cut, so what is still in memory is written out first.
      await own(id, "sync");
      const snapshot = await call(id, () => client().boxes.snapshot(id, `vmbridge-${Date.now().toString(36)}`, { includeMemory: false }));
      return { id: snapshot.id };
    },

    async deleteSnapshot(snapshotId) {
      try {
        await unbusy(() => client().snapshots.delete(snapshotId));
        return true;
      } catch (cause) {
        if (cause instanceof CubicleApiError && cause.status === 404) return false;
        throw mapError(cause);
      }
    },
  } satisfies Provider & { verify(): Promise<void> };
}
