import type { Currency, Estimate, ProviderId, ProviderPricing, VmShape, VmSize } from "@vmbridge/contracts";
import { providers, sizeOf } from "./providers/index.ts";
import { microsandboxRates } from "./providers/microsandbox.ts";

/**
 * Each provider's published prices for the machines VM Bridge creates, read from its pricing page on `asOf`.
 * A price the provider does not publish is null and shows as unknown, never as a guess. Update `asOf` with any change.
 */
interface Published {
  currency: Currency;
  source: string;
  asOf: string;
  /**
   * Per hour while running. `perSize` for flat machine prices, where a size missing is not published. Else per vCPU and
   * GiB of memory of the size, and per GiB of its disk (`VmShape.diskGb`) where that is billed. Null: each VM has its
   * own price, which its driver reads (see Driver.machine) and usage records.
   */
  running: { vcpuHour: number; gibHour: number; diskGibHour?: number } | { perSize: Record<VmSize, number> } | null;
  /** Per hour while VM Bridge has it asleep, before storage billed per GiB. Null: not published. */
  asleep: { perHour: number } | { gibHour: number } | { diskGibHour: number } | 0 | null;
  storageGibMonth: number | null;
  sleeping: string;
  snapshots: string;
  plans: string;
  caveat?: string;
}

const asOf = "2026-11-23";

/** Estimates are in US dollars, so euro prices (boxd's) convert at this ECB reference rate. Update it with the prices. */
export const eurUsd = {
  rate: 1.099,
  source: "https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/eurofxref-graph-usd.en.html",
  asOf: "2026-11-20",
};
const hoursPerMonth = 730;

const agent37DiskGibHour = 0.08 / hoursPerMonth;

