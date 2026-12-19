import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "../../..");

const VERSION_TARGETS = [
  "package.json",
  "packages/shared/package.json",
  "packages/iwa/package.json",
  "packages/extension/package.json",
  "packages/iwa/public/.well-known/manifest.webmanifest",
];

describe("VERSION consistency", () => {
  it("uses a valid Chrome numeric version across all packages and manifests", () => {
    const version = fs.readFileSync(path.join(rootDir, "VERSION"), "utf-8").trim();
    expect(version).toMatch(/^\d+\.\d+\.\d+(\.\d+)?$/);

    for (const rel of VERSION_TARGETS) {
      const parsed = JSON.parse(fs.readFileSync(path.join(rootDir, rel), "utf-8")) as {
        version?: string;
      };
      expect(parsed.version, `${rel} version must match VERSION`).toBe(version);
    }
  });
});
