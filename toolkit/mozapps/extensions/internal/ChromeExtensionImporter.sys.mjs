/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at http://mozilla.org/MPL/2.0/. */

/**
 * Installs Chrome extensions (CRX3 packages) as Firefox WebExtensions.
 *
 * Trust model
 * -----------
 * Firefox normally only installs extensions signed by Mozilla. A Chrome
 * extension is instead signed by its developer (whose public key determines
 * the extension ID) and, when it comes from the Chrome Web Store, also by the
 * Web Store's publisher key. Before converting a package we verify:
 *
 *  - the developer proof whose key hashes to the CRX's declared ID, and
 *  - for Web Store installs, the Chrome Web Store publisher proof.
 *
 * The converted XPI is then recorded (by add-on ID and SHA-256 of the exact
 * converted file) in chrome-extensions.json in the profile. Package signature
 * checks in XPIInstall accept an otherwise unsigned XPI only when it matches
 * such a record; every other unsigned add-on is still rejected. Installation
 * always goes through the regular add-on install flow, so the usual
 * permission prompt is shown.
 */

const lazy = {};

ChromeUtils.defineESModuleGetters(lazy, {
  AddonManager: "resource://gre/modules/AddonManager.sys.mjs",
  ExtensionData: "resource://gre/modules/Extension.sys.mjs",
  FileUtils: "resource://gre/modules/FileUtils.sys.mjs",
});

const CRX_MAGIC = "Cr24";
const CRX3_SIGNED_DATA_PREFIX = "CRX3 SignedData\x00";

// SHA-256 of the Chrome Web Store publisher public key, as hardcoded in
// Chromium's components/crx_file/crx_verifier.cc (kPublisherKeyHash).
const CWS_PUBLISHER_KEY_HASH =
  "61f7f2a6bfcf74cd0bc1fe2497cc9b04254c658f79f2145392867ea8366367cf";

const CWS_DOWNLOAD_URL =
  "https://clients2.google.com/service/update2/crx?response=redirect" +
  "&prodversion=%PRODVERSION%&acceptformat=crx3&x=id%3D%ID%%26uc";

const ADDON_ID_SUFFIX = "@chrome-extension";
const TRUST_FILE = "chrome-extensions.json";
const SHIM_FILE = "__firefox_chrome_compat.js";
const CONTENT_SHIM_FILE = "__firefox_chrome_content_compat.js";
const MAX_CRX_SIZE = 256 * 1024 * 1024;

// Chrome extension APIs / permissions that Firefox does not implement. Used to
// explain why an extension might not fully work before it is installed.
// Chrome APIs that the generated compatibility script emulates.
const POLYFILLED_CHROME_APIS = new Set(["offscreen"]);

const UNSUPPORTED_CHROME_APIS = new Set([
  "accessibilityFeatures",
  "audio",
  "certificateProvider",
  "contentSettings",
  "debugger",
  "declarativeContent",
  "desktopCapture",
  "documentScan",
  "enterprise.deviceAttributes",
  "enterprise.hardwarePlatform",
  "enterprise.networkingAttributes",
  "enterprise.platformKeys",
  "fileBrowserHandler",
  "fileSystemProvider",
  "fontSettings",
  "gcm",
  "instanceID",
  "loginState",
  "offscreen",
  "pageCapture",
  "platformKeys",
  "power",
  "printerProvider",
  "printing",
  "printingMetrics",
  "processes",
  "readingList",
  "signedInDevices",
  "system.cpu",
  "system.display",
  "system.memory",
  "system.storage",
  "tabCapture",
  "tts",
  "ttsEngine",
  "vpnProvider",
  "wallpaper",
  "webAuthenticationProxy",
]);

