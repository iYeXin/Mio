import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createWriteStream, existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import yazl from "yazl";
import {
  decodeAxml,
  encodeAxml,
  patchManifestAxml,
  type AxmlDocument,
  type AxmlElement,
} from "../src/axml.js";

const here = dirname(fileURLToPath(import.meta.url));
// AndroidManifest.xml extracted from a real template build, so the round-trip
// covers everything Flutter's manifest contains (queries, provider, receiver).
const fixture = readFileSync(join(here, "fixtures", "template-manifest.axml"));

function shape(element: AxmlElement): unknown {
  return {
    namespace: element.namespace,
    name: element.name,
    line: element.line,
    endLine: element.endLine,
    attributes: element.attributes.map((attribute) => ({
      namespace: attribute.namespace,
      name: attribute.name,
      resourceId: attribute.resourceId,
      rawValue: attribute.rawValue,
      type: attribute.value.type,
      data: attribute.value.data,
    })),
    children: element.children.map(shape),
  };
}

function find(document: AxmlDocument, ...path: string[]): AxmlElement | undefined {
  let current: AxmlElement | undefined = document.root;
  for (const name of path) {
    current = current?.children.find((child) => child.name === name);
  }
  return current;
}

function attribute(element: AxmlElement | undefined, name: string) {
  return element?.attributes.find((entry) => entry.name === name);
}

function text(element: AxmlElement | undefined, name: string): string | undefined {
  const value = attribute(element, name)?.value.data;
  return typeof value === "string" ? value : undefined;
}

function permissionNames(document: AxmlDocument): string[] {
  return document.root.children
    .filter((child) => child.name === "uses-permission")
    .map((child) => text(child, "name") ?? "");
}

function application(document: AxmlDocument): AxmlElement | undefined {
  return document.root.children.find((child) => child.name === "application");
}

test("decodes the template manifest", () => {
  const document = decodeAxml(fixture);
  assert.equal(document.root.name, "manifest");
  assert.ok(
    document.namespaces.some(
      (namespace) => namespace.uri === "http://schemas.android.com/apk/res/android",
    ),
  );
  assert.equal(text(document.root, "package"), "dev.mio.mio_shell");

  const versionCode = attribute(document.root, "versionCode");
  assert.equal(versionCode?.resourceId, 0x0101021b);
  assert.equal(versionCode?.value.type, 0x10);
  assert.equal(versionCode?.value.data, 1);

  const application = find(document, "application");
  assert.ok(application);
  assert.equal(text(application, "label"), "Mio");

  let activity = find(document, "application", "activity");
  assert.equal(text(activity, "name"), "dev.mio.mio_shell.MainActivity");
  assert.equal(attribute(activity, "exported")?.value.type, 0x12);
  assert.equal(attribute(activity, "exported")?.value.data, 0xffffffff);

  const service = find(document, "application", "service");
  assert.equal(text(service, "name"), "dev.mio.mio_shell.MioForegroundService");

  const provider = find(document, "application", "provider");
  assert.equal(text(provider, "authorities"), "dev.mio.mio_shell.flutter.share_provider");

  const permission = find(document, "permission");
  assert.equal(
    text(permission, "name"),
    "dev.mio.mio_shell.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION",
  );
});

test("encode(decode(manifest)) keeps the document intact", () => {
  const before = decodeAxml(fixture);
  const encoded = encodeAxml(before);
  assert.equal(encoded.readUInt16LE(0), 0x0003);

  const after = decodeAxml(encoded);
  assert.deepEqual(shape(after.root), shape(before.root));
  assert.deepEqual(after.namespaces, before.namespaces);
  assert.deepEqual(
    [...after.resourceIds.entries()].sort(),
    [...before.resourceIds.entries()].sort(),
  );
});

test("encoding twice is stable", () => {
  const once = encodeAxml(decodeAxml(fixture));
  const twice = encodeAxml(decodeAxml(once));
  assert.deepEqual(shape(decodeAxml(twice).root), shape(decodeAxml(once).root));
});

