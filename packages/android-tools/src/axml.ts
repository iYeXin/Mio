import { Buffer } from "node:buffer";

// Binary XML (AXML) as used by AndroidManifest.xml.
//
// The old implementation rewrote the string pool in place, so it could only
// change existing strings and numbers. Decoding to a model and encoding it back
// keeps every element, attribute and resource ID, and lets later work add
// permissions or meta-data without a second binary editor.
//
// The format is stable (chunked, little endian):
//
//   XML header
//   string pool
//   resource map        attribute name string index -> framework/app resource ID
//   start namespace ... elements ... end namespace
//
// The resource map is what makes attributes work: Android resolves
// `android:versionCode` through the ID stored there, not through the name.

const RES_XML_TYPE = 0x0003;
const RES_STRING_POOL_TYPE = 0x0001;
const RES_XML_RESOURCE_MAP_TYPE = 0x0180;
const RES_XML_START_NAMESPACE_TYPE = 0x0100;
const RES_XML_END_NAMESPACE_TYPE = 0x0101;
const RES_XML_START_ELEMENT_TYPE = 0x0102;
const RES_XML_END_ELEMENT_TYPE = 0x0103;
const RES_XML_CDATA_TYPE = 0x0104;
const NO_INDEX = 0xffffffff;
const TYPE_STRING = 0x03;
const TYPE_INT_DEC = 0x10;

const NODE_HEADER_SIZE = 16;
const ELEMENT_HEADER_SIZE = 36;
const ATTRIBUTE_SIZE = 20;
const STRING_POOL_HEADER_SIZE = 28;

export interface ManifestPatch {
  packageName: string;
  versionCode?: number;
  versionName?: string;
  appName?: string;
  /**
   * Target `<uses-sdk android:minSdkVersion>`.
   *
   * Raising it is a rewrite of the existing attribute; lowering it is rejected
   * because the shell ships a precompiled engine built for the template's own
   * minimum. Omitted means "leave the template's value alone".
   */
  minSdk?: number;
  /**
   * Entries to add or drop, usually derived from the app's capability set.
   *
   * Applied after rebranding, so names here are final. Every operation is
   * idempotent: dropping something that is absent is a no-op, adding something
   * that exists keeps the template's entry untouched.
   */
  plan?: ManifestPlan;
}

/**
 * Manifest entries a capability set adds or drops.
 *
 * Adding an element is only allowed when every attribute it needs already has a
 * resource-map ID: a new attribute name would encode as ID 0 and aapt2 would
 * read it as a plain string, silently ignoring it. The template declares the
 * attributes these plans need, so the guard only fires on a template that was
 * built without them.
 */
export interface ManifestPlan {
  /** `<uses-permission android:name>` entries to append when missing. */
  permissionsToAdd?: string[];
  /** `<uses-permission>` entries to drop. */
  permissionsToRemove?: string[];
  /** `<application>` services to drop, by full class name or `.Class` suffix. */
  servicesToRemove?: string[];
  /**
   * Bitmask written to `<service android:foregroundServiceType>` for the
   * template's MioForegroundService. Keeps the manifest type in sync with the
   * type permission selected by the app's capability declaration.
   */
  foregroundServiceTypeMask?: number;
}

/** A typed attribute value: `data` is a string index for strings, else a number. */
export interface AxmlValue {
  type: number;
  data: number | string;
}

export interface AxmlAttribute {
  /** Namespace URI, or null for attributes without one (e.g. `package`). */
  namespace: string | null;
  name: string;
  /** Framework/app attribute ID recovered from the resource map; 0 when none. */
  resourceId: number;
  /** Raw text, when the encoder kept one; null for numeric values. */
  rawValue: string | null;
  value: AxmlValue;
}

export interface AxmlElement {
  namespace: string | null;
  name: string;
  line: number;
  endLine: number;
  attributes: AxmlAttribute[];
  children: AxmlElement[];
}

export interface AxmlNamespace {
  prefix: string;
  uri: string;
  line: number;
}

export interface AxmlDocument {
  namespaces: AxmlNamespace[];
  root: AxmlElement;
  /** Attribute name -> resource ID, recovered from the resource map. */
  resourceIds: Map<string, number>;
}

interface StringPool {
  strings: string[];
}

