import { Boxd, NotFoundError, type Proxy } from "@boxd-sh/sdk";
import { Boxd as BoxdWeb } from "@boxd-sh/sdk/web";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import { boxd } from "@opencoredev/sandbox-sdk/boxd";
import { freestyle } from "@opencoredev/sandbox-sdk/freestyle";
import { instabox } from "@opencoredev/sandbox-sdk/instabox";
import { railway } from "@opencoredev/sandbox-sdk/railway";
import { superserve } from "@opencoredev/sandbox-sdk/superserve";
import type { ProviderId, VmShape, VmSize } from "@vmbridge/contracts";
import { Sandbox } from "railway";
import { agent37Provider } from "./agent37.ts";
import { awsProvider } from "./aws.ts";
import { beadProvider } from "./bead.ts";
import { boatProvider } from "./boat.ts";
import { boxdWeb, useBoxdWeb } from "./boxd-web.ts";
import { cubicleProvider } from "./cubicle.ts";
import { daytonaProvider } from "./daytona.ts";
import { e2bProvider } from "./e2b.ts";
import { kubiProvider } from "./kubi.ts";
import { microsandboxProvider } from "./microsandbox.ts";
import { vastProvider } from "./vast.ts";
import { sleep } from "../runtime.ts";
import { notFound, retryNotFound, sdkDriver } from "./sdk.ts";
import { bySize, required, shape, type Box, type ProviderDefinition } from "./types.ts";

export type { Box, Driver, ProviderDefinition, ProviderState, ScreenStream } from "./types.ts";

const minutes = (count: number) => count * 60_000;

async function ignoreNotFound(request: Promise<unknown>) {
  try {
    await request;
  } catch (error) {
    if (!notFound(error)) throw error;
  }
}

// boxd suspends on its own after this long without traffic, in case VM Bridge is down.
const boxdIdleTimeoutMs = minutes(60);

interface BoxdProxies {
  list(machine: string): Promise<Pick<Proxy, "name" | "domain">[]>;
  create(machine: string, name: string, port: number): Promise<unknown>;
}

/**
 * A route to `port` beside the machine's default one, which T3 holds: boxd's own preview would point the default route
 * at `port`. It is made once and stays with the machine, as pausing keeps it.
 */
async function boxdRoute(proxies: BoxdProxies, machine: string, port: number) {
  const name = `port-${port}`;
  const find = async () => (await proxies.list(machine)).find((proxy) => proxy.name === name);
  let route = await find();
  let made = false;
  if (!route) {
    await proxies.create(machine, name, port);
    route = await find();
    made = true;
  }
  if (!route) throw new Error(`boxd made no route to port ${port}.`);
  const url = `https://${route.domain}`;
  if (made) await reachable(url);
  return { url };
}

/**
 * A new boxd route takes up to about 20 seconds before requests reach it at all. Any answer, even an error for a port
 * nothing listens on yet, means it is in place. Gives up after a minute and leaves the caller to fail as before.
 */
async function reachable(url: string) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const answered = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5000) }).then(
      async (response) => {
        await response.body?.cancel();
        return true;
      },
      () => false,
    );
    if (answered) return;
    await sleep(500);
  }
}

/** boxd over grpc-js, through the SDK's boxd adapter. The default on Bun. */
function boxdGrpcDriver(apiKey: string) {
  const provider = boxd({ apiKey });
  const driver = sdkDriver({
    id: "boxd",
    provider,
    sleep: "pause",
    create: { idleTimeoutMs: boxdIdleTimeoutMs },
    // Listing would otherwise skip sleeping machines, and reading their labels wakes them.
    listSleeping: async () => (await provider.listSleeping()).map(({ id, state }) => ({ id, state })),
    // The SDK has no snapshot delete for boxd, so this uses boxd's own client.
    async deleteCheckpoint(name) {
      const client = new Boxd({ apiKey });
      try {
        await client.snapshots.delete(name);
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error;
      } finally {
        await client.close();
      }
    },
  });
  return {
    ...driver,
    async preview(box: Box, port: number) {
      const client = new Boxd({ apiKey });
      try {
        return await boxdRoute(client.machines.proxies, box.id, port);
      } finally {
        await client.close();
      }
    },
  };
}

/** boxd over gRPC-web, for Workers. Its provider deletes snapshots itself. */
function boxdWebDriver(apiKey: string) {
  const client = new BoxdWeb({ apiKey, timeout: 30_000, maxRetries: 0 });
  const provider = boxdWeb(client, { apiKey });
  const driver = sdkDriver({
    id: "boxd",
    provider,
    sleep: "pause",
    create: { idleTimeoutMs: boxdIdleTimeoutMs },
    listSleeping: provider.listSleeping,
  });
  return { ...driver, preview: (box: Box, port: number) => boxdRoute(client.machines.proxies, box.id, port) };
}

