import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "../../..");
const patchDir = path.join(rootDir, "patches/tailscale");
const manifestPath = path.join(patchDir, "tailscale.json");
const goModPath = path.join(rootDir, "packages/iwa-wasm/go.mod");

interface TailscaleManifest {
  repo: string;
  ref: string;
  version: string;
  patches: string[];
}

describe("pinned Tailscale patch series", () => {
  it("defines a valid pinned commit and non-empty referenced patch files with no orphans", () => {
    expect(fs.existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf-8")) as TailscaleManifest;

    expect(typeof manifest.repo).toBe("string");
    expect(manifest.repo.length).toBeGreaterThan(0);
    expect(manifest.ref).toMatch(/^[0-9a-f]{40}$/);
    expect(typeof manifest.version).toBe("string");
    expect(manifest.version.trim().length).toBeGreaterThan(0);
    expect(Array.isArray(manifest.patches)).toBe(true);
    expect(manifest.patches.length).toBeGreaterThan(0);

    for (const patchName of manifest.patches) {
      expect(path.basename(patchName)).toBe(patchName);
      const absPatch = path.join(patchDir, patchName);
      expect(fs.existsSync(absPatch), `Missing patch ${patchName}`).toBe(true);
      expect(fs.statSync(absPatch).size, `Empty patch ${patchName}`).toBeGreaterThan(0);
    }

    const diskPatches = fs
      .readdirSync(patchDir)
      .filter((f) => f.endsWith(".patch"))
      .sort();
    expect(diskPatches).toEqual([...manifest.patches].sort());
  });

  it("wires packages/iwa-wasm/go.mod to ./.tailscale-src instead of external/tailscale", () => {
    const goMod = fs.readFileSync(goModPath, "utf-8");
    expect(goMod).toContain("replace tailscale.com => ./.tailscale-src");
    expect(goMod).not.toContain("external/tailscale");
  });
});