export function decodeAxml(buffer: Buffer): AxmlDocument {
  if (buffer.length < 8 || buffer.readUInt16LE(0) !== RES_XML_TYPE) {
    throw new Error("not an Android binary XML document");
  }

  let strings: string[] = [];
  const resourceIds = new Map<string, number>();
  const namespaces: AxmlNamespace[] = [];
  const stack: AxmlElement[] = [];
  let root: AxmlElement | undefined;

  let offset = buffer.readUInt16LE(2);
  while (offset + 8 <= buffer.length) {
    const type = buffer.readUInt16LE(offset);
    const headerSize = buffer.readUInt16LE(offset + 2);
    const size = buffer.readUInt32LE(offset + 4);
    if (size < 8 || offset + size > buffer.length || headerSize < 8) {
      throw new Error(`AXML chunk at ${offset} is truncated or malformed`);
    }
    const line = headerSize >= NODE_HEADER_SIZE ? buffer.readUInt32LE(offset + 8) : 0;

    switch (type) {
      case RES_STRING_POOL_TYPE: {
        strings = decodeStringPool(buffer, offset).strings;
        break;
      }
      case RES_XML_RESOURCE_MAP_TYPE: {
        const count = (size - 8) / 4;
        for (let index = 0; index < count; index += 1) {
          const id = buffer.readUInt32LE(offset + 8 + index * 4);
          const name = strings[index];
          if (id !== 0 && name !== undefined) resourceIds.set(name, id);
        }
        break;
      }
      case RES_XML_START_NAMESPACE_TYPE: {
        const ext = offset + headerSize;
        namespaces.push({
          prefix: stringAt(strings, buffer.readUInt32LE(ext)),
          uri: stringAt(strings, buffer.readUInt32LE(ext + 4)),
          line,
        });
        break;
      }
      case RES_XML_START_ELEMENT_TYPE: {
        const element = decodeElement(buffer, offset, headerSize, strings, resourceIds);
        if (stack.length > 0) {
          stack[stack.length - 1]!.children.push(element);
        } else if (root === undefined) {
          root = element;
        } else {
          throw new Error("AXML has more than one root element");
        }
        stack.push(element);
        break;
      }
      case RES_XML_END_ELEMENT_TYPE: {
        const ext = offset + headerSize;
        const name = stringAt(strings, buffer.readUInt32LE(ext + 4));
        const current = stack.pop();
        if (current === undefined || current.name !== name) {
          throw new Error(`AXML end element </${name}> does not match <${current?.name ?? "?"}>`);
        }
        current.endLine = line;
        break;
      }
      case RES_XML_CDATA_TYPE:
        throw new Error("AXML CDATA sections are not supported in a manifest");
      case RES_XML_END_NAMESPACE_TYPE:
        break;
      default:
        break;
    }

    offset += size;
  }

  if (root === undefined) throw new Error("AXML has no root element");
  if (stack.length > 0) {
    throw new Error(`AXML ends inside <${stack[stack.length - 1]!.name}>`);
  }
  return { namespaces, root, resourceIds };
}

function decodeElement(
  buffer: Buffer,
  offset: number,
  headerSize: number,
  strings: string[],
  resourceIds: Map<string, number>,
): AxmlElement {
  const ext = offset + headerSize;
  const namespace = namespaceAt(strings, buffer.readUInt32LE(ext));
  const name = stringAt(strings, buffer.readUInt32LE(ext + 4));
  const attributeStart = buffer.readUInt16LE(ext + 8);
  const attributeSize = buffer.readUInt16LE(ext + 10);
  const attributeCount = buffer.readUInt16LE(ext + 12);
  if (attributeSize < ATTRIBUTE_SIZE) {
    throw new Error(`AXML attribute size ${attributeSize} is too small`);
  }

  const attributes: AxmlAttribute[] = [];
  for (let index = 0; index < attributeCount; index += 1) {
    const at = ext + attributeStart + index * attributeSize;
    if (at + ATTRIBUTE_SIZE > offset + buffer.readUInt32LE(offset + 4)) {
      throw new Error("AXML attribute runs past its element chunk");
    }
    const attributeNamespace = namespaceAt(strings, buffer.readUInt32LE(at));
    const attributeName = stringAt(strings, buffer.readUInt32LE(at + 4));
    const rawIndex = buffer.readUInt32LE(at + 8);
    const dataType = buffer[at + 15] ?? 0;
    const data = buffer.readUInt32LE(at + 16);
    attributes.push({
      namespace: attributeNamespace,
      name: attributeName,
      resourceId: resourceIds.get(attributeName) ?? 0,
      rawValue: rawIndex === NO_INDEX ? null : stringAt(strings, rawIndex),
      value: {
        type: dataType,
        data: dataType === TYPE_STRING ? stringAt(strings, data) : data,
      },
    });
  }

  return { namespace, name, line: buffer.readUInt32LE(offset + 8), endLine: 0, attributes, children: [] };
}

