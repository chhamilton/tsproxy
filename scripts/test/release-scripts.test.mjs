import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as wbn from "wbn";
import * as wbnSign from "wbn-sign";
import { describe, expect, it } from "vitest";
import {
  IWA_CSP,
  signAndVerifyBundle,
  signUnsignedWbn,
  validateUnsignedBundle,
} from "../../packages/iwa/scripts/sign-wbn.mjs";
import {
  GOOGLE_SITE_VERIFICATION,
  buildUpdateManifest,
  compareChromeVersions,
  extractSwbnReleases,
  renderIwaHtml,
  renderLandingHtml,
  renderPrivacyHtml,
} from "../build-pages-site.mjs";
import {
  isValidChromeVersion,
  isValidExtensionId,
  isValidHttpsUrl,
  isValidIwaBundleId,
} from "../lib/build-config.mjs";
import { packCrx3Bytes, verifyCrx3Bytes } from "../lib/crx3.mjs";

function makeTestUnsignedWbn(originWithSlash, manifestOverrides = {}, extraExchanges = []) {
  const builder = new wbn.BundleBuilder();
  const baseHeaders = {
    "Content-Type": "text/html; charset=utf-8",
    "Cross-Origin-Embedder-Policy": "require-corp",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Security-Policy": IWA_CSP,
  };
  builder.addExchange(originWithSlash, 200, baseHeaders, Buffer.from("<!doctype html><html></html>"));
  const manifest = {
    name: "TsProxy Test",
    version: "1.2.3",
    ...manifestOverrides,
  };
  builder.addExchange(
    new URL(".well-known/manifest.webmanifest", originWithSlash).toString(),
    200,
    { ...baseHeaders, "Content-Type": "application/manifest+json; charset=utf-8" },
    Buffer.from(JSON.stringify(manifest))
  );
  for (const rel of [
    "workers/clock-worker.js",
    "workers/engine-worker.js",
    "wasm/tsproxy.wasm.gz",
    ...extraExchanges,
  ]) {
    builder.addExchange(
      new URL(rel, originWithSlash).toString(),
      200,
      { ...baseHeaders, "Content-Type": "application/octet-stream" },
      Buffer.from("ok")
    );
  }
  return builder.createBundle();
}