const published: Record<ProviderId, Published> = {
  // Default (gVisor) instances. Agent37 publishes monthly rates and meters them per minute over 730 hours.
  agent37: {
    currency: "USD",
    source: "https://www.agent37.com/pricing?ref=vmbridge",
    asOf: "2026-12-23",
    running: { vcpuHour: 0.8 / hoursPerMonth, gibHour: 0.7 / hoursPerMonth, diskGibHour: agent37DiskGibHour },
    asleep: { diskGibHour: agent37DiskGibHour },
    storageGibMonth: 0.08,
    sleeping: "Sleeping VMs pay for their reserved disk only.",
    snapshots: "A snapshot is a stopped copy of the VM, which pays for its reserved disk.",
    plans: "Prepaid wallet, billed per minute. $5 free credit when a card is added, and up to 32 GB of memory awake at once until the first top-up.",
  },
  // The user's own instances: VM Bridge reads each one's price from AWS when it wakes (see providers/aws.ts).
  aws: {
    currency: "USD",
    source: "https://aws.amazon.com/ec2/pricing",
    asOf,
    running: null,
    asleep: null,
    storageGibMonth: null,
    sleeping: "A stopped instance pays only for its disks (EBS) and any public IPv4 address it keeps.",
    snapshots: "Not used by VM Bridge.",
    plans: "Your AWS account's prices. VM Bridge reads each instance's on-demand or spot price, its disks and its public IPv4 address.",
    caveat: "Costs use the price when each VM woke. Spot prices change while it runs, and data transfer is left out.",
  },
  boat: {
    currency: "USD",
    source: "https://docs.boat.dev/pricing",
    asOf: "2026-12-17",
    running: { perSize: { "2x4": 0.018, "4x8": 0.036, "8x16": 0.072, "16x32": 0.2 } },
    asleep: 0,
    storageGibMonth: null,
    sleeping: "Free. A stopped VM keeps its disk for free for at least 14 days.",
    snapshots: "Automatic snapshots are free. Saved snapshots: 10 included per $20 of plan, then $0.0448 a day each.",
    plans: "From $20 a month, all of it paid back as VM time. 8 vCPU machines from $100 a month, 16 vCPU from $250. 7 day trial with a card.",
  },
  boxd: {
    currency: "EUR",
    source: "https://boxd.sh/pricing",
    asOf,
    running: { vcpuHour: 0.039, gibHour: 0.012 },
    // VM Bridge pauses boxd VMs, which is standby: memory in use and disk written are billed.
    asleep: { gibHour: 0.012 },
    storageGibMonth: 0.058,
    sleeping: "Paused VMs pay for memory in use and disk written, not CPU.",
    snapshots: "Not published.",
    plans: "Pay as you go, €30 credit when a card is added. Up to 100 VMs.",
    caveat: "boxd bills only busy vCPUs and memory in use, so the estimate is the most it could cost.",
  },
  cubicle: {
    currency: "USD",
    source: "https://cubicle.sh/pricing",
    asOf: "2026-12-22",
    running: { vcpuHour: 0.0036, gibHour: 0.0012 },
    asleep: 0,
    storageGibMonth: null,
    sleeping: "Free. A paused VM keeps its disk and memory at no charge.",
    snapshots: "Free. The plan sets how many are kept: 3 on pay as you go, 50 on Team, 200 on Scale.",
    plans: "Pay as you go has no monthly fee and is billed per second. Team is $50 a month and Scale $250, all of it paid back as VM time.",
    caveat: "Pay as you go allows 2 and 4 vCPU machines and deletes a VM left asleep for 14 days. Team adds 8 vCPU, Scale 16 vCPU, and both keep sleeping VMs.",
  },
  daytona: {
    currency: "USD",
    source: "https://www.daytona.io/pricing",
    asOf,
    running: { vcpuHour: 0.0504, gibHour: 0.0162, diskGibHour: 0.000108 },
    asleep: { diskGibHour: 0.000108 },
    storageGibMonth: 0.0788,
    sleeping: "Stopped sandboxes pay for their reserved disk only.",
    snapshots: "Billed for storage, rate not published.",
    plans: "$200 free credit, no card. First 5 GiB of disk free.",
    caveat: "The estimate leaves out Daytona's first 5 GiB of free disk.",
  },
  e2b: {
    currency: "USD",
    source: "https://e2b.dev/pricing",
    asOf,
    running: { vcpuHour: 0.0504, gibHour: 0.0162 },
    asleep: null,
    storageGibMonth: null,
    sleeping: "No CPU or memory charge. Storage of paused sandboxes is not published.",
    snapshots: "Not published.",
    plans: "Hobby: $100 one-time credit, 10 sandboxes, 1 hour sessions. Pro: $150 a month plus usage.",
  },
  freestyle: {
    currency: "USD",
    source: "https://www.freestyle.sh/pricing",
    asOf,
    running: { vcpuHour: 0.04032, gibHour: 0.0129 },
    asleep: 0,
    storageGibMonth: 0.000086 * hoursPerMonth,
    sleeping: "Paused VMs pay for allocated storage only.",
    snapshots: "No separate price. Free plan: 10 snapshots.",
    plans: "Every plan includes 200 vCPU hours and 400 GiB hours a month. Free stops at the allowance; Hobby is $50 a month.",
  },
  instabox: {
    currency: "USD",
    source: "https://instabox.sh/docs/pricing.md",
    asOf,
    running: { vcpuHour: 0.004, gibHour: 0.00225 },
    asleep: 0,
    storageGibMonth: 0.08,
    sleeping: "Paused VMs pay for disk only, and only above the plan's included disk.",
    snapshots: "Free. Free plan: 5 snapshots.",
    plans: "Free: 1 VM at a time, 4 vCPU, 8 GiB, disk included. Pro: $20 a month, credits included, 200 GiB disk.",
  },
  // Persistent screens, VM Bridge's default: one monthly price per screen, running or stopped.
  kubi: {
    currency: "USD",
    source: "https://trykubi.com/pricing",
    asOf,
    running: { perSize: { "4x8": 20 / hoursPerMonth } },
    asleep: { perHour: 20 / hoursPerMonth },
    storageGibMonth: null,
    sleeping: "A persistent VM costs the same asleep as awake. A disposable one pays $0.003 an hour for its disk.",
    snapshots: "Not used by VM Bridge.",
    plans: "Persistent: $20 a month per VM, running or asleep. Disposable: $0.035 an hour running, paid from usage credit.",
    caveat: "The estimate is for persistent VMs. Disposable VMs, picked in the Kubi settings, cost $0.035 an hour running.",
  },
  // Shared compute, VM Bridge's default. Performance compute (dedicated CPU) is selectable in microsandbox settings.
  microsandbox: {
    currency: "USD",
    source: "https://microsandbox.dev/pricing",
    asOf: "2026-12-17",
    running: microsandboxRates.shared,
    asleep: { diskGibHour: microsandboxRates.shared.diskGibHour },
    storageGibMonth: 0.08,
    sleeping: "Stopped sandboxes pay for their retained NVMe root disk only ($0.0000625/GiB-hour).",
    snapshots: "$0.08 per GiB a month until deleted.",
    plans: "Free trial with $10 one-time credit. Builder is $20 a month and Teams $200, fully applied to usage.",
    caveat: "Table shows Shared compute. Performance compute (dedicated CPU), picked in microsandbox settings, costs $0.048/vCPU-hour and $0.003/GiB-hour; usage and budget estimates use each VM's compute tier.",
  },
  railway: {
    currency: "USD",
    source: "https://railway.com/pricing",
    asOf,
    running: { vcpuHour: 0.00001929 * 3600, gibHour: 0.00001929 * 3600 },
    // Asleep is a checkpoint and the sandbox is destroyed: no compute. Checkpoint storage is not published.
    asleep: null,
    storageGibMonth: null,
    sleeping: "The sandbox is destroyed, so no compute. Checkpoint storage is not published.",
    snapshots: "Checkpoints: price not published. 10 to 100 per environment by plan.",
    plans: "Hobby $5 a month with $5 usage included, Pro $20. Trial: $5 credit, 2 vCPU and 2 GB at most.",
    caveat: "Railway bills CPU actually used, so the estimate is the most it could cost.",
  },
  superserve: {
    currency: "USD",
    source: "https://superserve.ai/pricing",
    asOf,
    running: { vcpuHour: 0.0504, gibHour: 0.0162 },
    asleep: 0,
    storageGibMonth: 0.000108 * hoursPerMonth,
    sleeping: "Paused sandboxes pay for storage: the template plus their saved changes.",
    snapshots: "No separate price; saved changes bill as storage.",
    plans: "Developer: $20 a month, all of it usage. Pro: $250.",
  },
  vast: {
    currency: "USD",
    source: "https://vast.ai/pricing",
    asOf: "2026-12-17",
    running: { perSize: { "4x8": 0.058, "8x16": 0.077, "16x32": 0.121, "32x64": 0.196, "64x128": 0.47 } },
    asleep: { diskGibHour: 0.2 / hoursPerMonth },
    storageGibMonth: 0.2,
    sleeping: "A stopped VM pays only for its disk, about $0.20 per GB a month (some hosts charge $0.40).",
    snapshots: "Not available.",
    plans: "Prepaid credit, billed per second. At zero credit Vast.ai stops your VMs.",
    caveat: "Prices are the cheapest offers for any GPU and change by host. Picking a GPU model costs more.",
  },
  bead: {
    currency: "USD",
    source: "https://bead.run/pricing.json",
    asOf: "2026-12-17",
    running: { vcpuHour: 0.0045, gibHour: 0.0035 },
    asleep: null,
    storageGibMonth: 0.06,
    sleeping: "Paused VMs pay for retained disk and memory only.",
    snapshots: "Billed for retained storage.",
    plans: "Prepaid credit, billed per second.",
    caveat: "The running estimate assumes all vCPUs are busy. Sleep charges depend on retained bytes.",
  },
};