function decodeStringPool(buffer: Buffer, offset: number): StringPool {
  const headerSize = buffer.readUInt16LE(offset + 2);
  const stringCount = buffer.readUInt32LE(offset + 8);
  const styleCount = buffer.readUInt32LE(offset + 12);
  const flags = buffer.readUInt32LE(offset + 16);
  const stringsStart = buffer.readUInt32LE(offset + 20);
  if (styleCount !== 0) {
    throw new Error("AXML string pools with styles are not supported");
  }
  const utf8 = (flags & 0x100) !== 0;
  const table = offset + headerSize;
  const dataStart = offset + stringsStart;
  const strings: string[] = [];
  for (let index = 0; index < stringCount; index += 1) {
    let cursor = dataStart + buffer.readUInt32LE(table + index * 4);
    if (utf8) {
      const first = buffer.readUInt16LE(cursor);
      cursor += 2;
      let byteLength = first;
      if ((first & 0x8000) !== 0) {
        byteLength = ((first & 0x7fff) << 8) | buffer.readUInt16LE(cursor);
        cursor += 2;
      }
      strings.push(buffer.toString("utf8", cursor, cursor + byteLength));
    } else {
      const first = buffer.readUInt16LE(cursor);
      cursor += 2;
      let length = first;
      if ((first & 0x8000) !== 0) {
        length = ((first & 0x7fff) << 16) | buffer.readUInt16LE(cursor);
        cursor += 2;
      }
      strings.push(buffer.toString("utf16le", cursor, cursor + length * 2));
    }
  }
  return { strings };
}

function stringAt(strings: string[], index: number): string {
  return index === NO_INDEX ? "" : strings[index] ?? "";
}

function namespaceAt(strings: string[], index: number): string | null {
  return index === NO_INDEX ? null : strings[index] ?? null;
}

/** Serializes a decoded document back to binary XML. */
export function encodeAxml(document: AxmlDocument): Buffer {
  const strings = new StringWriter();
  const attributeNames = collectAttributeNames(document);
  for (const name of attributeNames) strings.index(name);

  const namespaceChunks: Buffer[] = [];
  for (const namespace of document.namespaces) {
    strings.index(namespace.prefix);
    strings.index(namespace.uri);
    namespaceChunks.push(
      namespaceChunk(RES_XML_START_NAMESPACE_TYPE, strings.index(namespace.prefix), strings.index(namespace.uri), namespace.line),
    );
  }
  const endNamespaceChunks = [...document.namespaces]
    .reverse()
    .map((namespace) =>
      namespaceChunk(
        RES_XML_END_NAMESPACE_TYPE,
        strings.index(namespace.prefix),
        strings.index(namespace.uri),
        namespace.line,
      ),
    );

  collectElementStrings(document.root, strings);

  const pool = stringPoolChunk(strings.values);
  const resourceMap = resourceMapChunk(attributeNames, document);
  const elements = encodeElement(document.root, strings);
  const chunks = [pool, resourceMap, ...namespaceChunks, ...elements, ...endNamespaceChunks];
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(8);
  header.writeUInt16LE(RES_XML_TYPE, 0);
  header.writeUInt16LE(8, 2);
  header.writeUInt32LE(8 + body.length, 4);
  return Buffer.concat([header, body]);
}

class StringWriter {
  private readonly indices = new Map<string, number>();
  readonly values: string[] = [];

  index(value: string): number {
    const existing = this.indices.get(value);
    if (existing !== undefined) return existing;
    const next = this.values.length;
    this.values.push(value);
    this.indices.set(value, next);
    return next;
  }
}

/**
 * Attribute name strings first: the resource map is indexed by string index, so
 * every name that carries an ID must sit in the first block.
 */