const boxdProvider: ProviderDefinition = {
  id: "boxd",
  label: "boxd",
  website: "https://boxd.sh",
  fields: [{ key: "apiKey", label: "API key", kind: "secret", required: true }],
  features: {
    sleep: "pause",
    keepsDisk: true,
    keepsMemory: true,
  },
  // Each with 100 GB of disk.
  sizes: [shape(1, 4), shape(2, 8), shape(4, 16), shape(8, 32)],
  defaultSize: "2x8",
  open(config) {
    const apiKey = required(config, "apiKey", "boxd API key");
    const driver = useBoxdWeb() ? boxdWebDriver(apiKey) : boxdGrpcDriver(apiKey);
    return { ...driver, create: (input, from) => retryNotFound(() => driver.create(input, from), { signal: input.signal }) };
  },
};

const instaboxProvider: ProviderDefinition = {
  id: "instabox",
  label: "Instabox",
  website: "https://instabox.sh",
  fields: [{ key: "apiKey", label: "API key", kind: "secret", required: true }],
  features: {
    sleep: "pause",
    keepsDisk: true,
    keepsMemory: true,
  },
  // Each plan allows some of these, and Instabox refuses the rest: Free only 4 vCPU, 8 GB, Pro up to 8 vCPU, 16 GB,
  // Builder up to 16 vCPU, 32 GB.
  sizes: [shape(2, 4), shape(4, 8), shape(8, 16), shape(16, 32), shape(32, 64)],
  defaultSize: "4x8",
  open(config) {
    const driver = sdkDriver({
      id: "instabox",
      provider: instabox({ apiKey: required(config, "apiKey", "Instabox API key") }),
      sleep: "pause",
      // Instabox allows 5 to 30 minutes. Use the longest as a safety net behind VM Bridge's own sleep.
      create: { idleTimeoutMs: minutes(30) },
    });
    return {
      ...driver,
      create: (input, from) =>
        driver.create(input, from).catch((error: unknown) => {
          throw instaboxError(error);
        }),
    };
  },
};

/**
 * Instabox answers 429 `quota_exceeded` when the plan has no machine to spare: the free plan allows one, and a
 * suspended machine counts. The SDK words every limit the same vague way, so this one says what to do. It stays a
 * `quota` error, which VM Bridge handles as a full plan.
 */
export function instaboxError(error: unknown) {
  const planFull = error instanceof SandboxError && error.code === "quota" && String(error.cause).includes('"providerCode":"quota_exceeded"');
  if (!planFull) return error;
  return new SandboxError("Your Instabox plan's machine limit is reached. Delete a machine or upgrade the plan.", {
    code: "quota",
    provider: "instabox",
    cause: error,
  });
}

const railwayProvider: ProviderDefinition = {
  id: "railway",
  label: "Railway",
  website: "https://railway.com",
  fields: [
    { key: "token", label: "API token", kind: "secret", required: true },
    {
      key: "environmentId",
      label: "Environment ID",
      kind: "text",
      required: true,
      help: "The Railway environment that holds the sandboxes.",
    },
  ],
  features: {
    sleep: "checkpoint",
    keepsDisk: true,
    keepsMemory: false,
  },
  // Railway takes any CPU and memory up to its plan's most for one sandbox: Hobby 8 vCPU, 8 GB, Pro 24 vCPU, 24 GB.
  sizes: [shape(1, 2), shape(2, 4), shape(4, 8), shape(8, 8), shape(8, 16), shape(24, 24)],
  defaultSize: "2x4",
  open(config) {
    // Railway has no pause, and its idle timeout destroys the VM, so VM Bridge never sets one.
    // Sleep is a checkpoint followed by destroy, and waking restores the checkpoint.
    const auth = {
      token: required(config, "token", "Railway API token"),
      environmentId: required(config, "environmentId", "Railway environment ID"),
    };
    return sdkDriver({
      id: "railway",
      provider: railway(auth),
      // Railway sets CPU and memory per client, not per create.
      sized: (size) => railway({ ...auth, resources: { cpu: size.vcpus, memoryGB: size.memoryGb } }),
      sleep: "checkpoint",
      // Railway keeps checkpoints until deleted, and deletes them by ID, not by the key the SDK returns.
      async deleteCheckpoint(key) {
        // Railway would call the global fetch as a method of its config, which Workers refuses.
        const options = { ...auth, fetch: fetch.bind(globalThis) };
        const checkpoint = (await Sandbox.checkpoints(options)).find((entry) => entry.key === key);
        if (checkpoint) await Sandbox.deleteCheckpoint(checkpoint.id, options);
      },
    });
  },
};

/**
 * Freestyle's own snapshots VMs of each size start from. Each plan allows VMs up to a size, and Freestyle refuses bigger
 * ones: Free 4 vCPU, 8 GB, Hobby 8 vCPU, 16 GB.
 */
