import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as wbn from "wbn";
import * as wbnSign from "wbn-sign";
import { loadBuildConfig } from "../../../scripts/lib/build-config.mjs";
import {
  GOOGLE_SITE_VERIFICATION,
  buildPagesSite,
  buildUpdateManifest,
  compareChromeVersions,
  extractSwbnReleases,
} from "../../../scripts/build-pages-site.mjs";
import { signZipToCrx3, verifyCrx3Bytes } from "../../../scripts/lib/crx3.mjs";
import { IWA_CSP, signUnsignedWbn } from "../scripts/sign-wbn.mjs";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeTestKeypair() {
  const { privateKey } = crypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  const parsed = wbnSign.parsePemKey(privateKey);
  const bundleId = new wbnSign.WebBundleId(parsed);
  return {
    pem: privateKey,
    bundleIdStr: bundleId.serialize(),
    originWithSlash: bundleId.serializeWithIsolatedWebAppOrigin(),
  };
}

function buildMinimalUnsignedWbn(
  originWithSlash: string,
  opts: {
    version?: string;
    updateManifestUrl?: string;
    omitWasmGz?: boolean;
    includeUncompressedWasm?: boolean;
  } = {}
): Uint8Array {
  const builder = new wbn.BundleBuilder();
  const add = (rel: string, contentType: string, body: Buffer | string) => {
    builder.addExchange(
      `${originWithSlash}${rel}`,
      200,
      { "Content-Type": contentType },
      typeof body === "string" ? Buffer.from(body, "utf-8") : body
    );
  };
  add("", "text/html; charset=utf-8", "<!doctype html><title>test</title>");
  const manifest: Record<string, unknown> = {
    name: "TsProxy Test",
    version: opts.version ?? "0.3.5",
  };
  if (opts.updateManifestUrl !== undefined) {
    manifest.update_manifest_url = opts.updateManifestUrl;
  }
  add(".well-known/manifest.webmanifest", "application/manifest+json", JSON.stringify(manifest));
  add("workers/clock-worker.js", "application/javascript", "// clock");
  add("workers/engine-worker.js", "application/javascript", "// engine");
  if (!opts.omitWasmGz) {
    add("wasm/tsproxy.wasm.gz", "application/gzip", Buffer.from([0x1f, 0x8b, 0x08]));
  }
  if (opts.includeUncompressedWasm) {
    add("wasm/tsproxy.wasm", "application/wasm", Buffer.from([0x00, 0x61, 0x73, 0x6d]));
  }
  return builder.createBundle();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("loadBuildConfig", () => {
  it("fails closed in prod mode when config/prod.json is missing even if dev.json exists", () => {
    const root = makeTempDir("tsproxy-cfg-");
    const cfgDir = path.join(root, "config");
    fs.mkdirSync(cfgDir, { recursive: true });
    const kp = makeTestKeypair();
    fs.writeFileSync(
      path.join(cfgDir, "dev.json"),
      JSON.stringify({
        iwaBundleId: kp.bundleIdStr,
        iwaOrigin: `isolated-app://${kp.bundleIdStr}`,
        extensionId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        extensionPublicKey: "ZmFrZQ==",
      })
    );

    expect(() => loadBuildConfig(root, "prod")).toThrow(/Missing config file.*prod\.json/);
  });

  it("validates placeholder extensionId according to requireExtensionId", () => {
    const root = makeTempDir("tsproxy-cfg-");
    const cfgDir = path.join(root, "config");
    fs.mkdirSync(cfgDir, { recursive: true });
    const kp = makeTestKeypair();
    fs.writeFileSync(
      path.join(cfgDir, "prod.json"),
      JSON.stringify({
        iwaBundleId: kp.bundleIdStr,
        iwaOrigin: `isolated-app://${kp.bundleIdStr}`,
        extensionId: "REPLACE_WITH_CWS_EXTENSION_ID",
        extensionPublicKey: "",
        updateManifestUrl: "https://chhamilton.github.io/tsproxy/update_manifest.json",
      })
    );

    const bootstrapCfg = loadBuildConfig(root, "prod", {
      requireExtensionId: false,
      requireUpdateManifestUrl: true,
    });
    expect(bootstrapCfg.iwaBundleId).toBe(kp.bundleIdStr);

    expect(() =>
      loadBuildConfig(root, "prod", {
        requireExtensionId: true,
        requireUpdateManifestUrl: true,
      })
    ).toThrow(/extensionId.*gen:prod-keys -- --extension-id/);
  });

  it("rejects placeholder iwaBundleId and mismatched iwaOrigin", () => {
    const root = makeTempDir("tsproxy-cfg-");
    const cfgDir = path.join(root, "config");
    fs.mkdirSync(cfgDir, { recursive: true });

    fs.writeFileSync(
      path.join(cfgDir, "prod.json"),
      JSON.stringify({
        iwaBundleId: "REPLACE_WITH_PROD_IWA_WEB_BUNDLE_ID",
        iwaOrigin: "isolated-app://REPLACE_WITH_PROD_IWA_WEB_BUNDLE_ID",
        extensionId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        updateManifestUrl: "https://chhamilton.github.io/tsproxy/update_manifest.json",
      })
    );
    expect(() => loadBuildConfig(root, "prod")).toThrow(/Invalid iwaBundleId/);

    const kp = makeTestKeypair();
    fs.writeFileSync(
      path.join(cfgDir, "prod.json"),
      JSON.stringify({
        iwaBundleId: kp.bundleIdStr,
        iwaOrigin: "isolated-app://wrong",
        extensionId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        updateManifestUrl: "https://chhamilton.github.io/tsproxy/update_manifest.json",
      })
    );
    expect(() => loadBuildConfig(root, "prod")).toThrow(/iwaOrigin mismatch/);
  });

  it("accepts a complete valid prod.json", () => {
    const root = makeTempDir("tsproxy-cfg-");
    const cfgDir = path.join(root, "config");
    fs.mkdirSync(cfgDir, { recursive: true });
    const kp = makeTestKeypair();
    fs.writeFileSync(
      path.join(cfgDir, "prod.json"),
      JSON.stringify({
        iwaBundleId: kp.bundleIdStr,
        iwaOrigin: `isolated-app://${kp.bundleIdStr}`,
        extensionId: "abcdefghijklmnopabcdefghijklmnop",
        extensionPublicKey: "",
        updateManifestUrl: "https://chhamilton.github.io/tsproxy/update_manifest.json",
      })
    );

    const cfg = loadBuildConfig(root, "prod", {
      requireExtensionId: true,
      requireUpdateManifestUrl: true,
    });
    expect(cfg.extensionId).toBe("abcdefghijklmnopabcdefghijklmnop");
    expect(cfg.updateManifestUrl).toBe("https://chhamilton.github.io/tsproxy/update_manifest.json");
  });
});

describe("signUnsignedWbn", () => {
  it("signs and verifies a valid unsigned .wbn with matching key, version, and update_manifest_url", async () => {
    const dir = makeTempDir("tsproxy-sign-");
    const kp = makeTestKeypair();
    const keyPath = path.join(dir, "key.pem");
    const wbnPath = path.join(dir, "tsproxy-0.3.5.wbn");
    const swbnPath = path.join(dir, "tsproxy-0.3.5.swbn");
    const manifestUrl = "https://chhamilton.github.io/tsproxy/update_manifest.json";

    fs.writeFileSync(keyPath, kp.pem, { mode: 0o600 });
    fs.writeFileSync(
      wbnPath,
      buildMinimalUnsignedWbn(kp.originWithSlash, {
        version: "0.3.5",
        updateManifestUrl: manifestUrl,
      })
    );

    const res = await signUnsignedWbn({
      inputPath: wbnPath,
      outputPath: swbnPath,
      keyPath,
      expectedVersion: "0.3.5",
      expectedUpdateManifestUrl: manifestUrl,
    });

    expect(res.bundleIdStr).toBe(kp.bundleIdStr);
    expect(res.manifestVersion).toBe("0.3.5");
    expect(res.updateManifestUrl).toBe(manifestUrl);
    expect(res.sha256).toMatch(/^[0-9a-f]{64}$/);

    const verified = wbnSign.SignedWebBundle.fromBytes(fs.readFileSync(swbnPath));
    expect(verified.getWebBundleId()).toBe(kp.bundleIdStr);
    const sigs = verified.validateSignatures();
    expect(sigs.length).toBeGreaterThan(0);
    expect(sigs.every((s) => s.status === "success" && s.isValid)).toBe(true);
  });

  it("rejects mismatched key origin, version, update_manifest_url, and invalid wasm exchanges", async () => {
    const dir = makeTempDir("tsproxy-sign-err-");
    const kp1 = makeTestKeypair();
    const kp2 = makeTestKeypair();
    const keyPath = path.join(dir, "key.pem");
    const wbnPath = path.join(dir, "bundle.wbn");
    const swbnPath = path.join(dir, "bundle.swbn");
    const manifestUrl = "https://chhamilton.github.io/tsproxy/update_manifest.json";

    fs.writeFileSync(keyPath, kp1.pem, { mode: 0o600 });

    // Origin mismatch
    fs.writeFileSync(
      wbnPath,
      buildMinimalUnsignedWbn(kp2.originWithSlash, { version: "0.3.5", updateManifestUrl: manifestUrl })
    );
    await expect(
      signUnsignedWbn({ inputPath: wbnPath, outputPath: swbnPath, keyPath })
    ).rejects.toThrow(/missing required exchange|does not match expected origin/);

    // Version mismatch
    fs.writeFileSync(
      wbnPath,
      buildMinimalUnsignedWbn(kp1.originWithSlash, { version: "0.3.4", updateManifestUrl: manifestUrl })
    );
    await expect(
      signUnsignedWbn({
        inputPath: wbnPath,
        outputPath: swbnPath,
        keyPath,
        expectedVersion: "0.3.5",
        expectedUpdateManifestUrl: manifestUrl,
      })
    ).rejects.toThrow(/manifest version mismatch/);

    // Update manifest URL mismatch
    fs.writeFileSync(
      wbnPath,
      buildMinimalUnsignedWbn(kp1.originWithSlash, {
        version: "0.3.5",
        updateManifestUrl: "https://example.com/other.json",
      })
    );
    await expect(
      signUnsignedWbn({
        inputPath: wbnPath,
        outputPath: swbnPath,
        keyPath,
        expectedVersion: "0.3.5",
        expectedUpdateManifestUrl: manifestUrl,
      })
    ).rejects.toThrow(/update_manifest_url mismatch/);

    // Missing compressed wasm
    fs.writeFileSync(
      wbnPath,
      buildMinimalUnsignedWbn(kp1.originWithSlash, {
        version: "0.3.5",
        updateManifestUrl: manifestUrl,
        omitWasmGz: true,
      })
    );
    await expect(
      signUnsignedWbn({ inputPath: wbnPath, outputPath: swbnPath, keyPath })
    ).rejects.toThrow(/wasm\/tsproxy\.wasm\.gz/);

    // Unexpected uncompressed wasm
    fs.writeFileSync(
      wbnPath,
      buildMinimalUnsignedWbn(kp1.originWithSlash, {
        version: "0.3.5",
        updateManifestUrl: manifestUrl,
        includeUncompressedWasm: true,
      })
    );
    await expect(
      signUnsignedWbn({ inputPath: wbnPath, outputPath: swbnPath, keyPath })
    ).rejects.toThrow(/uncompressed/);
  });
});

describe("build-pages-site", () => {
  it("compares Chrome numeric versions accurately", () => {
    expect(compareChromeVersions("0.3.10", "0.3.5")).toBeGreaterThan(0);
    expect(compareChromeVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
    expect(compareChromeVersions("1.0.0", "1.0.0.0")).toBe(0);
  });

  it("filters releases and mirrors only the latest .swbn on GitHub Pages", async () => {
    const releases = [
      {
        tag_name: "v0.3.11",
        draft: true,
        prerelease: false,
        assets: [
          {
            name: "tsproxy-0.3.11.swbn",
            browser_download_url: "https://github.com/chhamilton/tsproxy/releases/download/v0.3.11/tsproxy-0.3.11.swbn",
          },
        ],
      },
      {
        tag_name: "v0.3.10-rc1",
        draft: false,
        prerelease: true,
        assets: [],
      },
      {
        tag_name: "v0.3.5",
        draft: false,
        prerelease: false,
        assets: [
          {
            name: "tsproxy-0.3.5.swbn",
            browser_download_url: "https://github.com/chhamilton/tsproxy/releases/download/v0.3.5/tsproxy-0.3.5.swbn",
          },
        ],
      },
      {
        tag_name: "v0.3.10",
        draft: false,
        prerelease: false,
        assets: [
          {
            name: "tsproxy-0.3.10.swbn",
            browser_download_url: "https://github.com/chhamilton/tsproxy/releases/download/v0.3.10/tsproxy-0.3.10.swbn",
          },
        ],
      },
      {
        tag_name: "v0.3.9",
        draft: false,
        prerelease: false,
        assets: [
          {
            name: "tsproxy-0.3.9.wbn",
            browser_download_url: "https://github.com/chhamilton/tsproxy/releases/download/v0.3.9/tsproxy-0.3.9.wbn",
          },
        ],
      },
    ];

    const filtered = extractSwbnReleases(releases);
    expect(filtered.map((r) => r.version)).toEqual(["0.3.10", "0.3.5"]);

    const manifest = buildUpdateManifest(filtered, "https://chhamilton.github.io/tsproxy");
    expect(manifest.versions).toEqual([
      {
        version: "0.3.10",
        src: "https://chhamilton.github.io/tsproxy/tsproxy-0.3.10.swbn",
        channels: ["default"],
      },
      {
        version: "0.3.5",
        src: "https://github.com/chhamilton/tsproxy/releases/download/v0.3.5/tsproxy-0.3.5.swbn",
        channels: ["default"],
      },
    ]);

    const emptyManifest = buildUpdateManifest([], "https://chhamilton.github.io/tsproxy");
    expect(emptyManifest).toEqual({ versions: [] });

    const outDir = makeTempDir("tsproxy-pages-");
    const rootDir = makeTempDir("tsproxy-root-");
    fs.mkdirSync(path.join(rootDir, "config"), { recursive: true });
    fs.writeFileSync(
      path.join(rootDir, "config", "prod.json"),
      JSON.stringify({
        iwaBundleId: "2si27jnzpdesnggfoqlc2juppt6linebv2g3avbbci74szmcqvoqaaic",
        iwaOrigin: "isolated-app://2si27jnzpdesnggfoqlc2juppt6linebv2g3avbbci74szmcqvoqaaic",
        extensionId: "REPLACE_WITH_CWS_EXTENSION_ID",
        updateManifestUrl: "https://chhamilton.github.io/tsproxy/update_manifest.json",
      })
    );
    const fakeAssetsDir = path.join(rootDir, "assets", "cws");
    fs.mkdirSync(fakeAssetsDir, { recursive: true });
    for (const f of [
      "store-icon-128.png",
      "screenshot-1-status.png",
      "screenshot-2-sharing.png",
      "screenshot-3-settings.png",
      "screenshot-4-iwa.png",
    ]) {
      fs.writeFileSync(path.join(fakeAssetsDir, f), Buffer.from(`fake-${f}`));
    }

    const fakePayload = Buffer.from("signed-bundle-bytes");
    const result = await buildPagesSite({
      rootDir,
      outDir,
      repo: "chhamilton/tsproxy",
      baseUrl: "https://chhamilton.github.io/tsproxy",
      releases,
      downloadAsset: async (_url: string, dest: string) => {
        fs.writeFileSync(dest, fakePayload);
      },
    });

    expect(result.manifest.versions).toHaveLength(2);
    expect(result.copiedAssets).toHaveLength(5);
    expect(fs.existsSync(path.join(outDir, "update_manifest.json"))).toBe(true);
    expect(fs.existsSync(path.join(outDir, ".nojekyll"))).toBe(true);
    expect(fs.existsSync(path.join(outDir, "index.html"))).toBe(true);
    expect(fs.existsSync(path.join(outDir, "iwa", "index.html"))).toBe(true);
    expect(fs.existsSync(path.join(outDir, "privacy", "index.html"))).toBe(true);
    expect(fs.existsSync(path.join(outDir, "assets", "screenshot-1-status.png"))).toBe(true);
    expect(fs.readFileSync(path.join(outDir, "tsproxy-0.3.10.swbn"))).toEqual(fakePayload);

    for (const relHtml of ["index.html", "iwa/index.html", "privacy/index.html"]) {
      const html = fs.readFileSync(path.join(outDir, relHtml), "utf-8");
      expect(html, `${relHtml} must include Search Console meta tag`).toContain(
        `<meta name="google-site-verification" content="${GOOGLE_SITE_VERIFICATION}" />`
      );
      expect(html, `${relHtml} must detect system dark/light mode`).toContain(
        "@media (prefers-color-scheme: dark)"
      );
    }
    const iwaHtml = fs.readFileSync(path.join(outDir, "iwa", "index.html"), "utf-8");
    expect(iwaHtml).toContain("chrome://iwa-dev");
    expect(iwaHtml).toContain("https://chhamilton.github.io/tsproxy/update_manifest.json");
    expect(iwaHtml).toContain(
      "isolated-app://2si27jnzpdesnggfoqlc2juppt6linebv2g3avbbci74szmcqvoqaaic"
    );
  });
});

function makeMinimalZip(filename: string, content: Buffer): Buffer {
  const nameBuf = Buffer.from(filename, "utf-8");
  const localHeader = Buffer.alloc(30);
  localHeader.writeUInt32LE(0x04034b50, 0); // PK\x03\x04
  localHeader.writeUInt16LE(20, 4); // version needed
  localHeader.writeUInt16LE(nameBuf.length, 26);
  localHeader.writeUInt32LE(content.length, 18); // compressed size (stored)
  localHeader.writeUInt32LE(content.length, 22); // uncompressed size

  const cdHeader = Buffer.alloc(46);
  cdHeader.writeUInt32LE(0x02014b50, 0); // PK\x01\x02
  cdHeader.writeUInt16LE(20, 4);
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt32LE(content.length, 20);
  cdHeader.writeUInt32LE(content.length, 24);
  cdHeader.writeUInt16LE(nameBuf.length, 28);

  const cdSize = cdHeader.length + nameBuf.length;
  const cdOffset = localHeader.length + nameBuf.length + content.length;

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // PK\x05\x06
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([localHeader, nameBuf, content, cdHeader, nameBuf, eocd]);
}

describe("CRX3 signing & verification", () => {
  it("signs a ZIP to CRX3 and verifies magic, version, crx_id, and signature", async () => {
    const dir = makeTempDir("tsproxy-crx3-");
    const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const keyPath = path.join(dir, "ext-rsa.pem");
    const zipPath = path.join(dir, "ext.zip");
    const crxPath = path.join(dir, "ext.crx");
    fs.writeFileSync(keyPath, privateKey, { mode: 0o600 });
    fs.writeFileSync(zipPath, makeMinimalZip("manifest.json", Buffer.from('{"manifest_version":3}')));

    const res = await signZipToCrx3({ zipPath, outputPath: crxPath, keyPath });
    expect(res.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(res.crxIdHex).toMatch(/^[0-9a-f]{32}$/);

    const crxBytes = fs.readFileSync(crxPath);
    expect(crxBytes.subarray(0, 4).toString("ascii")).toBe("Cr24");
    expect(crxBytes.readUInt32LE(4)).toBe(3);

    const verified = verifyCrx3Bytes(crxBytes, publicKey);
    expect(verified.crxIdHex).toBe(res.crxIdHex);

    // Tampered ZIP payload fails verification
    const badZip = Buffer.from(crxBytes);
    badZip[badZip.length - 1] = (badZip[badZip.length - 1] ?? 0) ^ 0xff;
    expect(() => verifyCrx3Bytes(badZip, publicKey)).toThrow(/signature verification failed/);

    // Tampered signature/header fails verification
    const headerLen = crxBytes.readUInt32LE(8);
    const badSig = Buffer.from(crxBytes);
    const flipIdx = 12 + Math.floor(headerLen / 2);
    badSig[flipIdx] = (badSig[flipIdx] ?? 0) ^ 0x01;
    expect(() => verifyCrx3Bytes(badSig, publicKey)).toThrow();

    // Wrong expected public key fails verification
    const other = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    expect(() => verifyCrx3Bytes(crxBytes, other.publicKey)).toThrow(/does not match expected/);

    // Non-ZIP input fails signing
    const badInput = path.join(dir, "not-a-zip.bin");
    fs.writeFileSync(badInput, Buffer.from("hello world"));
    await expect(
      signZipToCrx3({ zipPath: badInput, outputPath: crxPath, keyPath })
    ).rejects.toThrow(/ZIP magic/);
  });

  it("enforces tightened IWA_CSP directives without unnecessary remote/blob allowances", () => {
    expect(IWA_CSP).toContain("base-uri 'none'");
    expect(IWA_CSP).toContain("object-src 'none'");
    expect(IWA_CSP).toContain("frame-src 'none'");
    expect(IWA_CSP).toContain("media-src 'none'");
    expect(IWA_CSP).toContain("img-src 'self'");
    expect(IWA_CSP).toContain("font-src 'self'");
    expect(IWA_CSP).toContain("worker-src 'self'");
    expect(IWA_CSP).toContain("connect-src 'self' https: wss:");
    expect(IWA_CSP).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(IWA_CSP).toContain("require-trusted-types-for 'script'");
    expect(IWA_CSP).toContain("trusted-types tsproxy-worker");
    expect(IWA_CSP).not.toContain("worker-src 'self' blob:");
    expect(IWA_CSP).not.toContain("img-src 'self' https:");
    expect(IWA_CSP).not.toContain("frame-src 'self' https:");
  });

  it("rejects .map exchanges in prod bundles, reuses parsedKey, and hardens buildPagesSite", async () => {
    const dir = makeTempDir("tsproxy-batch-a-");
    const kp = makeTestKeypair();
    const builder = new wbn.BundleBuilder();
    const add = (rel: string, contentType: string, body: Buffer | string) => {
      builder.addExchange(
        `${kp.originWithSlash}${rel}`,
        200,
        { "Content-Type": contentType },
        typeof body === "string" ? Buffer.from(body, "utf-8") : body
      );
    };
    const manifestUrl = "https://chhamilton.github.io/tsproxy/update_manifest.json";
    add("", "text/html", "<!doctype html>");
    add(
      ".well-known/manifest.webmanifest",
      "application/manifest+json",
      JSON.stringify({ name: "Test", version: "0.4.3", update_manifest_url: manifestUrl })
    );
    add("workers/clock-worker.js", "application/javascript", "// c");
    add("workers/engine-worker.js", "application/javascript", "// e");
    add("wasm/tsproxy.wasm.gz", "application/gzip", Buffer.from([0x1f, 0x8b, 0x08]));
    add("assets/main.js.map", "application/json", "{}");
    const wbnWithMap = path.join(dir, "with-map.wbn");
    const swbnOut = path.join(dir, "out.swbn");
    fs.writeFileSync(wbnWithMap, builder.createBundle());
    const parsedKey = wbnSign.parsePemKey(kp.pem);
    await expect(
      signUnsignedWbn({
        inputPath: wbnWithMap,
        outputPath: swbnOut,
        keyPath: path.join(dir, "unused.pem"),
        parsedKey: {
          privateKey: parsedKey,
          bundleIdStr: kp.bundleIdStr,
          baseOriginWithSlash: kp.originWithSlash,
        },
        expectedVersion: "0.4.3",
        expectedUpdateManifestUrl: manifestUrl,
      })
    ).rejects.toThrow(/Sourcemap/);

    // buildPagesSite fails closed when SHA256SUMS.txt lacks matching entry
    const rels = [
      {
        tag_name: "v0.4.3",
        draft: false,
        prerelease: false,
        assets: [
          {
            name: "tsproxy-0.4.3.swbn",
            browser_download_url: "https://github.com/chhamilton/tsproxy/releases/download/v0.4.3/tsproxy-0.4.3.swbn",
          },
          {
            name: "SHA256SUMS.txt",
            browser_download_url: "https://github.com/chhamilton/tsproxy/releases/download/v0.4.3/SHA256SUMS.txt",
          },
        ],
      },
    ];
    await expect(
      buildPagesSite({
        rootDir: dir,
        outDir: path.join(dir, "site1"),
        repo: "chhamilton/tsproxy",
        baseUrl: "https://chhamilton.github.io/tsproxy",
        releases: rels,
        downloadAsset: async (url: string, dest: string) => {
          fs.writeFileSync(
            dest,
            url.endsWith("SHA256SUMS.txt")
              ? `${"a".repeat(64)}  other-file.swbn\n`
              : "bundle-bytes"
          );
        },
      })
    ).rejects.toThrow(/missing an entry/);

    // Non-HTTPS browser_download_url rejected
    expect(() =>
      extractSwbnReleases([
        {
          tag_name: "v0.4.3",
          draft: false,
          prerelease: false,
          assets: [
            {
              name: "tsproxy-0.4.3.swbn",
              browser_download_url: "javascript:alert(1)",
            },
          ],
        },
      ])
    ).toThrow(/non-HTTPS/);

    // Invalid repo slug rejected
    await expect(
      buildPagesSite({
        rootDir: dir,
        outDir: path.join(dir, "site2"),
        repo: "bad repo/../../etc",
        baseUrl: "https://chhamilton.github.io/tsproxy",
        releases: [],
        skipDownload: true,
      })
    ).rejects.toThrow(/Invalid repository/);
  });
});