function collectAttributeNames(document: AxmlDocument): string[] {
  const withId: string[] = [];
  const withoutId: string[] = [];
  const seen = new Set<string>();
  for (const element of walk(document.root)) {
    for (const attribute of element.attributes) {
      if (seen.has(attribute.name)) continue;
      seen.add(attribute.name);
      (attribute.resourceId ? withId : withoutId).push(attribute.name);
    }
  }
  return [...withId, ...withoutId];
}

function collectElementStrings(element: AxmlElement, strings: StringWriter): void {
  strings.index(element.name);
  if (element.namespace !== null) strings.index(element.namespace);
  for (const attribute of element.attributes) {
    strings.index(attribute.name);
    if (attribute.namespace !== null) strings.index(attribute.namespace);
    if (attribute.rawValue !== null) strings.index(attribute.rawValue);
    if (typeof attribute.value.data === "string") strings.index(attribute.value.data);
  }
  for (const child of element.children) collectElementStrings(child, strings);
}

function encodeElement(element: AxmlElement, strings: StringWriter): Buffer[] {
  const attributes = element.attributes.map((attribute) => {
    const buffer = Buffer.alloc(ATTRIBUTE_SIZE);
    buffer.writeUInt32LE(attribute.namespace === null ? NO_INDEX : strings.index(attribute.namespace), 0);
    buffer.writeUInt32LE(strings.index(attribute.name), 4);
    buffer.writeUInt32LE(attribute.rawValue === null ? NO_INDEX : strings.index(attribute.rawValue), 8);
    buffer.writeUInt16LE(8, 12);
    buffer[15] = attribute.value.type;
    const data = attribute.value.data;
    buffer.writeUInt32LE(typeof data === "string" ? strings.index(data) : data >>> 0, 16);
    return buffer;
  });

  const header = Buffer.alloc(ELEMENT_HEADER_SIZE);
  header.writeUInt16LE(RES_XML_START_ELEMENT_TYPE, 0);
  header.writeUInt16LE(NODE_HEADER_SIZE, 2);
  header.writeUInt32LE(ELEMENT_HEADER_SIZE + attributes.length * ATTRIBUTE_SIZE, 4);
  header.writeUInt32LE(element.line, 8);
  header.writeUInt32LE(NO_INDEX, 12);
  header.writeUInt32LE(element.namespace === null ? NO_INDEX : strings.index(element.namespace), 16);
  header.writeUInt32LE(strings.index(element.name), 20);
  header.writeUInt16LE(20, 24); // attributeStart, relative to the element extension
  header.writeUInt16LE(ATTRIBUTE_SIZE, 26);
  header.writeUInt16LE(attributes.length, 28);
  header.writeUInt16LE(0, 30);
  header.writeUInt16LE(0, 32);
  header.writeUInt16LE(0, 34);

  const end = Buffer.alloc(NODE_HEADER_SIZE + 8);
  end.writeUInt16LE(RES_XML_END_ELEMENT_TYPE, 0);
  end.writeUInt16LE(NODE_HEADER_SIZE, 2);
  end.writeUInt32LE(NODE_HEADER_SIZE + 8, 4);
  end.writeUInt32LE(element.endLine || element.line, 8);
  end.writeUInt32LE(NO_INDEX, 12);
  end.writeUInt32LE(element.namespace === null ? NO_INDEX : strings.index(element.namespace), 16);
  end.writeUInt32LE(strings.index(element.name), 20);

  const chunks: Buffer[] = [header, ...attributes];
  for (const child of element.children) chunks.push(...encodeElement(child, strings));
  chunks.push(end);
  return chunks;
}

function namespaceChunk(type: number, prefix: number, uri: number, line: number): Buffer {
  const chunk = Buffer.alloc(NODE_HEADER_SIZE + 8);
  chunk.writeUInt16LE(type, 0);
  chunk.writeUInt16LE(NODE_HEADER_SIZE, 2);
  chunk.writeUInt32LE(NODE_HEADER_SIZE + 8, 4);
  chunk.writeUInt32LE(line, 8);
  chunk.writeUInt32LE(NO_INDEX, 12);
  chunk.writeUInt32LE(prefix, 16);
  chunk.writeUInt32LE(uri, 20);
  return chunk;
}