test("rebranding rewrites package-derived identifiers, not class names", () => {
  const patched = patchManifestAxml(fixture, {
    packageName: "dev.example.app",
    versionCode: 42,
    versionName: "2.0.0",
    appName: "Demo App",
  });
  const document = decodeAxml(patched);
  assert.equal(text(document.root, "package"), "dev.example.app");

  const versionCode = attribute(document.root, "versionCode");
  assert.equal(versionCode?.value.type, 0x10);
  assert.equal(versionCode?.value.data, 42);
  assert.equal(versionCode?.rawValue, null);
  assert.equal(text(document.root, "versionName"), "2.0.0");

  const application = find(document, "application");
  assert.equal(text(application, "label"), "Demo App");
  // Class names point at code inside the template, so they must not move.
  assert.equal(text(find(document, "application", "activity"), "name"), "dev.mio.mio_shell.MainActivity");
  assert.equal(
    text(find(document, "application", "service"), "name"),
    "dev.mio.mio_shell.MioForegroundService",
  );
  assert.equal(
    text(find(document, "application", "provider"), "authorities"),
    "dev.example.app.flutter.share_provider",
  );
  const permission = find(document, "permission");
  assert.equal(
    text(permission, "name"),
    "dev.example.app.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION",
  );
  const grants = document.root.children.filter(
    (child) =>
      child.name === "uses-permission" &&
      text(child, "name")?.startsWith("dev.example.app."),
  );
  assert.equal(grants.length, 1);
  assert.equal(text(grants[0], "name"), text(permission, "name"));

  const internet = document.root.children.find(
    (child) => child.name === "uses-permission" && text(child, "name") === "android.permission.INTERNET",
  );
  assert.ok(internet, "unrelated permissions stay untouched");
});

test("patching with the same package keeps the manifest usable", () => {
  const same = patchManifestAxml(fixture, { packageName: "dev.mio.mio_shell" });
  const document = decodeAxml(same);
  assert.equal(text(document.root, "package"), "dev.mio.mio_shell");
  assert.equal(
    text(find(document, "application", "service"), "name"),
    "dev.mio.mio_shell.MioForegroundService",
  );
});

test("raising minSdk rewrites <uses-sdk> and keeps everything else", () => {
  const patched = patchManifestAxml(fixture, {
    packageName: "dev.mio.mio_shell",
    minSdk: 26,
  });
  const document = decodeAxml(patched);

  const usesSdk = find(document, "uses-sdk");
  const minSdk = attribute(usesSdk, "minSdkVersion");
  assert.equal(minSdk?.resourceId, 0x0101020c);
  assert.equal(minSdk?.value.type, 0x10);
  assert.equal(minSdk?.value.data, 26);
  assert.equal(minSdk?.rawValue, null);
  // Only minSdkVersion moves: targetSdkVersion and the rest stay as they were.
  assert.equal(attribute(usesSdk, "targetSdkVersion")?.value.data, 36);
  assert.equal(text(document.root, "package"), "dev.mio.mio_shell");
  assert.ok(find(document, "application", "service"));

  // The raised value survives another encode/decode round trip unchanged.
  assert.deepEqual(shape(decodeAxml(encodeAxml(document)).root), shape(document.root));
});

test("a minSdk equal to the template's own is accepted unchanged", () => {
  const document = decodeAxml(
    patchManifestAxml(fixture, { packageName: "dev.mio.mio_shell", minSdk: 24 }),
  );
  assert.equal(attribute(find(document, "uses-sdk"), "minSdkVersion")?.value.data, 24);
  assert.deepEqual(shape(document.root), shape(decodeAxml(fixture).root));
});

test("a patch without minSdk keeps the template's minimum", () => {
  const document = decodeAxml(
    patchManifestAxml(fixture, { packageName: "dev.example.app" }),
  );
  assert.equal(attribute(find(document, "uses-sdk"), "minSdkVersion")?.value.data, 24);
});

test("refuses to lower minSdk below the template's minimum", () => {
  assert.throws(
    () => patchManifestAxml(fixture, { packageName: "dev.mio.mio_shell", minSdk: 23 }),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      assert.match(message, /android\.minSdk 23 is lower than the template's minSdkVersion 24/);
      assert.match(message, /engine/);
      return true;
    },
  );
});

