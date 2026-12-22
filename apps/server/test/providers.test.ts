import { describe, expect, test } from "bun:test";
import { SandboxError } from "@opencoredev/sandbox-sdk";
import { providerIds } from "@vmbridge/contracts";
import { legacySizes } from "../src/db.ts";
import { hasSize, instaboxError, providers, sizeOf } from "../src/providers/index.ts";
import { providers as landingProviders } from "../../landing/lib/data.ts";
import { retryNotFound } from "../src/providers/sdk.ts";

describe("sizes", () => {
  test("each provider lists its sizes smallest first, once each, with its default and every size an older version stored", () => {
    for (const id of providerIds) {
      const { sizes, defaultSize } = providers[id];
      const ids = sizes.map((size) => size.id);
      expect(new Set(ids).size).toBe(ids.length);
      expect(ids).toContain(defaultSize);
      const ordered = sizes.toSorted((a, b) => a.vcpus - b.vcpus || a.memoryGb - b.memoryGb);
      expect(ids).toEqual(ordered.map((size) => size.id));
      for (const size of Object.values(legacySizes[id] ?? {})) expect(hasSize(id, size)).toBe(true);
    }
  });

  test("the landing site lists every size each provider offers, and its default", () => {
    // The site leaves out Vast.ai's disk.
    const label = (size: { label: string }) => size.label.replace(/, \d+ GB disk$/, "");
    for (const site of landingProviders) {
      const { sizes, defaultSize } = providers[site.id];
      expect(site.sizes).toEqual(sizes.map(label));
      expect(site.defaultSize).toBe(label(sizeOf(site.id, defaultSize)));
    }
  });

  test("providers that need a disk size get one with every size", () => {
    for (const id of ["agent37", "cubicle", "daytona", "microsandbox", "vast"] as const) {
      expect(providers[id].sizes.filter((size) => !size.diskGb)).toEqual([]);
    }
  });
});

describe("creating a boxd VM", () => {
  test("a cancelled create never starts another attempt", async () => {
    const controller = new AbortController();
    let attempts = 0;
    const create = async () => {
      attempts++;
      controller.abort();
      throw new SandboxError("missing", { code: "not_found", provider: "boxd" });
    };
    await expect(retryNotFound(create, { signal: controller.signal, delayMs: 1 })).rejects.toBe(controller.signal.reason);
    expect(attempts).toBe(1);
  });

  test("tries again when boxd loses track of the machine it just made, and gives up on anything else", async () => {
    const missing = new SandboxError("boxd request failed: the sandbox does not exist", { code: "not_found", provider: "boxd" });
    let calls = 0;
    const flaky = () => (++calls < 3 ? Promise.reject(missing) : Promise.resolve("box"));
    expect(await retryNotFound(flaky, { delayMs: 1 })).toBe("box");
    expect(calls).toBe(3);

    calls = 0;
    const quota = new SandboxError("Quota exceeded", { code: "quota", provider: "boxd" });
    await expect(retryNotFound(() => (calls++, Promise.reject(quota)), { delayMs: 1 })).rejects.toBe(quota);
    expect(calls).toBe(1);

    calls = 0;
    await expect(retryNotFound(() => (calls++, Promise.reject(missing)), { delayMs: 1 })).rejects.toBe(missing);
    expect(calls).toBe(3);
  });
});

describe("Instabox errors", () => {
  // As the SDK throws them: the HTTP status and Instabox's code are only in the cause.
  const quota = (providerCode: string) =>
    new SandboxError("Instabox create failed: a provider limit or billing stopped the request", {
      code: "quota",
      provider: "instabox",
      cause: JSON.stringify({ operation: "create", status: 429, providerCode }),
    });

  test("a full plan says what to do, and stays a quota error", () => {
    const error = instaboxError(quota("quota_exceeded"));
    expect(error).toBeInstanceOf(SandboxError);
    expect(error).toMatchObject({ code: "quota", message: "Your Instabox plan's machine limit is reached. Delete a machine or upgrade the plan." });
  });

  test("other limits keep the SDK's message", () => {
    const limited = quota("rate_limited");
    expect(instaboxError(limited)).toBe(limited);
  });
});
