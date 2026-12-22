import { cubicleNative } from "./cubicle-native.ts";
import { sdkDriver } from "./sdk.ts";
import { required, shape, type ProviderDefinition } from "./types.ts";

/**
 * Cubicle (cubicle.sh). Sleep is a pause that saves memory, so T3 is still running after a wake. Traffic to a preview
 * with its token wakes a paused Box, as on boxd.
 */
export const cubicleProvider: ProviderDefinition = {
  id: "cubicle",
  label: "Cubicle",
  website: "https://cubicle.sh",
  fields: [{ key: "apiKey", label: "API key", kind: "secret", required: true, placeholder: "cbk_..." }],
  features: { sleep: "pause", keepsDisk: true, keepsMemory: true },
  // Every Box size, each with its fixed disk. The pay-as-you-go plan allows the first two, Team the third too.
  sizes: [shape(2, 4, { diskGb: 40 }), shape(4, 8, { diskGb: 40 }), shape(8, 16, { diskGb: 80 }), shape(16, 32, { diskGb: 160 })],
  defaultSize: "4x8",
  open(config) {
    required(config, "apiKey", "Cubicle API key");
    // VMs already awake read the key saved now (as Agent37 does): they use a new key, and stop once it is removed.
    const provider = cubicleNative(() => required({ values: config.latest?.() ?? config.values }, "apiKey", "Cubicle API key"));
    const base = sdkDriver({
      id: "cubicle",
      provider,
      sleep: "pause",
      // Cubicle pauses a Box after this long without commands, file transfers or preview traffic, in case VM Bridge is
      // down. VM Bridge's ping on the T3 socket counts as traffic, so it never fires while VM Bridge holds the VM.
      create: { idleTimeoutMs: 60 * 60_000 },
    });
    return { ...base, verify: provider.verify };
  },
};