// Chrome-only manifest keys with no Firefox equivalent. Dropped silently when
// harmless, otherwise reported.
const DROPPED_MANIFEST_KEYS = [
  "key",
  "update_url",
  "minimum_chrome_version",
  "differential_fingerprint",
  "current_locale",
];
const UNSUPPORTED_MANIFEST_KEYS = [
  "externally_connectable",
  "export",
  "import",
  "file_browser_handlers",
  "file_system_provider_capabilities",
  "nacl_modules",
  "oauth2",
  "sandbox",
  "tts_engine",
  "event_rules",
  "automation",
];

export class ChromeExtensionError extends Error {
  constructor(message, code) {
    super(message);
    this.name = "ChromeExtensionError";
    this.code = code;
  }
}

/* ---------- small binary helpers ---------- */

function toHex(bytes) {
  return Array.from(new Uint8Array(bytes), b =>
    b.toString(16).padStart(2, "0")
  ).join("");
}

function crxIdFromHex(hex) {
  return Array.from(hex, c => "abcdefghijklmnop"[parseInt(c, 16)]).join("");
}

function concatBytes(...parts) {
  let total = parts.reduce((n, p) => n + p.byteLength, 0);
  let out = new Uint8Array(total);
  let offset = 0;
  for (let p of parts) {
    out.set(p, offset);
    offset += p.byteLength;
  }
  return out;
}

async function sha256Hex(bytes) {
  return toHex(await crypto.subtle.digest("SHA-256", bytes));
}

/**
 * Minimal protobuf reader for the length-delimited fields used by CRX3
 * headers. Returns an array of [fieldNumber, Uint8Array].
 *
 * @param {Uint8Array} buf
 * @returns {Array<[number, Uint8Array]>}
 */
function readProtoFields(buf) {
  let fields = [];
  let i = 0;
  let readVarint = () => {
    let result = 0;
    let shift = 0;
    for (;;) {
      if (i >= buf.length || shift > 35) {
        throw new ChromeExtensionError("Malformed CRX header", "corrupt");
      }
      let byte = buf[i++];
      result += (byte & 0x7f) * 2 ** shift;
      shift += 7;
      if (byte < 0x80) {
        return result;
      }
    }
  };
  while (i < buf.length) {
    let key = readVarint();
    let field = Math.floor(key / 8);
    let wireType = key & 7;
    if (wireType == 0) {
      readVarint();
      continue;
    }
    if (wireType != 2) {
      throw new ChromeExtensionError("Unexpected CRX header field", "corrupt");
    }
    let len = readVarint();
    if (i + len > buf.length) {
      throw new ChromeExtensionError("Truncated CRX header", "corrupt");
    }
    fields.push([field, buf.subarray(i, i + len)]);
    i += len;
  }
  return fields;
}

/**
 * Converts a DER-encoded ECDSA signature into the raw r||s form WebCrypto
 * expects for P-256.
 *
 * @param {Uint8Array} der
 * @returns {Uint8Array}
 */
function ecdsaDerToRaw(der) {
  let i = 0;
  if (der[i++] != 0x30) {
    throw new ChromeExtensionError("Bad ECDSA signature", "corrupt");
  }
  if (der[i] & 0x80) {
    i += 1 + (der[i] & 0x7f);
  } else {
    i++;
  }
  let readInt = () => {
    if (der[i++] != 0x02) {
      throw new ChromeExtensionError("Bad ECDSA signature", "corrupt");
    }
    let len = der[i++];
    let value = der.subarray(i, i + len);
    i += len;
    while (value.length > 32 && value[0] == 0) {
      value = value.subarray(1);
    }
    let out = new Uint8Array(32);
    out.set(value, 32 - value.length);
    return out;
  };
  return concatBytes(readInt(), readInt());
}

/* ---------- CRX parsing and verification ---------- */

/**
 * @typedef {object} ParsedCrx
 * @property {string} crxId           Chrome extension ID (a-p alphabet).
 * @property {Uint8Array} archive     The ZIP payload.
 * @property {Uint8Array} signedHeaderData
 * @property {Array<{type: string, publicKey: Uint8Array, signature: Uint8Array}>} proofs
 */

