import type { AxmlDocument, AxmlElement, ManifestPlan } from "@iyexin/mio-android-tools";
import {
  FOREGROUND_SERVICE_TYPES,
  type MioCapabilities,
  type MioConfig,
} from "./config.js";

/**
 * Permissions the template declares that a capability set is allowed to prune.
 *
 * A whitelist, not "everything except": a permission the shell adds later (or
 * one a plugin's manifest merge contributes) must never be dropped by accident.
 */
const PRUNABLE_PERMISSIONS = [
  "android.permission.POST_NOTIFICATIONS",
  // Contributed by the notifications plugin; only meaningful with the capability.
  "android.permission.VIBRATE",
  "android.permission.FOREGROUND_SERVICE",
  "android.permission.FOREGROUND_SERVICE_DATA_SYNC",
  "android.permission.READ_MEDIA_IMAGES",
  "android.permission.READ_MEDIA_VIDEO",
  // Android 14+ selected-photo/video access; paired with READ_MEDIA_*.
  "android.permission.READ_MEDIA_VISUAL_USER_SELECTED",
  // Contributed by the open-file plugin; Mio does not expose audio reading.
  "android.permission.READ_MEDIA_AUDIO",
  "android.permission.READ_EXTERNAL_STORAGE",
  "android.permission.WRITE_EXTERNAL_STORAGE",
  // Bluetooth Low Energy (flutter_blue_plus). Android 12+ uses SCAN/CONNECT;
  // older releases use the legacy pair and location permission.
  "android.permission.BLUETOOTH_SCAN",
  "android.permission.BLUETOOTH_CONNECT",
  "android.permission.BLUETOOTH",
  "android.permission.BLUETOOTH_ADMIN",
  "android.permission.ACCESS_FINE_LOCATION",
  "android.permission.ACCESS_COARSE_LOCATION",
  // Microphone capture requires a runtime prompt on every supported Android.
  "android.permission.RECORD_AUDIO",
  // WebView refuses to route microphone input without this normal permission.
  "android.permission.MODIFY_AUDIO_SETTINGS",
] as const;

/** Components the template declares for the foreground service. */
const FOREGROUND_SERVICES = ["MioForegroundService"] as const;

/** `dataSync` is what the shell's service is typed as in the template. */
const DEFAULT_FOREGROUND_TYPE = "dataSync";

/**
 * Normalizes `capabilities.foreground` to `undefined` (off) or a type.
 *
 * `true` is the shorthand for "enabled with the default type", so the config can
 * stay readable without forcing an object for the common case.
 */
export function foregroundType(
  foreground: MioCapabilities["foreground"],
): string | undefined {
  if (foreground === undefined || foreground === false) return undefined;
  if (foreground === true) return DEFAULT_FOREGROUND_TYPE;
  const type = foreground.type?.trim();
  return type === undefined || type.length === 0 ? DEFAULT_FOREGROUND_TYPE : type;
}

/** `dataSync` -> `DATA_SYNC`, which is how the manifest permission is spelled. */
function permissionSuffix(type: string): string {
  return type
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .toUpperCase();
}

/**
 * Derives the manifest diff a capability set implies.
 *
 * Returning `undefined` (no `capabilities` key) means "leave the template
 * alone", so every existing project keeps the permissions it shipped with.
 * Declaring capabilities opts into pruning: whatever is not declared is removed
 * from the known-prunable set.
 */