function resourceMapChunk(attributeNames: string[], document: AxmlDocument): Buffer {
  const ids = attributeNames.map((name) => document.resourceIds.get(name) ?? 0);
  const chunk = Buffer.alloc(8 + ids.length * 4);
  chunk.writeUInt16LE(RES_XML_RESOURCE_MAP_TYPE, 0);
  chunk.writeUInt16LE(8, 2);
  chunk.writeUInt32LE(chunk.length, 4);
  ids.forEach((id, index) => chunk.writeUInt32LE(id, 8 + index * 4));
  return chunk;
}

function stringPoolChunk(values: string[]): Buffer {
  const encoded: Buffer[] = [];
  const offsets: number[] = [];
  let dataLength = 0;
  for (const value of values) {
    const item = encodeStringUtf16(value);
    offsets.push(dataLength);
    encoded.push(item);
    dataLength += item.length;
    const padding = (4 - (dataLength % 4)) % 4;
    if (padding > 0) {
      encoded.push(Buffer.alloc(padding));
      dataLength += padding;
    }
  }

  const tableLength = values.length * 4;
  const chunk = Buffer.alloc(STRING_POOL_HEADER_SIZE + tableLength + dataLength);
  chunk.writeUInt16LE(RES_STRING_POOL_TYPE, 0);
  chunk.writeUInt16LE(STRING_POOL_HEADER_SIZE, 2);
  chunk.writeUInt32LE(chunk.length, 4);
  chunk.writeUInt32LE(values.length, 8);
  chunk.writeUInt32LE(0, 12); // style count
  chunk.writeUInt32LE(0, 16); // flags: UTF-16, not sorted
  chunk.writeUInt32LE(STRING_POOL_HEADER_SIZE + tableLength, 20);
  chunk.writeUInt32LE(0, 24); // styles start
  offsets.forEach((offset, index) => chunk.writeUInt32LE(offset, STRING_POOL_HEADER_SIZE + index * 4));
  let cursor = STRING_POOL_HEADER_SIZE + tableLength;
  for (const item of encoded) {
    item.copy(chunk, cursor);
    cursor += item.length;
  }
  return chunk;
}

function encodeStringUtf16(value: string): Buffer {
  const body = Buffer.from(value, "utf16le");
  const length = value.length;
  const head = Buffer.alloc(length > 0x7fff ? 4 : 2);
  if (length > 0x7fff) {
    head.writeUInt16LE(0x8000 | ((length >>> 16) & 0x7fff), 0);
    head.writeUInt16LE(length & 0xffff, 2);
  } else {
    head.writeUInt16LE(length, 0);
  }
  return Buffer.concat([head, body, Buffer.from([0, 0])]);
}

/** Namespace every `android:` attribute carries. */
const ANDROID_NAMESPACE = "http://schemas.android.com/apk/res/android";

function* walk(element: AxmlElement): Generator<AxmlElement> {
  yield element;
  for (const child of element.children) yield* walk(child);
}

function findAttribute(element: AxmlElement, name: string): AxmlAttribute | undefined {
  return element.attributes.find((attribute) => attribute.name === name);
}

function attributeString(attribute: AxmlAttribute | undefined): string | undefined {
  if (attribute === undefined) return undefined;
  return typeof attribute.value.data === "string" ? attribute.value.data : undefined;
}

function setString(attribute: AxmlAttribute, value: string): void {
  attribute.value = { type: TYPE_STRING, data: value };
  attribute.rawValue = value;
}

/**
 * Rewrites `<uses-sdk android:minSdkVersion>`.
 *
 * The value is written as `TYPE_INT_DEC` with no raw text, the same shape the
 * template uses for `versionCode`. The element itself is never created: a new
 * attribute would need a resource-map ID the encoder cannot invent, and aapt2
 * would silently read it as a plain string attribute.
 */
