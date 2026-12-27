import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeAxml,
  injectApk,
  readZipEntry,
  type AxmlAttribute,
  type AxmlDocument,
  type AxmlElement,
} from "@iyexin/mio-android-tools";
import { foregroundType, manifestPlanFor, verifyManifestPlan } from "../src/capabilities.js";
import type { MioConfig } from "../src/config.js";

const base: MioConfig = {
  app: { id: "dev.mio.cap", name: "Cap", version: "1.0.0" },
};

const ALL_PRUNABLE = [
  "android.permission.POST_NOTIFICATIONS",
  "android.permission.VIBRATE",
  "android.permission.FOREGROUND_SERVICE",
  "android.permission.FOREGROUND_SERVICE_DATA_SYNC",
  "android.permission.READ_MEDIA_IMAGES",
  "android.permission.READ_MEDIA_VIDEO",
  "android.permission.READ_MEDIA_VISUAL_USER_SELECTED",
  "android.permission.READ_MEDIA_AUDIO",
  "android.permission.READ_EXTERNAL_STORAGE",
  "android.permission.WRITE_EXTERNAL_STORAGE",
  "android.permission.BLUETOOTH_SCAN",
  "android.permission.BLUETOOTH_CONNECT",
  "android.permission.BLUETOOTH",
  "android.permission.BLUETOOTH_ADMIN",
  "android.permission.ACCESS_FINE_LOCATION",
  "android.permission.ACCESS_COARSE_LOCATION",
  "android.permission.RECORD_AUDIO",
  "android.permission.MODIFY_AUDIO_SETTINGS",
];

test("no capabilities keeps the template untouched", () => {
  assert.equal(manifestPlanFor(base), undefined);
});

test("an empty capability set prunes every known permission and the service", () => {
  const plan = manifestPlanFor({ ...base, capabilities: {} });
  assert.ok(plan);
  assert.deepEqual([...plan.permissionsToRemove].sort(), [...ALL_PRUNABLE].sort());
  assert.deepEqual(plan.permissionsToAdd, []);
  assert.deepEqual(plan.servicesToRemove, ["MioForegroundService"]);
});

test("shell permissions are never in any plan", () => {
  for (const capabilities of [{}, { notifications: true }, { media: { read: ["images"] } }]) {
    const plan = manifestPlanFor({ ...base, capabilities })!;
    const touched = [...plan.permissionsToAdd, ...plan.permissionsToRemove];
    assert.ok(!touched.includes("android.permission.INTERNET"));
    assert.ok(!touched.some((name) => name.includes("DYNAMIC_RECEIVER")));
  }
});

test("notifications keeps only the notification permission", () => {
  const plan = manifestPlanFor({ ...base, capabilities: { notifications: true } })!;
  assert.ok(plan.permissionsToAdd.includes("android.permission.POST_NOTIFICATIONS"));
  assert.ok(!plan.permissionsToRemove.includes("android.permission.POST_NOTIFICATIONS"));
  // VIBRATE comes from the notifications plugin, so it follows the capability.
  assert.ok(!plan.permissionsToRemove.includes("android.permission.VIBRATE"));
  for (const permission of [
    "android.permission.FOREGROUND_SERVICE",
    "android.permission.READ_MEDIA_IMAGES",
    "android.permission.WRITE_EXTERNAL_STORAGE",
  ]) {
    assert.ok(plan.permissionsToRemove.includes(permission), `${permission} should be pruned`);
  }
});

