import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.js";

async function projectWith(android: Record<string, unknown>): Promise<string> {
  return await projectWithConfig({ android });
}

/** Writes a project whose config carries arbitrary top-level keys. */
async function projectWithConfig(extra: Record<string, unknown>): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "mio-config-"));
  await writeFile(
    join(root, "mio.config.json"),
    JSON.stringify({
      app: { id: "dev.mio.configtest", name: "Config Test", version: "1.0.0" },
      ...extra,
    }),
  );
  return root;
}

test("accepts a minSdk inside the supported Android range", async () => {
  for (const minSdk of [21, 24, 36]) {
    const root = await projectWith({ minSdk });
    try {
      const loaded = await loadConfig(root);
      assert.equal(loaded.config.android?.minSdk, minSdk);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("rejects a minSdk below or above the supported range", async () => {
  for (const minSdk of [20, 37]) {
    const root = await projectWith({ minSdk });
    try {
      await assert.rejects(
        () => loadConfig(root),
        new RegExp(`Invalid android\\.minSdk: ${minSdk} \\(expected an integer from 21 to 36`),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("rejects a minSdk that is not an integer", async () => {
  const cases: Array<[unknown, RegExp]> = [
    ["24", /Invalid android\.minSdk: "24"/],
    [24.5, /Invalid android\.minSdk: 24\.5/],
  ];
  for (const [minSdk, pattern] of cases) {
    const root = await projectWith({ minSdk });
    try {
      await assert.rejects(() => loadConfig(root), pattern);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

test("leaves minSdk undefined when the config omits it", async () => {
  const root = await projectWith({});
  try {
    const loaded = await loadConfig(root);
    assert.equal(loaded.config.android?.minSdk, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("accepts the capability shapes the schema allows", async () => {
  const root = await projectWithConfig({
    capabilities: {
      notifications: true,
      media: { read: ["images", "video"], save: true },
      foreground: { type: "dataSync" },
    },
  });
  try {
    const loaded = await loadConfig(root);
    assert.equal(loaded.config.capabilities?.notifications, true);
    assert.deepEqual(loaded.config.capabilities?.media?.read, ["images", "video"]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("accepts an empty capability object", async () => {
  const root = await projectWithConfig({ capabilities: {} });
  try {
    const loaded = await loadConfig(root);
    assert.deepEqual(loaded.config.capabilities, {});
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("rejects malformed capabilities", async () => {
  const cases: Array<[unknown, RegExp]> = [
    ["yes", /Invalid capabilities: expected an object/],
    [{ notifications: "yes" }, /Invalid capabilities\.notifications/],
    [{ bluetooth: "yes" }, /Invalid capabilities\.bluetooth/],
    [{ microphone: "yes" }, /Invalid capabilities\.microphone/],
    [{ media: { read: ["audio"] } }, /Invalid capabilities\.media\.read/],
    [{ media: { save: "yes" } }, /Invalid capabilities\.media\.save/],
    [{ foreground: { type: 5 } }, /Invalid capabilities\.foreground\.type/],
    [{ foreground: "on" }, /Invalid capabilities\.foreground/],
  ];
  for (const [capabilities, pattern] of cases) {
    const root = await projectWithConfig({ capabilities });
    try {
      await assert.rejects(() => loadConfig(root), pattern);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
