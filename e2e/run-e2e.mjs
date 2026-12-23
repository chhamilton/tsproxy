import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const e2eDir = __dirname;
const certsDir = path.join(e2eDir, ".tmp", "certs");
const binDir = path.join(e2eDir, "bin");
const composeFile = path.join(e2eDir, "docker-compose.yml");

function prepareTailscale() {
  execFileSync("node", [path.join(rootDir, "scripts/prepare-tailscale.mjs")], {
    cwd: rootDir,
    stdio: "inherit",
  });
}

function ensureBuildArtifacts() {
  const required = [
    path.join(rootDir, "packages/iwa/dist/tsproxy-dev.swbn"),
    path.join(rootDir, "packages/extension/dist-dev/manifest.json"),
    path.join(rootDir, "config/dev.json"),
  ];
  const missing = required.filter((p) => !fs.existsSync(p));
  if (missing.length > 0) {
    console.log(`Missing build artifacts (${missing.join(", ")}); running npm run build:dev ...`);
    execFileSync("npm", ["run", "build:dev"], { cwd: rootDir, stdio: "inherit" });
  }
}

function buildHarnessBinary() {
  fs.mkdirSync(binDir, { recursive: true });
  const outPath = path.join(binDir, "e2e-harness");
  console.log("Building static Go e2e-harness ...");
  execFileSync(
    "go",
    ["build", "-tags", "ts_omit_logtail", "-o", outPath, "./cmd/e2e-harness"],
    {
      cwd: path.join(rootDir, "packages/iwa-wasm"),
      env: {
        ...process.env,
        CGO_ENABLED: "0",
        GOOS: "linux",
        GOARCH: process.arch === "arm64" ? "arm64" : "amd64",
      },
      stdio: "inherit",
    }
  );
}

function generateEphemeralCerts() {
  fs.rmSync(certsDir, { recursive: true, force: true });
  fs.mkdirSync(certsDir, { recursive: true });

  const caKey = path.join(certsDir, "ca.key");
  const caCrt = path.join(certsDir, "ca.crt");
  const srvKey = path.join(certsDir, "server.key");
  const srvCsr = path.join(certsDir, "server.csr");
  const srvCrt = path.join(certsDir, "server.crt");
  const extCfg = path.join(certsDir, "server.ext");

  fs.writeFileSync(
    extCfg,
    [
      "basicConstraints=CA:FALSE",
      "keyUsage=digitalSignature,keyEncipherment",
      "extendedKeyUsage=serverAuth",
      "subjectAltName=DNS:control.e2e.test,DNS:derp.e2e.test,DNS:control2.e2e.test,DNS:derp2.e2e.test,IP:198.51.100.10,IP:198.51.100.11,IP:127.0.0.1",
      "",
    ].join("\n"),
    "utf-8"
  );

  execFileSync(
    "openssl",
    [
      "req", "-x509", "-newkey", "ec",
      "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-days", "1", "-nodes",
      "-keyout", caKey, "-out", caCrt,
      "-subj", "/CN=TsProxy E2E Root CA",
    ],
    { stdio: "inherit" }
  );

  execFileSync(
    "openssl",
    [
      "req", "-newkey", "ec",
      "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-nodes",
      "-keyout", srvKey, "-out", srvCsr,
      "-subj", "/CN=control.e2e.test",
    ],
    { stdio: "inherit" }
  );

  execFileSync(
    "openssl",
    [
      "x509", "-req", "-days", "1",
      "-in", srvCsr, "-CA", caCrt, "-CAkey", caKey, "-CAcreateserial",
      "-out", srvCrt, "-extfile", extCfg,
    ],
    { stdio: "inherit" }
  );
}

function main() {
  prepareTailscale();
  ensureBuildArtifacts();
  buildHarnessBinary();
  generateEphemeralCerts();

  try {
    execFileSync(
      "docker",
      [
        "compose",
        "-f", composeFile,
        "up",
        "--build",
        "--abort-on-container-exit",
        "--exit-code-from", "e2e-browser",
      ],
      { cwd: rootDir, stdio: "inherit" }
    );
  } finally {
    try {
      execFileSync("docker", ["compose", "-f", composeFile, "down", "-v"], {
        cwd: rootDir,
        stdio: "inherit",
      });
    } catch {
      // Ignore cleanup errors
    }
  }
}

main();