/**
 * @param {Uint8Array} bytes
 * @returns {ParsedCrx}
 */
export function parseCrx(bytes) {
  if (bytes.length < 12) {
    throw new ChromeExtensionError("File is too small to be a CRX", "corrupt");
  }
  let magic = String.fromCharCode(...bytes.subarray(0, 4));
  if (magic != CRX_MAGIC) {
    throw new ChromeExtensionError(
      "Not a Chrome extension (CRX) file",
      "corrupt"
    );
  }
  let view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let version = view.getUint32(4, true);
  if (version != 3) {
    throw new ChromeExtensionError(
      `CRX version ${version} is not supported (only CRX3)`,
      "unsupported-crx-version"
    );
  }
  let headerSize = view.getUint32(8, true);
  if (12 + headerSize > bytes.length) {
    throw new ChromeExtensionError("Truncated CRX file", "corrupt");
  }
  let header = bytes.subarray(12, 12 + headerSize);
  let archive = bytes.subarray(12 + headerSize);

  let proofs = [];
  let signedHeaderData = null;
  for (let [field, value] of readProtoFields(header)) {
    if (field == 2 || field == 3) {
      let proof = { type: field == 2 ? "rsa" : "ecdsa" };
      for (let [f, v] of readProtoFields(value)) {
        if (f == 1) {
          proof.publicKey = v;
        } else if (f == 2) {
          proof.signature = v;
        }
      }
      if (proof.publicKey && proof.signature) {
        proofs.push(proof);
      }
    } else if (field == 10000) {
      signedHeaderData = value;
    }
  }
  if (!signedHeaderData) {
    throw new ChromeExtensionError("CRX has no signed header data", "corrupt");
  }
  let crxIdBytes = readProtoFields(signedHeaderData).find(([f]) => f == 1)?.[1];
  if (!crxIdBytes || crxIdBytes.length != 16) {
    throw new ChromeExtensionError("CRX has no extension ID", "corrupt");
  }
  return {
    crxId: crxIdFromHex(toHex(crxIdBytes)),
    crxIdHex: toHex(crxIdBytes),
    archive,
    signedHeaderData,
    proofs,
  };
}

async function verifyProof(proof, message) {
  try {
    if (proof.type == "rsa") {
      let key = await crypto.subtle.importKey(
        "spki",
        proof.publicKey,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"]
      );
      return await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        key,
        proof.signature,
        message
      );
    }
    let key = await crypto.subtle.importKey(
      "spki",
      proof.publicKey,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );
    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      ecdsaDerToRaw(proof.signature),
      message
    );
  } catch (ex) {
    console.warn("CRX proof could not be verified", ex);
    return false;
  }
}

/**
 * Verifies the developer signature (required) and the Chrome Web Store
 * publisher signature (required when `requirePublisher` is true).
 *
 * @param {ParsedCrx} crx
 * @param {object} [options]
 * @param {boolean} [options.requirePublisher]
 * @returns {Promise<{publisherVerified: boolean}>}
 */
export async function verifyCrx(crx, { requirePublisher = false } = {}) {
  let lengthBytes = new Uint8Array(4);
  new DataView(lengthBytes.buffer).setUint32(
    0,
    crx.signedHeaderData.length,
    true
  );
  let message = concatBytes(
    new TextEncoder().encode(CRX3_SIGNED_DATA_PREFIX),
    lengthBytes,
    crx.signedHeaderData,
    crx.archive
  );

  let developerVerified = false;
  let publisherVerified = false;
  for (let proof of crx.proofs) {
    let keyHash = await sha256Hex(proof.publicKey);
    if (keyHash.startsWith(crx.crxIdHex) && !developerVerified) {
      developerVerified = await verifyProof(proof, message);
    } else if (keyHash == CWS_PUBLISHER_KEY_HASH && !publisherVerified) {
      publisherVerified = await verifyProof(proof, message);
    }
  }

  if (!developerVerified) {
    throw new ChromeExtensionError(
      "The extension's developer signature is missing or invalid",
      "bad-signature"
    );
  }
  if (requirePublisher && !publisherVerified) {
    throw new ChromeExtensionError(
      "The Chrome Web Store signature is missing or invalid",
      "bad-signature"
    );
  }
  return { publisherVerified };
}