test("media read keeps the per-type permissions plus the legacy one", () => {
  const plan = manifestPlanFor({
    ...base,
    capabilities: { media: { read: ["images", "video"] } },
  })!;
  for (const permission of [
    "android.permission.READ_MEDIA_IMAGES",
    "android.permission.READ_MEDIA_VIDEO",
    "android.permission.READ_MEDIA_VISUAL_USER_SELECTED",
  ]) {
    assert.ok(!plan.permissionsToRemove.includes(permission), `${permission} should stay`);
    assert.ok(plan.permissionsToAdd.includes(permission), `${permission} should be re-added`);
  }
  // Nothing in the capability vocabulary reads audio, so the plugin's audio
  // permission is pruned even when images and video are kept.
  assert.ok(plan.permissionsToRemove.includes("android.permission.READ_MEDIA_AUDIO"));
  // The template's legacy permission carries `maxSdkVersion=32`; keeping it is
  // right, re-adding it without that cap would be a regression.
  assert.ok(!plan.permissionsToRemove.includes("android.permission.READ_EXTERNAL_STORAGE"));
  assert.ok(!plan.permissionsToAdd.includes("android.permission.READ_EXTERNAL_STORAGE"));
  assert.ok(plan.permissionsToRemove.includes("android.permission.POST_NOTIFICATIONS"));
});

test("media save only needs the legacy write permission below API 29", () => {
  const old = manifestPlanFor({
    ...base,
    android: { minSdk: 24 },
    capabilities: { media: { save: true } },
  })!;
  assert.ok(!old.permissionsToRemove.includes("android.permission.WRITE_EXTERNAL_STORAGE"));
  assert.ok(old.permissionsToAdd.includes("android.permission.WRITE_EXTERNAL_STORAGE"));

  const modern = manifestPlanFor({
    ...base,
    android: { minSdk: 30 },
    capabilities: { media: { save: true } },
  })!;
  assert.ok(modern.permissionsToRemove.includes("android.permission.WRITE_EXTERNAL_STORAGE"));
  assert.ok(!modern.permissionsToAdd.includes("android.permission.WRITE_EXTERNAL_STORAGE"));
});

test("foreground true keeps the service and its dataSync permissions", () => {
  const plan = manifestPlanFor({ ...base, capabilities: { foreground: true } })!;
  assert.deepEqual(plan.servicesToRemove, []);
  assert.ok(!plan.permissionsToRemove.includes("android.permission.FOREGROUND_SERVICE"));
  assert.ok(!plan.permissionsToRemove.includes("android.permission.FOREGROUND_SERVICE_DATA_SYNC"));
  assert.equal(plan.foregroundServiceTypeMask, 1);
});

test("a foreground type maps to its own manifest permission", () => {
  const plan = manifestPlanFor({
    ...base,
    capabilities: { foreground: { type: "mediaPlayback" } },
  })!;
  assert.ok(plan.permissionsToAdd.includes("android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK"));
  assert.equal(plan.foregroundServiceTypeMask, 2);
  assert.ok(
    plan.permissionsToRemove.includes("android.permission.FOREGROUND_SERVICE_DATA_SYNC"),
    "the template's dataSync permission is not implied by mediaPlayback",
  );
});

test("foreground false removes the service", () => {
  const plan = manifestPlanFor({ ...base, capabilities: { foreground: false } })!;
  assert.deepEqual(plan.servicesToRemove, ["MioForegroundService"]);
});

test("foregroundType normalises the shorthand", () => {
  assert.equal(foregroundType(undefined), undefined);
  assert.equal(foregroundType(false), undefined);
  assert.equal(foregroundType(true), "dataSync");
  assert.equal(foregroundType({}), "dataSync");
  assert.equal(foregroundType({ type: "  " }), "dataSync");
  assert.equal(foregroundType({ type: "camera" }), "camera");
});

test("bluetooth keeps the modern and legacy BLE permission sets", () => {
  const plan = manifestPlanFor({ ...base, capabilities: { bluetooth: true } })!;
  for (const permission of [
    "android.permission.BLUETOOTH_SCAN",
    "android.permission.BLUETOOTH_CONNECT",
    "android.permission.BLUETOOTH",
    "android.permission.BLUETOOTH_ADMIN",
    "android.permission.ACCESS_FINE_LOCATION",
  ]) {
    assert.ok(plan.permissionsToAdd.includes(permission) || !plan.permissionsToRemove.includes(permission));
    assert.ok(!plan.permissionsToRemove.includes(permission), `${permission} should be kept`);
  }
  assert.ok(plan.permissionsToAdd.includes("android.permission.BLUETOOTH_SCAN"));
  assert.ok(plan.permissionsToAdd.includes("android.permission.BLUETOOTH_CONNECT"));
});