const freestyleImages = [
  { size: shape(2, 4), snapshotId: "freestyle/ubuntu-sm" },
  { size: shape(4, 8), snapshotId: "freestyle/ubuntu" },
  { size: shape(8, 16), snapshotId: "freestyle/ubuntu-lg" },
  { size: shape(16, 32), snapshotId: "freestyle/ubuntu-xl" },
  { size: shape(32, 64), snapshotId: "freestyle/ubuntu-2xl" },
];

const freestyleProvider: ProviderDefinition = {
  id: "freestyle",
  label: "Freestyle",
  website: "https://freestyle.sh",
  fields: [{ key: "apiKey", label: "API key", kind: "secret", required: true }],
  features: {
    sleep: "pause",
    keepsDisk: true,
    keepsMemory: true,
  },
  sizes: freestyleImages.map((image) => image.size),
  defaultSize: "4x8",
  open(config) {
    const options = {
      apiKey: required(config, "apiKey", "Freestyle API key"),
      // The SDK's 30 s default cut off a delete of a VM that had just run T3 and an agent. Freestyle finished it anyway.
      requestTimeoutMs: 2 * 60_000,
    };
    const provider = freestyle(options);
    return sdkDriver({
      id: "freestyle",
      provider,
      // A VM is the size of the snapshot it starts from, and a base snapshot keeps the size of the VM it was made from.
      sized: (size) => freestyle({ ...options, snapshotId: bySize(freestyleImages, size).snapshotId }),
      sleep: "pause",
      // Freestyle pauses a VM after this long without network traffic, in case VM Bridge is down.
      create: { idleTimeoutMs: minutes(60) },
      // The SDK has no snapshot delete for Freestyle.
      deleteCheckpoint: (snapshotId) => ignoreNotFound(provider.api.request("DELETE", `/v5/snapshots/${encodeURIComponent(snapshotId)}`)),
    });
  },
};

const superserveProvider: ProviderDefinition = {
  id: "superserve",
  label: "Superserve",
  website: "https://superserve.ai",
  fields: [{ key: "apiKey", label: "API key", kind: "secret", required: true, placeholder: "ss_live_..." }],
  features: {
    sleep: "pause",
    keepsDisk: true,
    keepsMemory: true,
  },
  // Superserve's own templates all have this machine. Others would need a template built for each size.
  sizes: [shape(2, 4)],
  defaultSize: "2x4",
  open(config) {
    const provider = superserve({
      apiKey: required(config, "apiKey", "Superserve API key"),
      // The SDK needs Python in the VM, which the default node-22 template lacks. VM Bridge installs Node itself.
      template: "superserve/python-3.11",
      // Superserve has no idle timer, only a cap on time awake. It pauses a VM awake this long, in case VM Bridge is down.
      autoPauseMs: minutes(12 * 60),
    });
    return sdkDriver({
      id: "superserve",
      provider,
      sleep: "pause",
      // The SDK has no snapshot delete for Superserve.
      deleteCheckpoint: (snapshotId) => ignoreNotFound(provider.api.request("DELETE", `/snapshots/${encodeURIComponent(snapshotId)}`)),
    });
  },
};

export const providers: Record<ProviderId, ProviderDefinition> = {
  agent37: agent37Provider,
  aws: awsProvider,
  boat: boatProvider,
  boxd: boxdProvider,
  cubicle: cubicleProvider,
  daytona: daytonaProvider,
  e2b: e2bProvider,
  freestyle: freestyleProvider,
  instabox: instaboxProvider,
  kubi: kubiProvider,
  microsandbox: microsandboxProvider,
  railway: railwayProvider,
  superserve: superserveProvider,
  vast: vastProvider,
  bead: beadProvider,
};

/**
 * Whether a provider can be added: always, unless it is experimental. Those need VM Bridge started with
 * `--enable-<id>-provider` (AWS: `--enable-aws-provider`), which sets this variable, or the variable set by hand.
 */
export const providerEnabled = (provider: ProviderId) => !providers[provider].experimental || process.env[`VMBRIDGE_ENABLE_${provider.toUpperCase()}_PROVIDER`] === "1";

/** Whether a provider offers this size. */
export const hasSize = (provider: ProviderId, size: VmSize) => providers[provider].sizes.some((entry) => entry.id === size);

/**
 * One of a provider's sizes. IDs come from the database, where a migration should have moved any the provider no
 * longer lists, so an unknown one is the provider's default.
 */
export function sizeOf(provider: ProviderId, size: VmSize): VmShape {
  const { sizes, defaultSize } = providers[provider];
  const found = sizes.find((entry) => entry.id === size) ?? sizes.find((entry) => entry.id === defaultSize);
  if (!found) throw new Error(`${providers[provider].label} lists no ${defaultSize} size.`);
  return found;
}

/** Whether VMs on this provider have a screen to watch (see watch/). */
export const hasScreen = (provider: ProviderId) => providers[provider].screen === true;