test("refuses a minSdk that is not a positive integer", () => {
  assert.throws(
    () => patchManifestAxml(fixture, { packageName: "dev.mio.mio_shell", minSdk: 24.5 }),
    /android\.minSdk must be a positive integer/,
  );
});

test("a capability plan drops exactly the permissions it names", () => {
  const patched = decodeAxml(
    patchManifestAxml(fixture, {
      packageName: "dev.mio.mio_shell",
      plan: {
        permissionsToRemove: [
          "android.permission.POST_NOTIFICATIONS",
          "android.permission.READ_MEDIA_IMAGES",
          "android.permission.READ_MEDIA_VIDEO",
          "android.permission.FOREGROUND_SERVICE",
          "android.permission.FOREGROUND_SERVICE_DATA_SYNC",
        ],
      },
    }),
  );
  const names = permissionNames(patched);
  for (const removed of [
    "android.permission.POST_NOTIFICATIONS",
    "android.permission.READ_MEDIA_IMAGES",
    "android.permission.READ_MEDIA_VIDEO",
    "android.permission.FOREGROUND_SERVICE",
    "android.permission.FOREGROUND_SERVICE_DATA_SYNC",
  ]) {
    assert.ok(!names.includes(removed), `${removed} should be gone`);
  }
  // The shell itself needs these two, and a capability set never touches them.
  assert.ok(names.includes("android.permission.INTERNET"));
  assert.ok(names.includes("dev.mio.mio_shell.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION"));
  assert.ok(names.includes("android.permission.READ_EXTERNAL_STORAGE"));

  // The rest of the manifest is untouched.
  assert.deepEqual(shape(application(patched)!), shape(application(decodeAxml(fixture))!));
});

test("a capability plan adds a missing permission exactly once", () => {
  const patched = decodeAxml(
    patchManifestAxml(fixture, {
      packageName: "dev.mio.mio_shell",
      plan: {
        permissionsToAdd: ["android.permission.CAMERA", "android.permission.CAMERA"],
      },
    }),
  );
  const names = permissionNames(patched);
  assert.equal(names.filter((name) => name === "android.permission.CAMERA").length, 1);

  const added = patched.root.children.find(
    (child) => text(child, "name") === "android.permission.CAMERA",
  );
  // Without the framework resource ID aapt2 would not treat it as a permission.
  assert.equal(attribute(added, "name")?.resourceId, 0x01010003);

  // Adding something the template already declares keeps the single entry.
  const withExisting = decodeAxml(
    patchManifestAxml(fixture, {
      packageName: "dev.mio.mio_shell",
      plan: { permissionsToAdd: ["android.permission.INTERNET"] },
    }),
  );
  assert.equal(
    permissionNames(withExisting).filter((name) => name === "android.permission.INTERNET").length,
    1,
  );
});

test("a capability plan removes the foreground service by simple name", () => {
  const patched = decodeAxml(
    patchManifestAxml(fixture, {
      packageName: "dev.mio.mio_shell",
      plan: { servicesToRemove: ["MioForegroundService"] },
    }),
  );
  const app = application(patched)!;
  assert.ok(!app.children.some((child) => child.name === "service"));
  assert.ok(app.children.some((child) => child.name === "activity"));
  assert.ok(app.children.some((child) => child.name === "provider"));
});

test("a capability plan writes the foreground service type bitmask", () => {
  const patched = decodeAxml(
    patchManifestAxml(fixture, {
      packageName: "dev.mio.mio_shell",
      plan: { foregroundServiceTypeMask: 2 },
    }),
  );
  const service = application(patched)!.children.find(
    (child) =>
      child.name === "service" && text(child, "name")?.endsWith("MioForegroundService") === true,
  );
  assert.ok(service, "MioForegroundService should still be present");
  const type = attribute(service, "foregroundServiceType");
  assert.equal(type?.value.type, 0x10, "the value must be a typed integer, not a string");
  assert.equal(type?.value.data, 2);
});