export function manifestPlanFor(config: MioConfig): ManifestPlan | undefined {
  const capabilities = config.capabilities;
  if (capabilities === undefined) return undefined;

  const keep = new Set<string>();
  const add = new Set<string>();

  if (capabilities.notifications === true) {
    keep.add("android.permission.POST_NOTIFICATIONS");
    add.add("android.permission.POST_NOTIFICATIONS");
    // The notifications plugin merges VIBRATE in; keep it while the capability
    // is on, drop it (with the rest) when the app never posts anything.
    keep.add("android.permission.VIBRATE");
  }

  if (capabilities.bluetooth === true) {
    keep.add("android.permission.BLUETOOTH_SCAN");
    keep.add("android.permission.BLUETOOTH_CONNECT");
    keep.add("android.permission.BLUETOOTH");
    keep.add("android.permission.BLUETOOTH_ADMIN");
    keep.add("android.permission.ACCESS_FINE_LOCATION");
    keep.add("android.permission.ACCESS_COARSE_LOCATION");
    // The template carries the legacy maxSdkVersion attributes; add only the
    // modern runtime permissions for a template built before BLE existed.
    add.add("android.permission.BLUETOOTH_SCAN");
    add.add("android.permission.BLUETOOTH_CONNECT");
  }

  if (capabilities.microphone === true) {
    keep.add("android.permission.RECORD_AUDIO");
    keep.add("android.permission.MODIFY_AUDIO_SETTINGS");
    add.add("android.permission.RECORD_AUDIO");
    add.add("android.permission.MODIFY_AUDIO_SETTINGS");
  }

  const read = capabilities.media?.read ?? [];
  if (read.includes("images")) {
    keep.add("android.permission.READ_MEDIA_IMAGES");
    keep.add("android.permission.READ_MEDIA_VISUAL_USER_SELECTED");
    // Still needed on API <= 32, where the per-type permissions do not exist.
    keep.add("android.permission.READ_EXTERNAL_STORAGE");
    add.add("android.permission.READ_MEDIA_IMAGES");
    add.add("android.permission.READ_MEDIA_VISUAL_USER_SELECTED");
  }
  if (read.includes("video")) {
    keep.add("android.permission.READ_MEDIA_VIDEO");
    keep.add("android.permission.READ_MEDIA_VISUAL_USER_SELECTED");
    keep.add("android.permission.READ_EXTERNAL_STORAGE");
    add.add("android.permission.READ_MEDIA_VIDEO");
    add.add("android.permission.READ_MEDIA_VISUAL_USER_SELECTED");
  }

  if (capabilities.media?.save === true) {
    // Scoped storage made the write permission unnecessary from API 29 on.
    const minSdk = config.android?.minSdk ?? 24;
    if (minSdk < 29) {
      keep.add("android.permission.WRITE_EXTERNAL_STORAGE");
      add.add("android.permission.WRITE_EXTERNAL_STORAGE");
    }
  }

  const type = foregroundType(capabilities.foreground);
  const servicesToRemove: string[] = [];
  if (type === undefined) {
    servicesToRemove.push(...FOREGROUND_SERVICES);
  } else {
    keep.add("android.permission.FOREGROUND_SERVICE");
    keep.add(`android.permission.FOREGROUND_SERVICE_${permissionSuffix(type)}`);
    add.add("android.permission.FOREGROUND_SERVICE");
    add.add(`android.permission.FOREGROUND_SERVICE_${permissionSuffix(type)}`);
  }
  const foregroundServiceTypeMask =
    type === undefined ? undefined : FOREGROUND_SERVICE_TYPES[type];
  if (type !== undefined && foregroundServiceTypeMask === undefined) {
    throw new Error(`Unsupported foreground service type: ${type}`);
  }

  const remove = PRUNABLE_PERMISSIONS.filter((permission) => !keep.has(permission));
  return {
    permissionsToAdd: [...add].sort(),
    permissionsToRemove: [...remove],
    servicesToRemove,
    ...(foregroundServiceTypeMask === undefined ? {} : { foregroundServiceTypeMask }),
  };
}

/**
 * Checks that the manifest really ended up with the plan's postconditions.
 *
 * The plan is data, so a template that drifted (a permission declared under a
 * different name, a service that moved packages) would make the patch a silent
 * no-op. Reading the produced manifest back turns that into a build error.
 */
export function verifyManifestPlan(document: AxmlDocument, plan: ManifestPlan): void {
  const manifest = document.root;
  if (manifest.name !== "manifest") {
    throw new Error(`manifest root is <${manifest.name}>, not <manifest>`);
  }

  const permissions = new Set(
    manifest.children
      .filter((child) => child.name === "uses-permission")
      .map((child) => attributeName(child))
      .filter((name): name is string => name !== undefined),
  );

  for (const name of plan.permissionsToAdd ?? []) {
    if (!permissions.has(name)) {
      throw new Error(
        `manifest plan failed: ${name} is not declared after patching — ` +
          `the template and the capability set disagree, rebuild the template`,
      );
    }
  }
  for (const name of plan.permissionsToRemove ?? []) {
    if (permissions.has(name)) {
      throw new Error(
        `manifest plan failed: ${name} is still declared after patching`,
      );
    }
  }

  const application = manifest.children.find((child) => child.name === "application");
  for (const wanted of plan.servicesToRemove ?? []) {
    const simple = wanted.replace(/^\./, "");
    const stillThere = (application?.children ?? []).some((child) => {
      if (child.name !== "service") return false;
      const className = attributeName(child);
      return (
        className !== undefined &&
        (className === wanted || className === simple || className.endsWith(`.${simple}`))
      );
    });
    if (stillThere) {
      throw new Error(
        `manifest plan failed: <service android:name="${wanted}"> is still declared after patching`,
      );
    }
  }
  if (plan.foregroundServiceTypeMask !== undefined) {
    const service = (application?.children ?? []).find((child) => {
      if (child.name !== "service") return false;
      const className = attributeName(child);
      return className !== undefined && className.endsWith("MioForegroundService");
    });
    if (service === undefined) {
      throw new Error(
        "manifest plan failed: MioForegroundService is missing after patching",
      );
    }
    const attribute = service.attributes.find(
      (entry) => entry.name === "foregroundServiceType",
    );
    if (attribute?.value.data !== plan.foregroundServiceTypeMask) {
      throw new Error(
        `manifest plan failed: foregroundServiceType is ${
          attribute?.value.data ?? "missing"
        }, expected ${plan.foregroundServiceTypeMask}`,
      );
    }
  }
}

function attributeName(element: AxmlElement): string | undefined {
  const attribute = element.attributes.find((entry) => entry.name === "name");
  const value = attribute?.value.data;
  return typeof value === "string" ? value : undefined;
}