function patchMinSdk(manifest: AxmlElement, minSdk: number): void {
  if (!Number.isInteger(minSdk) || minSdk < 1) {
    throw new Error(`android.minSdk must be a positive integer, got ${String(minSdk)}`);
  }

  const usesSdk = manifest.children.find((child) => child.name === "uses-sdk");
  if (usesSdk === undefined) {
    throw new Error(
      "AndroidManifest.xml has no <uses-sdk> element; this build only rewrites an existing " +
        "minSdkVersion and cannot add one (the element has no resource-map entry to encode).",
    );
  }

  const attribute = findAttribute(usesSdk, "minSdkVersion");
  if (attribute === undefined) {
    throw new Error(
      "AndroidManifest.xml has no <uses-sdk android:minSdkVersion> attribute; " +
        "this build only rewrites an existing one and cannot add it.",
    );
  }

  const current = attribute.value.data;
  if (typeof current !== "number") {
    throw new Error(
      `android:minSdkVersion is not an integer in this template ` +
        `(attribute type 0x${attribute.value.type.toString(16)}); cannot rewrite it.`,
    );
  }

  if (minSdk < current) {
    throw new Error(
      `android.minSdk ${minSdk} is lower than the template's minSdkVersion ${current}. ` +
        `The shell ships a precompiled engine built for the template's minimum, so lowering it ` +
        `would install the app on devices the engine cannot run on. ` +
        `Set android.minSdk to ${current} or higher, or build a template with a lower minimum.`,
    );
  }

  if (minSdk === current) return;

  attribute.value = { type: TYPE_INT_DEC, data: minSdk };
  attribute.rawValue = null;
}

/**
 * Builds an `android:` attribute for a *new* element.
 *
 * The resource-map lookup is not optional: an attribute without an ID is
 * invisible to aapt2 and to the platform, which would turn "add a permission"
 * into a silent no-op instead of a build error.
 */
function androidAttribute(
  document: AxmlDocument,
  element: string,
  name: string,
  value: string,
): AxmlAttribute {
  const resourceId = document.resourceIds.get(name);
  if (resourceId === undefined) {
    throw new Error(
      `cannot add android:${name} to <${element}>: this template's resource map has no id ` +
        `for that attribute, so it would be encoded as an untyped string and ignored`,
    );
  }
  return {
    namespace: ANDROID_NAMESPACE,
    name,
    resourceId,
    rawValue: value,
    value: { type: TYPE_STRING, data: value },
  };
}

function usesPermissionName(element: AxmlElement): string | undefined {
  if (element.name !== "uses-permission") return undefined;
  return attributeString(findAttribute(element, "name"));
}

function addPermission(document: AxmlDocument, manifest: AxmlElement, name: string): void {
  const exists = manifest.children.some((child) => usesPermissionName(child) === name);
  if (exists) return;
  const element: AxmlElement = {
    namespace: null,
    name: "uses-permission",
    line: manifest.line,
    endLine: manifest.line,
    attributes: [androidAttribute(document, "uses-permission", "name", name)],
    children: [],
  };
  // Keep the file readable: declarations belong before <application>.
  const application = manifest.children.findIndex((child) => child.name === "application");
  manifest.children.splice(application < 0 ? manifest.children.length : application, 0, element);
}

function removePermissions(manifest: AxmlElement, names: readonly string[]): void {
  if (names.length === 0) return;
  const wanted = new Set(names);
  manifest.children = manifest.children.filter((child) => {
    const name = usesPermissionName(child);
    return name === undefined || !wanted.has(name);
  });
}

function removeServices(document: AxmlDocument, names: readonly string[]): void {
  if (names.length === 0) return;
  const application = document.root.children.find((child) => child.name === "application");
  if (application === undefined) return;
  // `.MioForegroundService`, `MioForegroundService` and the fully qualified
  // class all name the same service, and the manifest may carry either form.
  const matches = (value: string | undefined, wanted: string): boolean => {
    if (value === undefined) return false;
    const simple = wanted.replace(/^\./, "");
    return value === wanted || value === simple || value.endsWith(`.${simple}`);
  };
  application.children = application.children.filter((child) => {
    if (child.name !== "service") return true;
    const className = attributeString(findAttribute(child, "name"));
    return !names.some((name) => matches(className, name));
  });
}