test("adding an attribute the resource map does not know is a build error", () => {
  const stripped = decodeAxml(fixture);
  stripped.resourceIds.delete("name");
  const encoded = encodeAxml(stripped);

  assert.throws(
    () =>
      patchManifestAxml(encoded, {
        packageName: "dev.mio.mio_shell",
        plan: { permissionsToAdd: ["android.permission.CAMERA"] },
      }),
    /resource map has no id/,
  );
});

/**
 * aapt2 is the reference parser: when the SDK is around, check that it reads
 * our encoding exactly like the original manifest. Skipped elsewhere.
 */
const aapt2 = findAapt2();
test(
  "aapt2 reads the encoded manifest like the original",
  { skip: aapt2 === undefined ? "aapt2 not found" : false },
  async () => {
  const [original, round, patched] = await Promise.all([
    dump(aapt2!, fixture),
    dump(aapt2!, encodeAxml(decodeAxml(fixture))),
    dump(aapt2!, patchManifestAxml(fixture, { packageName: "dev.example.app" })),
  ]);
  assert.equal(round, original, "round-trip changes what aapt2 sees");
  assert.match(patched, /package="dev\.example\.app"/);
  assert.match(patched, /MioForegroundService" \(Raw: "dev\.mio\.mio_shell\.MioForegroundService"\)/);
});

test(
  "aapt2 reads the patched minSdk",
  { skip: aapt2 === undefined ? "aapt2 not found" : false },
  async () => {
    const patched = await dump(
      aapt2!,
      patchManifestAxml(fixture, { packageName: "dev.mio.mio_shell", minSdk: 26 }),
    );
    // The resource ID is what makes aapt2 (and therefore Android) treat this as
    // a framework attribute rather than an unrelated string attribute.
    assert.match(patched, /minSdkVersion\(0x0101020c\)=26/);
    assert.match(patched, /targetSdkVersion\(0x01010270\)=36/);
    assert.match(patched, /package="dev\.mio\.mio_shell"/);
  },
);

test(
  "aapt2 reads a manifest patched by a capability plan",
  { skip: aapt2 === undefined ? "aapt2 not found" : false },
  async () => {
    const patched = await dump(
      aapt2!,
      patchManifestAxml(fixture, {
        packageName: "dev.mio.mio_shell",
        plan: {
          permissionsToRemove: ["android.permission.POST_NOTIFICATIONS"],
          permissionsToAdd: ["android.permission.CAMERA"],
          servicesToRemove: ["MioForegroundService"],
        },
      }),
    );
    // The resource ID proves aapt2 reads it as a framework attribute; a plain
    // string attribute would show up without `(0x01010003)`.
    assert.match(patched, /name\(0x01010003\)="android\.permission\.CAMERA"/);
    assert.doesNotMatch(patched, /android\.permission\.POST_NOTIFICATIONS/);
    assert.doesNotMatch(patched, /MioForegroundService/);
    assert.match(patched, /name\(0x01010003\)="android\.permission\.INTERNET"/);
  },
);

async function dump(tool: string, manifest: Buffer): Promise<string> {
  const file = join(tmpdir(), `mio-axml-${process.pid}-${Math.random().toString(36).slice(2)}.zip`);
  await new Promise<void>((resolve, reject) => {
    const zip = new yazl.ZipFile();
    zip.addBuffer(manifest, "AndroidManifest.xml");
    zip.end();
    zip.outputStream
      .pipe(createWriteStream(file))
      .on("close", resolve)
      .on("error", reject);
  });
  try {
    return execFileSync(tool, ["dump", "xmltree", file, "--file", "AndroidManifest.xml"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } finally {
    rmSync(file, { force: true });
  }
}

function findAapt2(): string | undefined {
  const explicit = process.env.MIO_AAPT2;
  if (explicit !== undefined && existsSync(explicit)) return explicit;
  const homes = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT].filter(
    (value): value is string => typeof value === "string" && value.length > 0,
  );
  for (const home of homes) {
    const buildTools = join(home, "build-tools");
    if (!existsSync(buildTools)) continue;
    for (const version of readdirSync(buildTools).sort().reverse()) {
      for (const name of ["aapt2", "aapt2.exe"]) {
        const candidate = join(buildTools, version, name);
        if (existsSync(candidate)) return candidate;
      }
    }
  }
  return undefined;
}