function runningHourly(provider: ProviderId, size: VmShape) {
  const { running } = published[provider];
  if (running === null) return null;
  if ("perSize" in running) return running.perSize[size.id] ?? null;
  return size.vcpus * running.vcpuHour + size.memoryGb * running.gibHour + (running.diskGibHour ?? 0) * (size.diskGb ?? 0);
}

function asleepHourly(provider: ProviderId, size: VmShape) {
  const { asleep } = published[provider];
  if (asleep === null || asleep === 0) return asleep;
  if ("perHour" in asleep) return asleep.perHour;
  if ("gibHour" in asleep) return size.memoryGb * asleep.gibHour;
  return asleep.diskGibHour * (size.diskGb ?? 0);
}

export function pricing(provider: ProviderId): ProviderPricing {
  const { running, asleep, ...rest } = published[provider];
  return {
    ...rest,
    provider,
    label: providers[provider].label,
    sizes: providers[provider].sizes.map((size) => ({
      size: size.id,
      label: size.label,
      runningHourly: runningHourly(provider, size),
      asleepHourly: asleepHourly(provider, size),
    })),
  };
}

const hourMs = 3_600_000;

/**
 * Estimated cost of time awake and asleep on one provider and size at its published prices, in US dollars. Storage
 * billed per GiB is left out: VM Bridge does not know how much each VM or snapshot holds. `partial` when time passed
 * at a price that is not published.
 */
export function estimate(provider: ProviderId, size: VmSize, awakeMs: number, asleepMs: number): Estimate {
  const shape = sizeOf(provider, size);
  return cost(provider, awakeMs, runningHourly(provider, shape), asleepMs, asleepHourly(provider, shape));
}

/** Time awake and asleep at the given rates, in US dollars. `partial` when time passed at a rate that is unknown. */
export function cost(provider: ProviderId, awakeMs: number, running: number | null, asleepMs: number, asleep: number | null): Estimate {
  const toUsd = published[provider].currency === "EUR" ? eurUsd.rate : 1;
  return {
    amount: ((awakeMs / hourMs) * (running ?? 0) + (asleepMs / hourMs) * (asleep ?? 0)) * toUsd,
    partial: (running === null && awakeMs > 0) || (asleep === null && asleepMs > 0),
  };
}