describe("release scripts", () => {
  it("validates IWA bundle IDs, extension IDs, and HTTPS URLs in build-config.mjs", () => {
    const validBundleId = "a".repeat(56);
    expect(isValidIwaBundleId(validBundleId)).toBe(true);
    expect(isValidIwaBundleId("A".repeat(56))).toBe(false);
    expect(isValidIwaBundleId("short")).toBe(false);

    const validExtId = "a".repeat(32);
    expect(isValidExtensionId(validExtId)).toBe(true);
    expect(isValidExtensionId("z".repeat(32))).toBe(false);
    expect(isValidExtensionId("abc")).toBe(false);

    expect(isValidHttpsUrl("https://example.com/manifest.json")).toBe(true);
    expect(isValidHttpsUrl("https://")).toBe(false);
    expect(isValidHttpsUrl("http://example.com/manifest.json")).toBe(false);
    expect(isValidHttpsUrl("")).toBe(false);
    expect(isValidHttpsUrl("not-a-url")).toBe(false);

    expect(isValidChromeVersion("0.4.3")).toBe(true);
    expect(isValidChromeVersion("1.2.3.4")).toBe(true);
    expect(isValidChromeVersion("v0.4.3")).toBe(false);
    expect(isValidChromeVersion("0.4")).toBe(false);
    expect(isValidChromeVersion("0.4.3-rc1")).toBe(false);
  });

  it("validates, signs, and re-verifies unsigned Web Bundles using an ephemeral Ed25519 key", async () => {
    const { privateKey } = crypto.generateKeyPairSync("ed25519");
    const webBundleId = new wbnSign.WebBundleId(privateKey);
    const bundleIdStr = webBundleId.serialize();
    const originWithSlash = webBundleId.serializeWithIsolatedWebAppOrigin();

    const unsigned = makeTestUnsignedWbn(originWithSlash, {
      version: "1.2.3",
      update_manifest_url: "https://example.com/update_manifest.json",
    });

    const ok = validateUnsignedBundle(unsigned, originWithSlash, {
      expectedVersion: "1.2.3",
      expectedUpdateManifestUrl: "https://example.com/update_manifest.json",
    });
    expect(ok.manifestVersion).toBe("1.2.3");
    expect(ok.urls.length).toBe(5);

    expect(() =>
      validateUnsignedBundle(unsigned, "isolated-app://" + "b".repeat(56) + "/")
    ).toThrow(/missing required exchange|origin/i);
    expect(() =>
      validateUnsignedBundle(unsigned, originWithSlash, { expectedVersion: "9.9.9" })
    ).toThrow(/version/i);
    expect(() =>
      validateUnsignedBundle(unsigned, originWithSlash, {
        expectedUpdateManifestUrl: "https://other.example/manifest.json",
      })
    ).toThrow(/update_manifest_url/i);

    const withUncompressedWasm = makeTestUnsignedWbn(
      originWithSlash,
      { version: "1.2.3" },
      ["wasm/tsproxy.wasm"]
    );
    expect(() => validateUnsignedBundle(withUncompressedWasm, originWithSlash)).toThrow(
      /uncompressed/i
    );

    const withSourceMap = makeTestUnsignedWbn(
      originWithSlash,
      { version: "1.2.3", update_manifest_url: "https://example.com/update_manifest.json" },
      ["workers/engine-worker.js.map"]
    );
    expect(() =>
      validateUnsignedBundle(withSourceMap, originWithSlash, {
        expectedUpdateManifestUrl: "https://example.com/update_manifest.json",
      })
    ).toThrow(/sourcemap/i);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tsproxy-wbn-test-"));
    try {
      const inPath = path.join(tmpDir, "test.wbn");
      const outPath = path.join(tmpDir, "test.swbn");
      const directOutPath = path.join(tmpDir, "direct.swbn");
      fs.writeFileSync(inPath, unsigned);

      const direct = await signAndVerifyBundle(unsigned, privateKey, bundleIdStr, directOutPath);
      expect(direct.signedBytes.byteLength).toBeGreaterThan(unsigned.byteLength);
      expect(direct.sha256).toMatch(/^[0-9a-f]{64}$/);

      const res = await signUnsignedWbn({
        inputPath: inPath,
        outputPath: outPath,
        parsedKey: { privateKey, bundleIdStr, baseOriginWithSlash: originWithSlash },
        expectedVersion: "1.2.3",
        expectedUpdateManifestUrl: "https://example.com/update_manifest.json",
      });
      expect(res.bundleIdStr).toBe(bundleIdStr);
      expect(res.exchangeCount).toBe(5);
      expect(fs.existsSync(outPath)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("packs, verifies, and rejects tampered CRX3 archives with an ephemeral RSA key", () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
      modulusLength: 2048,
    });
    const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const zipBytes = Buffer.from("PK\x03\x04dummy-extension-archive-payload", "binary");

    const crxBytes = packCrx3Bytes(zipBytes, privateKey);
    const verified = verifyCrx3Bytes(crxBytes, pubPem);
    expect(verified.crxIdHex).toMatch(/^[0-9a-f]{32}$/);
    expect(verified.zipByteLength).toBe(zipBytes.byteLength);

    const tampered = Buffer.from(crxBytes);
    tampered[tampered.length - 1] ^= 0xff;
    expect(() => verifyCrx3Bytes(tampered, pubPem)).toThrow(/signature/i);
  });

  it("builds Pages update manifest and renders landing, IWA, and privacy HTML", () => {
    expect(compareChromeVersions("0.4.2", "0.4.10")).toBeLessThan(0);
    expect(compareChromeVersions("1.0.0", "1.0.0")).toBe(0);

    const releases = [
      {
        tag_name: "v0.4.1",
        draft: false,
        prerelease: false,
        published_at: "2026-12-01T00:00:00Z",
        html_url: "https://github.com/chhamilton/tsproxy/releases/tag/v0.4.1",
        assets: [
          {
            name: "tsproxy-0.4.1.swbn",
            size: 12345,
            browser_download_url:
              "https://github.com/chhamilton/tsproxy/releases/download/v0.4.1/tsproxy-0.4.1.swbn",
          },
        ],
      },
      {
        tag_name: "v0.4.2",
        draft: true,
        prerelease: false,
        assets: [
          {
            name: "tsproxy-0.4.2.swbn",
            size: 12345,
            browser_download_url:
              "https://github.com/chhamilton/tsproxy/releases/download/v0.4.2/tsproxy-0.4.2.swbn",
          },
        ],
      },
      {
        tag_name: "v0.4.3",
        draft: false,
        prerelease: false,
        published_at: "2026-12-20T00:00:00Z",
        html_url: "https://github.com/chhamilton/tsproxy/releases/tag/v0.4.3",
        assets: [
          {
            name: "tsproxy-0.4.3.swbn",
            size: 23456,
            browser_download_url:
              "https://github.com/chhamilton/tsproxy/releases/download/v0.4.3/tsproxy-0.4.3.swbn",
          },
        ],
      },
    ];
    const swbnReleases = extractSwbnReleases(releases);
    expect(swbnReleases.map((r) => r.version)).toEqual(["0.4.3", "0.4.1"]);

    const manifest = buildUpdateManifest(swbnReleases, "https://chhamilton.github.io/tsproxy/");
    expect(manifest.versions.map((v) => v.version)).toEqual(["0.4.3", "0.4.1"]);
    expect(manifest.versions[0].src).toBe("https://chhamilton.github.io/tsproxy/tsproxy-0.4.3.swbn");
    expect(manifest.versions[1].src).toBe(
      "https://github.com/chhamilton/tsproxy/releases/download/v0.4.1/tsproxy-0.4.1.swbn"
    );

    const landing = renderLandingHtml({
      repo: "chhamilton/tsproxy",
      prodConfig: {
        extensionId: "mbiepipaplbijmeomgnooeihkmcalchl",
        iwaBundleId: "a".repeat(56),
        iwaOrigin: "isolated-app://" + "a".repeat(56),
      },
      latestRelease: swbnReleases[0],
    });
    expect(landing).toContain(GOOGLE_SITE_VERIFICATION);
    expect(landing).toContain("prefers-color-scheme");

    const iwaHtml = renderIwaHtml({
      repo: "chhamilton/tsproxy",
      baseUrl: "https://chhamilton.github.io/tsproxy/",
      manifestUrl: "https://chhamilton.github.io/tsproxy/update_manifest.json",
      prodConfig: {
        extensionId: "mbiepipaplbijmeomgnooeihkmcalchl",
        iwaBundleId: "a".repeat(56),
        iwaOrigin: "isolated-app://" + "a".repeat(56),
      },
      latestRelease: swbnReleases[0],
      manifest,
    });
    expect(iwaHtml).toContain("chrome://iwa-dev");

    const privacyHtml = renderPrivacyHtml({ repo: "chhamilton/tsproxy" });
    expect(privacyHtml).toContain("Privacy");
    for (const perm of ["proxy", "storage", "notifications", "alarms", "http://127.0.0.1/*"]) {
      expect(privacyHtml).toContain(`<code>${perm}</code>`);
    }
  });
});