test("microphone keeps and adds audio capture permissions only when declared", () => {
  const enabled = manifestPlanFor({ ...base, capabilities: { microphone: true } })!;
  assert.ok(!enabled.permissionsToRemove.includes("android.permission.RECORD_AUDIO"));
  assert.ok(enabled.permissionsToAdd.includes("android.permission.RECORD_AUDIO"));
  assert.ok(!enabled.permissionsToRemove.includes(
    "android.permission.MODIFY_AUDIO_SETTINGS",
  ));
  assert.ok(enabled.permissionsToAdd.includes(
    "android.permission.MODIFY_AUDIO_SETTINGS",
  ));

  const disabled = manifestPlanFor({
    ...base,
    capabilities: { media: { read: ["images"] } },
  })!;
  assert.ok(disabled.permissionsToRemove.includes("android.permission.RECORD_AUDIO"));
  assert.ok(disabled.permissionsToRemove.includes(
    "android.permission.MODIFY_AUDIO_SETTINGS",
  ));
});

test("media read keeps Android 14 selected-media access", () => {
  const plan = manifestPlanFor({
    ...base,
    capabilities: { media: { read: ["images"] } },
  })!;
  assert.ok(!plan.permissionsToRemove.includes(
    "android.permission.READ_MEDIA_VISUAL_USER_SELECTED",
  ));
  assert.ok(plan.permissionsToAdd.includes(
    "android.permission.READ_MEDIA_VISUAL_USER_SELECTED",
  ));
});

test("declaring capabilities without bluetooth prunes BLE permissions", () => {
  const plan = manifestPlanFor({ ...base, capabilities: { media: { read: ["images"] } } })!;
  for (const permission of [
    "android.permission.BLUETOOTH_SCAN",
    "android.permission.BLUETOOTH_CONNECT",
    "android.permission.BLUETOOTH",
    "android.permission.BLUETOOTH_ADMIN",
    "android.permission.ACCESS_FINE_LOCATION",
    "android.permission.ACCESS_COARSE_LOCATION",
  ]) {
    assert.ok(plan.permissionsToRemove.includes(permission), `${permission} should be pruned`);
  }
});

// ---------------------------------------------------------------- integration

const here = dirname(fileURLToPath(import.meta.url));
// Templates are release assets, so a clean checkout does not have one.
const template = join(here, "..", "templates", "android", "mio-shell-arm64.apk");
const hasTemplate = existsSync(template);