/* ---------- manifest conversion ---------- */

function collectImportScripts(source, baseDir) {
  let scripts = [];
  let re = /\bimportScripts\s*\(([^)]*)\)/g;
  let m;
  while ((m = re.exec(source))) {
    for (let lit of m[1].matchAll(/(["'`])([^"'`]+)\1/g)) {
      let url = lit[2];
      if (/^[a-z]+:/i.test(url)) {
        continue;
      }
      let path = url.startsWith("/")
        ? url.slice(1)
        : (baseDir ? baseDir + "/" : "") + url;
      let parts = [];
      for (let seg of path.split("/")) {
        if (seg == "..") {
          parts.pop();
        } else if (seg && seg != ".") {
          parts.push(seg);
        }
      }
      scripts.push(parts.join("/"));
    }
  }
  return [...new Set(scripts)];
}

function compatShimSource(preloaded) {
  return `/* Generated by Firefox when converting a Chrome extension.
 * Chrome runs this extension's background code as a service worker; Firefox
 * runs it as a background script. Scripts the worker loads with
 * importScripts() were loaded ahead of it, so those calls become no-ops.
 * chrome.offscreen is emulated with a hidden frame in the background page,
 * which supports DOM, clipboard, audio and parsing uses, but not
 * getUserMedia / getDisplayMedia capture. */
"use strict";
(() => {
  const ns = globalThis.chrome || globalThis.browser;
  if (ns && !ns.offscreen && typeof document != "undefined") {
    let frame = null;
    let frameURL = null;
    const Reason = Object.freeze(Object.fromEntries([
      "TESTING", "AUDIO_PLAYBACK", "IFRAME_SCRIPTING", "DOM_SCRAPING",
      "BLOBS", "DOM_PARSER", "USER_MEDIA", "DISPLAY_MEDIA", "WEB_RTC",
      "CLIPBOARD", "LOCAL_STORAGE", "WORKERS", "BATTERY_STATUS",
      "MATCH_MEDIA", "GEOLOCATION",
    ].map(r => [r, r])));
    const offscreen = {
      Reason,
      async createDocument({ url }) {
        if (frame) {
          throw new Error("Only a single offscreen document may be created.");
        }
        frameURL = new URL(url, location.href).href;
        frame = document.createElement("iframe");
        frame.hidden = true;
        const loaded = new Promise(resolve => frame.addEventListener("load", resolve, { once: true }));
        frame.src = frameURL;
        (document.body || document.documentElement).appendChild(frame);
        await loaded;
      },
      async closeDocument() {
        if (!frame) {
          throw new Error("No current offscreen document.");
        }
        frame.remove();
        frame = null;
        frameURL = null;
      },
      async hasDocument() {
        return !!frame;
      },
    };
    for (const target of [globalThis.chrome, globalThis.browser]) {
      if (target && !target.offscreen) {
        try { target.offscreen = offscreen; } catch (e) {}
      }
    }
    const runtime = ns.runtime;
    const getContexts = runtime?.getContexts?.bind(runtime);
    if (runtime) {
      runtime.getContexts = async (filter = {}) => {
        const types = filter.contextTypes;
        const wantsOffscreen = !types || types.includes("OFFSCREEN_DOCUMENT");
        let contexts = [];
        if (getContexts && (!types || types.some(t => t != "OFFSCREEN_DOCUMENT"))) {
          contexts = await getContexts({
            ...filter,
            contextTypes: types?.filter(t => t != "OFFSCREEN_DOCUMENT"),
          });
        }
        if (wantsOffscreen && frame &&
            (!filter.documentUrls || filter.documentUrls.includes(frameURL))) {
          contexts.push({ contextType: "OFFSCREEN_DOCUMENT", documentUrl: frameURL,
                          documentOrigin: location.origin, incognito: false,
                          frameId: -1, tabId: -1, windowId: -1, contextId: "offscreen" });
        }
        return contexts;
      };
    }
  }

  const preloaded = new Set(${JSON.stringify(preloaded)});
  if (typeof globalThis.importScripts != "function") {
    globalThis.importScripts = (...urls) => {
      for (const url of urls) {
        const path = new URL(url, location.href).pathname.replace(/^\\//, "");
        if (!preloaded.has(path)) {
          console.warn("importScripts(" + url + ") is not supported for converted Chrome extensions");
        }
      }
    };
  }
})();
`;
}

// Chrome structured-clones CustomEvent details between an extension's isolated
// world and the page's main world; Firefox needs cloneInto() for that.
const CONTENT_SHIM_SOURCE = `"use strict";
(() => {
  if (typeof cloneInto != "function" || globalThis.CustomEvent.__chromeCompat) {
    return;
  }
  const NativeCustomEvent = globalThis.CustomEvent;
  function CustomEvent(type, init) {
    if (init && init.detail !== null && typeof init.detail == "object") {
      try {
        init = { ...init, detail: cloneInto(init.detail, window, { cloneFunctions: false }) };
      } catch (e) {}
    }
    return new NativeCustomEvent(type, init);
  }
  CustomEvent.prototype = NativeCustomEvent.prototype;
  CustomEvent.__chromeCompat = true;
  globalThis.CustomEvent = CustomEvent;
})();
`;

/**
 * Rewrites a Chrome manifest into one Firefox accepts.
 *
 * @param {object} manifest   Parsed Chrome manifest.json.
 * @param {string} crxId
 * @param {function(string): Promise<string|null>} readEntry
 *   Reads a text file from the extension package.
 * @returns {Promise<{manifest: object, extraFiles: object, notes: string[], unsupported: string[]}>}
 */
export async function convertManifest(manifest, crxId, readEntry) {
  manifest = structuredClone(manifest);
  let extraFiles = {};
  let notes = [];
  let unsupported = [];

  manifest.browser_specific_settings = {
    ...manifest.browser_specific_settings,
    gecko: {
      ...manifest.browser_specific_settings?.gecko,
      id: `${crxId}${ADDON_ID_SUFFIX}`,
    },
  };

  for (let key of DROPPED_MANIFEST_KEYS) {
    delete manifest[key];
  }
  for (let key of UNSUPPORTED_MANIFEST_KEYS) {
    if (key in manifest) {
      unsupported.push(`manifest key "${key}"`);
    }
  }

  let sw = manifest.background?.service_worker;
  if (sw) {
    let swPath = sw.replace(/^\//, "");
    let baseDir = swPath.includes("/")
      ? swPath.slice(0, swPath.lastIndexOf("/"))
      : "";
    let scripts = [SHIM_FILE];
    let preloaded = [];
    if (manifest.background.type != "module") {
      let source = (await readEntry(swPath)) ?? "";
      preloaded = collectImportScripts(source, baseDir);
      scripts.push(...preloaded);
    }
    scripts.push(swPath);
    extraFiles[SHIM_FILE] = compatShimSource(preloaded);
    manifest.background = {
      scripts,
      ...(manifest.background.type ? { type: manifest.background.type } : null),
    };
    notes.push(
      "Background service worker converted to a background script" +
        (preloaded.length ? ` (preloaded: ${preloaded.join(", ")})` : "")
    );
  }

  let hasMainWorldScripts = manifest.content_scripts?.some(
    cs => cs.world == "MAIN"
  );
  if (hasMainWorldScripts) {
    for (let cs of manifest.content_scripts) {
      if (cs.world != "MAIN" && cs.js?.length) {
        cs.js = [CONTENT_SHIM_FILE, ...cs.js];
      }
    }
    extraFiles[CONTENT_SHIM_FILE] = CONTENT_SHIM_SOURCE;
    notes.push("Isolated-world events cloned for main-world content scripts");
  }

  if (manifest.side_panel?.default_path && !manifest.sidebar_action) {
    manifest.sidebar_action = {
      default_panel: manifest.side_panel.default_path,
      default_title: manifest.action?.default_title || manifest.name,
    };
    if (manifest.action?.default_icon) {
      manifest.sidebar_action.default_icon = manifest.action.default_icon;
    }
    notes.push("Side panel mapped to a Firefox sidebar");
  }
  delete manifest.side_panel;

  let perms = [
    ...(manifest.permissions || []),
    ...(manifest.optional_permissions || []),
  ];
  for (let perm of perms) {
    if (typeof perm != "string" || !UNSUPPORTED_CHROME_APIS.has(perm)) {
      continue;
    }
    if (POLYFILLED_CHROME_APIS.has(perm) && sw) {
      notes.push(
        `chrome.${perm} emulated (hidden frame in the background page)`
      );
    } else {
      unsupported.push(`chrome.${perm} API`);
    }
  }
  let keep = p => typeof p != "string" || !UNSUPPORTED_CHROME_APIS.has(p);
  if (manifest.permissions) {
    manifest.permissions = manifest.permissions.filter(keep);
  }
  if (manifest.optional_permissions) {
    manifest.optional_permissions = manifest.optional_permissions.filter(keep);
  }

  return {
    manifest,
    extraFiles,
    notes,
    unsupported: [...new Set(unsupported)],
  };
}

/* ---------- trust records ---------- */

let gTrust = null;

function trustFilePath() {
  return PathUtils.join(PathUtils.profileDir, TRUST_FILE);
}

async function loadTrust() {
  if (!gTrust) {
    try {
      gTrust = await IOUtils.readJSON(trustFilePath());
    } catch (ex) {
      gTrust = {};
    }
  }
  return gTrust;
}

async function saveTrust() {
  await IOUtils.writeJSON(trustFilePath(), gTrust, {
    tmpPath: trustFilePath() + ".tmp",
  });
}

/**
 * Used by XPIInstall: whether `file` is exactly the XPI this importer
 * produced for `addonId` after verifying its CRX signatures.
 *
 * @param {string} addonId
 * @param {nsIFile} file
 * @returns {Promise<boolean>}
 */
export async function isTrustedConvertedExtension(addonId, file) {
  if (!addonId?.endsWith(ADDON_ID_SUFFIX) || !file?.isFile()) {
    return false;
  }
  let record = (await loadTrust())[addonId];
  if (!record?.sha256) {
    return false;
  }
  let bytes = await IOUtils.read(file.path);
  return (await sha256Hex(bytes)) == record.sha256;
}

/* ---------- conversion to XPI ---------- */

function readZipEntry(zipReader, name) {
  if (!zipReader.hasEntry(name)) {
    return null;
  }
  let stream = zipReader.getInputStream(name);
  try {
    let bin = Cc["@mozilla.org/binaryinputstream;1"].createInstance(
      Ci.nsIBinaryInputStream
    );
    bin.setInputStream(stream);
    let bytes = new Uint8Array(bin.readByteArray(bin.available()));
    return new TextDecoder().decode(bytes);
  } finally {
    stream.close();
  }
}

function stripBOM(text) {
  return text.charCodeAt(0) == 0xfeff ? text.slice(1) : text;
}

/**
 * Converts verified CRX bytes into an installable XPI in the temp directory.
 *
 * @param {Uint8Array} bytes
 * @param {object} options
 * @param {string} options.source  "file" or "chrome-web-store".
 * @returns {Promise<object>}
 */
export async function convertCrx(bytes, { source }) {
  if (bytes.length > MAX_CRX_SIZE) {
    throw new ChromeExtensionError(
      "Extension package is too large",
      "too-large"
    );
  }
  let crx = parseCrx(bytes);
  let { publisherVerified } = await verifyCrx(crx, {
    requirePublisher: source == "chrome-web-store",
  });

  let file = new lazy.FileUtils.File(
    PathUtils.join(PathUtils.tempDir, `${crx.crxId}.xpi`)
  );
  file.createUnique(Ci.nsIFile.NORMAL_FILE_TYPE, lazy.FileUtils.PERMS_FILE);
  await IOUtils.write(file.path, crx.archive);

  let zipReader = Cc["@mozilla.org/libjar/zip-reader;1"].createInstance(
    Ci.nsIZipReader
  );
  let chromeManifest;
  let readEntry;
  try {
    zipReader.open(file);
    let text = readZipEntry(zipReader, "manifest.json");
    if (text == null) {
      throw new ChromeExtensionError("Package has no manifest.json", "corrupt");
    }
    chromeManifest = JSON.parse(stripBOM(text));
    let cache = new Map();
    readEntry = async name => {
      if (!cache.has(name)) {
        cache.set(name, readZipEntry(zipReader, name));
      }
      return cache.get(name);
    };
    var converted = await convertManifest(chromeManifest, crx.crxId, readEntry);
  } finally {
    zipReader.close();
  }

  let ZipWriter = Components.Constructor(
    "@mozilla.org/zipwriter;1",
    "nsIZipWriter"
  );
  let zipW = new ZipWriter();
  const PR_RDWR = 0x04;
  zipW.open(file, PR_RDWR);
  try {
    let time = Date.now() * 1000;
    let addText = (name, text) => {
      if (zipW.hasEntry(name)) {
        zipW.removeEntry(name, false);
      }
      let data = new TextEncoder().encode(text).buffer;
      let stream = Cc[
        "@mozilla.org/io/arraybuffer-input-stream;1"
      ].createInstance(Ci.nsIArrayBufferInputStream);
      stream.setData(data, 0, data.byteLength);
      zipW.addEntryStream(
        name,
        time,
        Ci.nsIZipWriter.COMPRESSION_DEFAULT,
        stream,
        false
      );
    };
    addText("manifest.json", JSON.stringify(converted.manifest, null, 2));
    for (let [name, text] of Object.entries(converted.extraFiles)) {
      addText(name, text);
    }
    if (zipW.hasEntry("_metadata/verified_contents.json")) {
      zipW.removeEntry("_metadata/verified_contents.json", false);
    }
  } finally {
    zipW.close();
  }

  let warnings = [];
  try {
    let jarURI = Services.io.newURI(
      "jar:" + Services.io.newFileURI(file).spec + "!/"
    );
    let data = new lazy.ExtensionData(jarURI);
    await data.loadManifest();
    warnings = [...(data.warnings || [])];
    if (data.errors?.length) {
      throw new ChromeExtensionError(
        `Firefox cannot load this extension: ${data.errors.join("; ")}`,
        "invalid-manifest"
      );
    }
  } catch (ex) {
    if (ex instanceof ChromeExtensionError) {
      throw ex;
    }
    console.warn("Manifest validation of converted extension failed", ex);
  }

  let addonId = converted.manifest.browser_specific_settings.gecko.id;
  let sha256 = await sha256Hex(await IOUtils.read(file.path));
  return {
    file,
    addonId,
    crxId: crx.crxId,
    name: converted.manifest.name,
    version: converted.manifest.version,
    publisherVerified,
    sha256,
    notes: converted.notes,
    unsupported: converted.unsupported,
    warnings,
  };
}

async function recordTrust(result, source) {
  let trust = await loadTrust();
  trust[result.addonId] = {
    sha256: result.sha256,
    crxId: result.crxId,
    source,
    publisherVerified: result.publisherVerified,
    version: result.version,
    date: Date.now(),
  };
  await saveTrust();
}

/* ---------- install entry points ---------- */

/**
 * Extracts a Chrome extension ID from a Web Store URL or a bare ID.
 *
 * @param {string} input
 * @returns {string|null}
 */
export function parseWebStoreId(input) {
  let m = String(input)
    .trim()
    .match(/(?:^|[/=])([a-p]{32})(?:$|[/?#&])/);
  return m ? m[1] : null;
}

async function confirmUnsupported(window, result) {
  let issues = [...result.unsupported];
  for (let w of result.warnings) {
    if (
      /permission|Unexpected property|not supported|Error processing/i.test(w)
    ) {
      issues.push(w.replace(/^Reading manifest: /, ""));
    }
  }
  if (!issues.length || !window) {
    return true;
  }
  let l10n = new Localization(["toolkit/about/aboutAddons.ftl"]);
  let [title, intro, question] = await l10n.formatValues([
    "chrome-extension-unsupported-title",
    {
      id: "chrome-extension-unsupported-intro",
      args: { name: result.name },
    },
    "chrome-extension-unsupported-question",
  ]);
  let text = `${intro}\n\n• ${[...new Set(issues)].join("\n• ")}\n\n${question}`;
  return Services.prompt.confirm(window, title, text);
}

/**
 * Converts a CRX and starts the standard Firefox install flow (which shows
 * the extension's permissions before installing).
 *
 * @param {Uint8Array} bytes
 * @param {object} options
 * @param {XULBrowserElement} options.browser   Browser to anchor prompts to.
 * @param {nsIURI} options.installingPrincipalURI
 * @param {string} options.source
 * @param {object} [options.telemetryInfo]
 * @returns {Promise<AddonInstall|null>}
 */
export async function installCrxBytes(
  bytes,
  { browser, installingURI, source, telemetryInfo }
) {
  let result = await convertCrx(bytes, { source });
  let window = browser?.ownerGlobal;
  if (!(await confirmUnsupported(window, result))) {
    result.file.remove(false);
    return null;
  }
  await recordTrust(result, source);
  let install = await lazy.AddonManager.getInstallForFile(
    result.file,
    null,
    telemetryInfo ?? { source: "about:addons", method: "install-from-crx" }
  );
  lazy.AddonManager.installAddonFromAOM(browser, installingURI, install);
  return install;
}

/**
 * Installs a .crx file from disk.
 *
 * @param {nsIFile} file
 * @param {object} options  See installCrxBytes.
 */
export async function installCrxFile(file, options) {
  let bytes = await IOUtils.read(file.path);
  return installCrxBytes(bytes, { ...options, source: "file" });
}

/**
 * Downloads an extension from the Chrome Web Store and installs it.
 *
 * @param {string} idOrUrl  Web Store URL or 32-letter extension ID.
 * @param {object} options  See installCrxBytes.
 */
export async function installFromChromeWebStore(idOrUrl, options) {
  let id = parseWebStoreId(idOrUrl);
  if (!id) {
    throw new ChromeExtensionError(
      "That doesn’t look like a Chrome Web Store link or extension ID",
      "bad-id"
    );
  }
  let url = CWS_DOWNLOAD_URL.replace("%PRODVERSION%", "140.0").replace(
    "%ID%",
    id
  );
  let response = await fetch(url, { credentials: "omit" });
  if (!response.ok) {
    throw new ChromeExtensionError(
      `Chrome Web Store download failed (HTTP ${response.status})`,
      "download-failed"
    );
  }
  let bytes = new Uint8Array(await response.arrayBuffer());
  return installCrxBytes(bytes, {
    ...options,
    source: "chrome-web-store",
    telemetryInfo: { source: "about:addons", method: "install-from-cws" },
  });
}

export const ChromeExtensionImporter = {
  ADDON_ID_SUFFIX,
  CWS_PUBLISHER_KEY_HASH,
  parseCrx,
  verifyCrx,
  convertManifest,
  convertCrx,
  parseWebStoreId,
  installCrxFile,
  installCrxBytes,
  installFromChromeWebStore,
  isTrustedConvertedExtension,
};