function setForegroundServiceType(document: AxmlDocument, mask: number): void {
  const application = document.root.children.find((child) => child.name === "application");
  if (application === undefined) {
    throw new Error("cannot set foregroundServiceType: manifest has no <application>");
  }
  const services = application.children.filter((child) => {
    if (child.name !== "service") return false;
    const className = attributeString(findAttribute(child, "name"));
    return className === "MioForegroundService" ||
      className === ".MioForegroundService" ||
      className?.endsWith(".MioForegroundService") === true;
  });
  if (services.length === 0) {
    throw new Error("cannot set foregroundServiceType: MioForegroundService is not declared");
  }
  for (const service of services) {
    const attribute = findAttribute(service, "foregroundServiceType");
    if (attribute !== undefined) {
      attribute.value = { type: TYPE_INT_DEC, data: mask >>> 0 };
      attribute.rawValue = null;
      continue;
    }
    const resourceId = document.resourceIds.get("foregroundServiceType");
    if (resourceId === undefined) {
      throw new Error(
        "cannot add android:foregroundServiceType: this template's resource map has no id for it",
      );
    }
    service.attributes.push({
      namespace: ANDROID_NAMESPACE,
      name: "foregroundServiceType",
      resourceId,
      rawValue: null,
      value: { type: TYPE_INT_DEC, data: mask >>> 0 },
    });
  }
}

function applyManifestPlan(document: AxmlDocument, plan: ManifestPlan): void {
  const manifest = document.root;
  removePermissions(manifest, plan.permissionsToRemove ?? []);
  // Adds run after removals and after rebranding, so the names are used as given.
  for (const name of plan.permissionsToAdd ?? []) addPermission(document, manifest, name);
  removeServices(document, plan.servicesToRemove ?? []);
  if (plan.foregroundServiceTypeMask !== undefined) {
    setForegroundServiceType(document, plan.foregroundServiceTypeMask);
  }
}

/**
 * Patch a binary AndroidManifest.xml.
 *
 * The template's MainActivity and foreground service classes live in the
 * template package, so class names must survive rebranding: only the package,
 * the package-derived permission names and provider authorities are rewritten.
 */
export function patchManifestAxml(buffer: Buffer, patch: ManifestPatch): Buffer {
  const document = decodeAxml(buffer);
  const manifest = document.root;
  if (manifest.name !== "manifest") {
    throw new Error(`AndroidManifest.xml root is <${manifest.name}>, not <manifest>`);
  }

  const packageAttribute = findAttribute(manifest, "package");
  const oldPackage = attributeString(packageAttribute);
  if (packageAttribute === undefined || oldPackage === undefined || oldPackage.length === 0) {
    throw new Error("AndroidManifest.xml has no package attribute");
  }
  if (oldPackage !== patch.packageName) {
    setString(packageAttribute, patch.packageName);
    for (const element of walk(manifest)) {
      for (const attribute of element.attributes) {
        if (attribute === packageAttribute) continue;
        if (!isRebranded(element, attribute)) continue;
        const current = attributeString(attribute);
        if (current === undefined) continue;
        const next = rebrand(current, oldPackage, patch.packageName);
        if (next !== current) setString(attribute, next);
      }
    }
  }

  const versionCode = findAttribute(manifest, "versionCode");
  if (patch.versionCode !== undefined && versionCode !== undefined) {
    versionCode.value = { type: TYPE_INT_DEC, data: patch.versionCode >>> 0 };
    versionCode.rawValue = null;
  }
  const versionName = findAttribute(manifest, "versionName");
  if (patch.versionName !== undefined && versionName !== undefined) {
    setString(versionName, patch.versionName);
  }

  if (patch.minSdk !== undefined) patchMinSdk(manifest, patch.minSdk);
  if (patch.plan !== undefined) applyManifestPlan(document, patch.plan);

  const application = manifest.children.find((child) => child.name === "application");
  const label = application === undefined ? undefined : findAttribute(application, "label");
  if (patch.appName !== undefined && label !== undefined) {
    setString(label, patch.appName);
  }

  return encodeAxml(document);
}

/**
 * Whether an attribute is a package-derived identifier that must move with the
 * application ID.
 *
 * Class names (`android:name` on application/activity/service/receiver/provider)
 * point at code that still lives in the template package, so they stay.
 */
function isRebranded(element: AxmlElement, attribute: AxmlAttribute): boolean {
  if (attribute.name === "authorities") return true;
  if (attribute.name !== "name") return false;
  return element.name === "permission" || element.name === "uses-permission";
}

function rebrand(value: string, oldPackage: string, packageName: string): string {
  if (value === oldPackage) return packageName;
  if (value.startsWith(`${oldPackage}.`)) return `${packageName}${value.slice(oldPackage.length)}`;
  return value;
}

/** @deprecated Use [`decodeAxml`]; kept for callers of the old parser. */
export const parseAxml = decodeAxml;