async function injectAndDecode(plan: ReturnType<typeof manifestPlanFor>): Promise<AxmlDocument> {
  const temp = await mkdtemp(join(tmpdir(), "mio-cap-inject-"));
  try {
    const asar = join(temp, "app.asar");
    await writeFile(asar, "not really an asar");
    const output = join(temp, "out.apk");
    await injectApk({
      templateApk: template,
      asar,
      output,
      manifest: {
        packageName: "dev.example.cap",
        versionCode: 1,
        versionName: "1.0.0",
        appName: "Cap",
        plan,
      },
    });
    const manifest = await readZipEntry(output, "AndroidManifest.xml");
    assert.ok(manifest, "patched APK has no AndroidManifest.xml");
    return decodeAxml(manifest);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

function permissionsOf(document: AxmlDocument): string[] {
  return document.root.children
    .filter((child) => child.name === "uses-permission")
    .map((child) => {
      const value = child.attributes.find((attribute) => attribute.name === "name")?.value.data;
      return typeof value === "string" ? value : "";
    })
    .filter((name) => name.length > 0 && !name.includes("DYNAMIC_RECEIVER"));
}

function serviceCount(document: AxmlDocument): number {
  const application = document.root.children.find((child) => child.name === "application");
  return application?.children.filter((child) => child.name === "service").length ?? 0;
}

test(
  "a capability plan prunes the real template APK",
  { skip: hasTemplate ? false : "local template not built" },
  async () => {
    const baseline = await injectAndDecode(undefined);
    assert.ok(permissionsOf(baseline).length >= 7, "template should ship the full permission set");
    assert.equal(serviceCount(baseline), 1);

    const minimal = await injectAndDecode(manifestPlanFor({ ...base, capabilities: {} }));
    assert.deepEqual(permissionsOf(minimal), ["android.permission.INTERNET"]);
    assert.equal(serviceCount(minimal), 0);

    const media = await injectAndDecode(
      manifestPlanFor({ ...base, capabilities: { media: { read: ["images"] } } }),
    );
    const mediaPermissions = permissionsOf(media);
    assert.ok(mediaPermissions.includes("android.permission.READ_MEDIA_IMAGES"));
    assert.ok(!mediaPermissions.includes("android.permission.POST_NOTIFICATIONS"));
    assert.ok(!mediaPermissions.includes("android.permission.READ_MEDIA_VIDEO"));

    const foreground = await injectAndDecode(
      manifestPlanFor({ ...base, capabilities: { foreground: true } }),
    );
    const foregroundPermissions = permissionsOf(foreground);
    assert.ok(foregroundPermissions.includes("android.permission.FOREGROUND_SERVICE"));
    assert.ok(foregroundPermissions.includes("android.permission.FOREGROUND_SERVICE_DATA_SYNC"));
    assert.equal(serviceCount(foreground), 1, "the service must stay when the capability is on");
  },
);




// ------------------------------------------------------- manifest postconditions

const ANDROID_NAMESPACE = "http://schemas.android.com/apk/res/android";

function androidName(value: string): AxmlAttribute {
  return {
    namespace: ANDROID_NAMESPACE,
    name: "name",
    resourceId: 0x01010003,
    rawValue: value,
    value: { type: 0x03, data: value },
  };
}

function element(name: string, attributes: AxmlAttribute[] = [], children: AxmlElement[] = []): AxmlElement {
  return { namespace: null, name, line: 1, endLine: 1, attributes, children };
}

function manifestDocument(children: AxmlElement[]): AxmlDocument {
  return { namespaces: [], root: element("manifest", [], children), resourceIds: new Map() };
}

function permission(name: string): AxmlElement {
  return element("uses-permission", [androidName(name)]);
}

function service(name: string): AxmlElement {
  return element("service", [androidName(name)]);
}

test("verifyManifestPlan accepts a manifest that matches the plan", () => {
  const document = manifestDocument([
    permission("android.permission.INTERNET"),
    element("application", [], [service("dev.example.MioForegroundService")]),
  ]);

  assert.doesNotThrow(() =>
    verifyManifestPlan(document, {
      permissionsToAdd: ["android.permission.INTERNET"],
      permissionsToRemove: ["android.permission.POST_NOTIFICATIONS"],
      servicesToRemove: ["SomeOtherService"],
    }),
  );
});

test("verifyManifestPlan rejects a permission the plan could not add", () => {
  const document = manifestDocument([permission("android.permission.INTERNET")]);

  assert.throws(
    () => verifyManifestPlan(document, { permissionsToAdd: ["android.permission.CAMERA"] }),
    /android\.permission\.CAMERA is not declared after patching/,
  );
});

test("verifyManifestPlan rejects a permission the plan could not remove", () => {
  const document = manifestDocument([permission("android.permission.POST_NOTIFICATIONS")]);

  assert.throws(
    () =>
      verifyManifestPlan(document, {
        permissionsToRemove: ["android.permission.POST_NOTIFICATIONS"],
      }),
    /is still declared after patching/,
  );
});

test("verifyManifestPlan rejects a service the plan could not remove", () => {
  const document = manifestDocument([
    element("application", [], [service("dev.example.MioForegroundService")]),
  ]);

  // The plan names it the way a config would, the manifest may carry the
  // fully qualified class: both must be recognised.
  for (const wanted of ["MioForegroundService", ".MioForegroundService", "dev.example.MioForegroundService"]) {
    assert.throws(
      () => verifyManifestPlan(document, { servicesToRemove: [wanted] }),
      /is still declared after patching/,
      wanted,
    );
  }
});
