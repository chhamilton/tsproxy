import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

const EXT_DIR = "/artifacts/ext";
const IWA_SWBN = "/artifacts/iwa/tsproxy-dev.swbn";
const DEV_CFG = JSON.parse(fs.readFileSync("/artifacts/dev.json", "utf-8"));
const EXPECTED_VERSION = fs.readFileSync("/artifacts/VERSION", "utf-8").trim();
const EXT_ID = DEV_CFG.extensionId;
const IWA_ORIGIN = DEV_CFG.iwaOrigin;
const CONTROL_URL = "https://control.e2e.test";
const CONTROL2_URL = "https://control2.e2e.test";
const AUTH_KEY = "tskey-e2e-test";

function log(msg) {
  console.log(`[e2e ${new Date().toISOString()}] ${msg}`);
}

async function waitFor(label, fn, timeoutMs = 30_000, intervalMs = 350) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `Timed out waiting for ${label} after ${timeoutMs}ms${lastErr ? `: ${lastErr.message}` : ""}`
  );
}

async function launchProfile(
  name,
  { installIwa = false, extraExtensions = [], existingUserDataDir = null } = {}
) {
  const userDataDir = existingUserDataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), `tsproxy-${name}-`));
  const extList = [EXT_DIR, ...extraExtensions].join(",");
  const args = [
    "--no-sandbox",
    "--disable-gpu",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
    "--ignore-certificate-errors",
    "--enable-features=IsolatedWebApps,IsolatedWebAppDevMode",
    `--disable-extensions-except=${extList}`,
    `--load-extension=${extList}`,
  ];
  if (installIwa) {
    args.push(`--install-isolated-web-app-from-file=${IWA_SWBN}`);
  }

  const ctx = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    ignoreDefaultArgs: ["--disable-extensions"],
    args,
    viewport: { width: 1200, height: 850 },
  });

  ctx.on("page", (p) => {
    p.on("pageerror", (err) => log(`[${name} pageerror] ${p.url()}: ${err.message}`));
    p.on("console", (msg) => {
      const text = msg.text();
      if (
        msg.type() === "error" ||
        (msg.type() === "warning" && /Direct Sockets|UDPSocket/i.test(text))
      ) {
        log(`[${name} console.${msg.type()}] ${p.url()}: ${text}`);
      }
    });
  });

  let permPage = null;
  let permCdp = null;
  if (installIwa) {
    permPage = await ctx.newPage();
    permCdp = await ctx.newCDPSession(permPage);
    for (const perm of ["local-network", "loopback-network", "local-network-access"]) {
      try {
        await permCdp.send("Browser.setPermission", {
          permission: { name: perm },
          setting: "granted",
          origin: IWA_ORIGIN,
        });
      } catch {
        // Ignore unrecognized permission names on older Chromium builds.
      }
    }
  }

  // Wait for MV3 extension service worker(s) to come online
  await waitFor(`${name} extension service worker(s)`, async () => {
    const sws = ctx.serviceWorkers();
    const hasTsProxy = sws.some((w) => w.url().startsWith(`chrome-extension://${EXT_ID}/`));
    if (!hasTsProxy) return null;
    if (extraExtensions.length > 0 && sws.length < 1 + extraExtensions.length) return null;
    return sws;
  });

  return {
    ctx,
    userDataDir,
    async close({ keepUserDataDir = false } = {}) {
      if (permCdp) await permCdp.detach().catch(() => {});
      if (permPage) await permPage.close().catch(() => {});
      await ctx.close().catch(() => {});
      if (!keepUserDataDir) {
        fs.rmSync(userDataDir, { recursive: true, force: true });
      }
    },
  };
}

async function getBadgeText(popup) {
  return popup.evaluate(() => chrome.action.getBadgeText({}));
}

function getTsProxySw(ctx) {
  const sw = ctx.serviceWorkers().find((w) => w.url().startsWith(`chrome-extension://${EXT_ID}/`));
  assert.ok(sw, `Could not find TsProxy MV3 service worker for extension ${EXT_ID}`);
  return sw;
}

async function resetNotifRecorder(ctx) {
  const sw = getTsProxySw(ctx);
  await sw.evaluate(() => {
    if (!globalThis.__e2eNotifInstalled) {
      const origCreate = chrome.notifications.create.bind(chrome.notifications);
      const origClear = chrome.notifications.clear.bind(chrome.notifications);
      globalThis.__e2eNotifEvents = [];
      chrome.notifications.create = function (...args) {
        const hasId = typeof args[0] === "string";
        const id = hasId ? args[0] : "";
        const opts = (hasId ? args[1] : args[0]) || {};
        globalThis.__e2eNotifEvents.push({
          op: "create",
          id,
          title: opts.title ?? "",
          message: opts.message ?? "",
          buttons: Array.isArray(opts.buttons) ? opts.buttons.map((b) => b.title) : [],
          ts: Date.now(),
        });
        return origCreate(...args);
      };
      chrome.notifications.clear = function (...args) {
        const id = typeof args[0] === "string" ? args[0] : "";
        globalThis.__e2eNotifEvents.push({
          op: "clear",
          id,
          title: "",
          message: "",
          buttons: [],
          ts: Date.now(),
        });
        return origClear(...args);
      };
      globalThis.__e2eNotifInstalled = true;
    }
    globalThis.__e2eNotifEvents = [];
  });
}

async function getNotifEvents(ctx) {
  const sw = getTsProxySw(ctx);
  return sw.evaluate(() => globalThis.__e2eNotifEvents ?? []);
}

async function getActiveNotifications(popup) {
  return popup.evaluate(() => new Promise((resolve) => chrome.notifications.getAll(resolve)));
}

function createCompetingProxyExt() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "tsproxy-competing-ext-"));
  fs.writeFileSync(
    path.join(dir, "manifest.json"),
    JSON.stringify(
      {
        manifest_version: 3,
        name: "Competing Proxy Fixture",
        version: "1.0.0",
        permissions: ["proxy"],
        background: { service_worker: "bg.js" },
      },
      null,
      2
    )
  );
  fs.writeFileSync(
    path.join(dir, "bg.js"),
    `function claimProxy() {
  chrome.proxy.settings.set({ value: { mode: "direct" }, scope: "regular" }, () => {
    void chrome.runtime.lastError;
  });
}
claimProxy();
chrome.runtime.onInstalled.addListener(claimProxy);
chrome.runtime.onStartup.addListener(claimProxy);
`
  );
  return dir;
}

function tamperShareUri(uri) {
  const prefix = "tsproxy://v2/";
  assert.ok(uri.startsWith(prefix), `Unexpected share URI format: ${uri}`);
  const payload = JSON.parse(Buffer.from(uri.slice(prefix.length), "base64url").toString("utf-8"));
  assert.ok(typeof payload.secret === "string" && payload.secret.length > 0, "Missing secret in share URI");
  payload.secret = (payload.secret[0] === "A" ? "B" : "A") + payload.secret.slice(1);
  return prefix + Buffer.from(JSON.stringify(payload), "utf-8").toString("base64url");
}

function makeExpiredShareUri(uri) {
  const prefix = "tsproxy://v2/";
  assert.ok(uri.startsWith(prefix), `Unexpected share URI format: ${uri}`);
  const payload = JSON.parse(Buffer.from(uri.slice(prefix.length), "base64url").toString("utf-8"));
  payload.exp = Date.now() - 10_000;
  return prefix + Buffer.from(JSON.stringify(payload), "utf-8").toString("base64url");
}

function makeLegacyV1Uri(uri) {
  const prefix = "tsproxy://v2/";
  const payload = JSON.parse(Buffer.from(uri.slice(prefix.length), "base64url").toString("utf-8"));
  return (
    "tsproxy://v1/" +
    Buffer.from(
      JSON.stringify({
        v: 1,
        id: payload.id,
        cid: "legacy-cid-1234",
        port: payload.port,
        secret: payload.secret,
        label: payload.label,
      }),
      "utf-8"
    ).toString("base64url")
  );
}

async function openPopup(ctx) {
  const page = await ctx.newPage();
  await page.goto(`chrome-extension://${EXT_ID}/popup.html`, { waitUntil: "domcontentloaded" });
  await page.locator(".header").waitFor({ state: "visible", timeout: 15_000 });
  return page;
}

async function getExtState(popup) {
  return popup.evaluate(async () => {
    const resp = await chrome.runtime.sendMessage({ type: "popup.getState" });
    if (!resp?.ok) throw new Error(resp?.error || "popup.getState failed");
    return resp.data;
  });
}

async function adminRpc(popup, req) {
  return popup.evaluate(async (r) => {
    const resp = await chrome.runtime.sendMessage({ type: "engine.adminRpc", req: r });
    if (!resp?.ok) throw new Error(resp?.error || `engine.adminRpc(${r.method}) failed`);
    return resp.data;
  }, req);
}

async function pingPeerAlpha(popup) {
  const s = await getExtState(popup);
  const alpha = s.engines.find((e) => e.role === "admin")?.status?.peers?.find((p) => p.hostName === "peer-alpha");
  if (!alpha?.id) throw new Error("peer-alpha not found in admin status");
  return adminRpc(popup, { method: "engine.ping", params: { peerId: alpha.id } });
}

function runIp(args, { quiet = false } = {}) {
  return execFileSync("ip", args, {
    encoding: "utf-8",
    ...(quiet ? { stdio: ["ignore", "pipe", "pipe"] } : {}),
  });
}

function findInterfaceForIp(ipv4) {
  const out = runIp(["-o", "-4", "addr", "show"]);
  const needle = `inet ${ipv4}/`;
  for (const line of out.split("\n")) {
    if (line.includes(needle)) {
      const parts = line.trim().split(/\s+/);
      if (parts[1]) return parts[1].replace(/@.*$/, "");
    }
  }
  throw new Error(`Could not find network interface owning ${ipv4}: ${out}`);
}

function swapInterfaceIp(iface, oldCidr, newCidr) {
  runIp(["addr", "del", oldCidr, "dev", iface]);
  runIp(["addr", "add", newCidr, "dev", iface]);
  const after = runIp(["-o", "-4", "addr", "show", "dev", iface]).trim();
  log(`swapInterfaceIp(${iface}: ${oldCidr} -> ${newCidr}): ${after}`);
  assert.ok(after.includes(`inet ${newCidr}`), `Expected ${iface} to own ${newCidr}, got: ${after}`);
}

function listChromiumRendererPids() {
  const out = new Map();
  let entries;
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    try {
      const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf-8");
      if (!cmdline.includes("--type=renderer")) continue;
      const isExtension = cmdline.includes("--extension-process");
      const isIwa = cmdline.includes("--enable-isolated-web-apps-in-renderer");
      const status = fs.readFileSync(`/proc/${pid}/status`, "utf-8");
      const m = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
      out.set(pid, { rssKb: m ? Number(m[1]) : 0, isExtension, isIwa });
    } catch {
      // Process exited while scanning /proc
    }
  }
  return out;
}

async function triggerPageCrash(ctx, page) {
  const withTimeout = (p, ms, label) =>
    Promise.race([
      p,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error(`triggerPageCrash timeout: ${label} after ${ms}ms`)), ms)
      ),
    ]);
  const cdp = await withTimeout(ctx.newCDPSession(page), 10_000, "newCDPSession");
  const crashed = new Promise((r) => page.once("crash", r));
  try {
    await withTimeout(cdp.send("Page.crash"), 10_000, "Page.crash").catch((err) => {
      if (String(err?.message || err).includes("triggerPageCrash timeout")) {
        throw err;
      }
    });
    await Promise.race([crashed, new Promise((r) => setTimeout(r, 5_000))]);
  } finally {
    await withTimeout(cdp.detach(), 5_000, "cdp.detach").catch(() => {});
  }
}

async function ensureSshRelayEnabled(popup) {
  await clickTab(popup, "Settings");
  const sshCard = popup.locator(".card", { hasText: "SSH / SFTP Relay" });
  const sshRelayCheckbox = sshCard
    .locator("label.check-row", { hasText: "Enable localhost Corp Relay v4" })
    .locator('input[type="checkbox"]');
  if (!(await sshRelayCheckbox.isChecked())) {
    await sshRelayCheckbox.check();
  }
  return waitFor(
    "sshRelayDiag.listening === true",
    async () => {
      const s = await getExtState(popup);
      const diag = s.engines.find((e) => e.role === "admin")?.status?.sshRelayDiag;
      return diag?.listening && typeof diag.port === "number" ? diag.port : null;
    },
    10_000
  );
}

async function clickMode(popup, modeLabel) {
  await popup.locator(".mode-btn", { hasText: new RegExp(`^${modeLabel}$`) }).click();
}

async function clickTab(popup, tabLabel) {
  await popup.locator(".tab-btn", { hasText: tabLabel }).click();
}

async function fetchJson(ctx, url, timeoutMs = 10_000) {
  const page = await ctx.newPage();
  try {
    await page.goto(url, { waitUntil: "load", timeout: timeoutMs });
    const text = await page.locator("body").innerText();
    return JSON.parse(text);
  } finally {
    await page.close().catch(() => {});
  }
}

async function expectFetchBlocked(ctx, url, timeoutMs = 6_000) {
  const page = await ctx.newPage();
  try {
    let failed = false;
    try {
      await page.goto(url, { waitUntil: "load", timeout: timeoutMs });
      const text = await page.locator("body").innerText().catch(() => "");
      if (!text || /ERR_|can't be reached|refused|proxy/i.test(text)) {
        failed = true;
      }
    } catch {
      failed = true;
    }
    assert.equal(failed, true, `Expected navigation to ${url} to fail/be blocked, but it succeeded`);
  } finally {
    await page.close().catch(() => {});
  }
}

async function setAuthMode(mode) {
  const res = await fetch(`${CONTROL_URL}/e2e/auth-mode?mode=${encodeURIComponent(mode)}`, {
    method: "POST",
  });
  assert.equal(res.ok, true, `Failed to switch auth mode to ${mode}: HTTP ${res.status}`);
}

function corpRelayHttpGet(port, reqPath, origin) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: reqPath,
        method: "GET",
        headers: origin ? { Origin: origin } : {},
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf-8"),
          });
        });
      }
    );
    req.on("error", reject);
    req.end();
  });
}

function maskWsClientFrame(opcode, payload) {
  const maskKey = crypto.randomBytes(4);
  const len = payload.length;
  let headerLen = 2;
  if (len >= 126 && len <= 0xffff) headerLen = 4;
  else if (len > 0xffff) headerLen = 10;
  const out = Buffer.alloc(headerLen + 4 + len);
  out[0] = 0x80 | opcode;
  if (len < 126) {
    out[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    out[1] = 0x80 | 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 0x80 | 127;
    out.writeUInt32BE(0, 2);
    out.writeUInt32BE(len, 6);
  }
  maskKey.copy(out, headerLen);
  for (let i = 0; i < len; i++) {
    out[headerLen + 4 + i] = payload[i] ^ maskKey[i & 3];
  }
  return out;
}

function tryDecodeServerWsFrame(buf) {
  if (buf.length < 2) return null;
  const opcode = buf[0] & 0x0f;
  let len = buf[1] & 0x7f;
  let off = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = buf.readUInt32BE(6);
    off = 10;
  }
  if (buf.length < off + len) return null;
  return {
    opcode,
    payload: buf.subarray(off, off + len),
    bytesConsumed: off + len,
  };
}

function corpRelayFetchHttpJson(relayPort, targetHost, targetPort = 80, origin = "chrome-untrusted://terminal") {
  return new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(16).toString("base64");
    const socket = net.createConnection({ host: "127.0.0.1", port: relayPort });
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error(`Corp Relay WS timeout for ${targetHost}:${targetPort}`)), 10_000);

    let pending = Buffer.alloc(0);
    let upgraded = false;
    let gotConnectSuccess = false;
    let gotAck = 0n;
    const httpChunks = [];

    const parseHttpBody = () => {
      const raw = Buffer.concat(httpChunks).toString("utf-8");
      const sep = raw.indexOf("\r\n\r\n");
      if (sep === -1) return null;
      const body = raw.slice(sep + 4).trim();
      if (!body.endsWith("}")) return null;
      try {
        return JSON.parse(body);
      } catch {
        return null;
      }
    };

    socket.on("error", (err) => finish(err));
    socket.on("connect", () => {
      const reqPath = `/v4/connect?host=${encodeURIComponent(targetHost)}&port=${targetPort}&dstUsername=e2e`;
      socket.write(
        [
          `GET ${reqPath} HTTP/1.1`,
          `Host: 127.0.0.1:${relayPort}`,
          `Origin: ${origin}`,
          "Upgrade: websocket",
          "Connection: Upgrade",
          "Sec-WebSocket-Version: 13",
          `Sec-WebSocket-Key: ${wsKey}`,
          "Sec-WebSocket-Protocol: ssh",
          "",
          "",
        ].join("\r\n")
      );
    });

    socket.on("data", (chunk) => {
      pending = Buffer.concat([pending, chunk]);
      if (!upgraded) {
        const idx = pending.indexOf("\r\n\r\n");
        if (idx === -1) return;
        const hdr = pending.subarray(0, idx).toString("utf-8");
        if (!hdr.includes("101 Switching Protocols") || !/sec-websocket-protocol:\s*ssh/i.test(hdr)) {
          finish(new Error(`Unexpected WS upgrade response: ${hdr}`));
          return;
        }
        upgraded = true;
        pending = pending.subarray(idx + 4);
      }

      while (true) {
        const frame = tryDecodeServerWsFrame(pending);
        if (!frame) break;
        pending = pending.subarray(frame.bytesConsumed);
        if (frame.opcode === 0x2 && frame.payload.length >= 2) {
          const tag = frame.payload.readUInt16BE(0);
          if (tag === 1) {
            gotConnectSuccess = true;
            const httpReq = Buffer.from(
              `GET / HTTP/1.1\r\nHost: ${targetHost}\r\nConnection: close\r\n\r\n`,
              "utf-8"
            );
            const dataPkt = Buffer.alloc(6 + httpReq.length);
            dataPkt.writeUInt16BE(4, 0);
            dataPkt.writeUInt32BE(httpReq.length, 2);
            httpReq.copy(dataPkt, 6);
            socket.write(maskWsClientFrame(0x2, dataPkt));
          } else if (tag === 7 && frame.payload.length >= 10) {
            gotAck = frame.payload.readBigUInt64BE(2);
          } else if (tag === 4 && frame.payload.length >= 6) {
            const len = frame.payload.readUInt32BE(2);
            httpChunks.push(frame.payload.subarray(6, 6 + len));
            const parsed = parseHttpBody();
            if (parsed !== null && gotConnectSuccess && gotAck > 0n) {
              socket.write(maskWsClientFrame(0x8, Buffer.alloc(0)));
              finish(null, { json: parsed, ackBytes: gotAck });
              return;
            }
          }
        } else if (frame.opcode === 0x8) {
          const parsed = parseHttpBody();
          if (parsed !== null && gotConnectSuccess && gotAck > 0n) {
            finish(null, { json: parsed, ackBytes: gotAck });
            return;
          }
          const code = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 0;
          const reason = frame.payload.length > 2 ? frame.payload.subarray(2).toString("utf-8") : "";
          finish(new Error(`Corp Relay closed early: code=${code} reason=${reason}`));
          return;
        }
      }
    });
  });
}

function assertPortRefused(port) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: "127.0.0.1", port });
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error(`Expected 127.0.0.1:${port} to refuse connections, but it timed out`));
    }, 3_000);
    sock.on("connect", () => {
      clearTimeout(timer);
      sock.destroy();
      reject(new Error(`Expected 127.0.0.1:${port} to refuse connections, but it accepted`));
    });
    sock.on("error", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function runTests() {
  let profile0 = null;
  let profile1 = null;
  let profile2 = null;

  try {
    // ------------------------------------------------------------------
    // Test 1: Uninstalled IWA UX & Blank-Window Auto-Close
    // ------------------------------------------------------------------
    log("TEST 1: Uninstalled IWA UX & blank-window auto-close");
    profile0 = await launchProfile("profile0-no-iwa", { installIwa: false });
    const p0Popup = await openPopup(profile0.ctx);

    await p0Popup.getByRole("button", { name: "Install IWA" }).first().waitFor({ state: "visible" });
    await p0Popup.getByRole("button", { name: "Install IWA" }).first().click();

    await p0Popup.locator(".card-title", { hasText: "Install TsProxy Isolated Web App" }).waitFor();
    const guideText = await p0Popup.locator(".content").innerText();
    assert.ok(guideText.includes(IWA_ORIGIN), `Install guide missing expected origin ${IWA_ORIGIN}`);

    const pagesBefore = profile0.ctx.pages().length;
    await p0Popup.getByRole("button", { name: "Already Installed? Launch IWA" }).click();

    await p0Popup.locator(".banner-title", { hasText: "Local IWA Not Installed" }).waitFor({
      timeout: 12_000,
    });
    await waitFor("empty IWA window auto-close", async () => profile0.ctx.pages().length <= pagesBefore, 5_000);
    await profile0.close();
    profile0 = null;
    log("PASS TEST 1");

    // ------------------------------------------------------------------
    // Test 2: Preflight Sad Paths (Enterprise Policy Lock & Competing Extension)
    // ------------------------------------------------------------------
    log("TEST 2: Preflight sad paths (enterprise policy lock & competing proxy extension)");
    const POLICY_DIR = "/etc/opt/chrome_for_testing/policies/managed";
    const POLICY_FILE = path.join(POLICY_DIR, "tsproxy-e2e-lock.json");
    let policyProfile = null;
    try {
      fs.mkdirSync(POLICY_DIR, { recursive: true });
      fs.writeFileSync(
        POLICY_FILE,
        JSON.stringify({ ProxySettings: { ProxyMode: "direct" } }, null, 2)
      );
      policyProfile = await launchProfile("profile-policy-lock", { installIwa: false });
      const polPopup = await openPopup(policyProfile.ctx);

      const polState = await waitFor(
        "proxyLevelOfControl === not_controllable",
        async () => {
          const s = await getExtState(polPopup);
          return s.preflight?.proxyLevelOfControl === "not_controllable" ? s : null;
        },
        15_000
      );
      assert.equal(polState.preflight.canControlProxy, false);
      assert.equal(polState.preflight.proxyStatus, "error");

      await polPopup
        .locator(".banner-danger", { hasText: "Proxy Locked by Enterprise Policy" })
        .waitFor({ state: "visible" });
      for (const label of ["Direct", "Tailnet", "Combined", "Exit Node"]) {
        assert.equal(
          await polPopup.locator(".mode-btn", { hasText: new RegExp(`^${label}$`) }).isDisabled(),
          true,
          `Expected ${label} button to be disabled under enterprise policy lock`
        );
      }
      assert.equal(
        await polPopup.locator(".mode-btn", { hasText: /^Default$/ }).isDisabled(),
        false,
        "Expected Default button to remain enabled under enterprise policy lock"
      );
      assert.equal(await getBadgeText(polPopup), "LOCK");

      const rejectedPolResp = await polPopup.evaluate(async () => {
        return chrome.runtime.sendMessage({ type: "proxy.setMode", mode: "direct" });
      });
      assert.equal(rejectedPolResp?.ok, true);
      assert.equal(rejectedPolResp.data.proxyMode, "default");
      assert.match(rejectedPolResp.data.lastError || "", /enterprise policy/i);

      await clickTab(polPopup, "Settings");
      const polCardText = await polPopup
        .locator(".card", { hasText: "Permissions & Environment" })
        .innerText();
      assert.ok(
        polCardText.includes("Locked by enterprise policy"),
        `Expected policy lock text in preflight card, got: ${polCardText}`
      );
    } finally {
      if (policyProfile) await policyProfile.close();
      fs.rmSync(POLICY_FILE, { force: true });
    }

    const competingExtDir = createCompetingProxyExt();
    let compProfile = null;
    let compUserDataDir = null;
    try {
      const compProfile1 = await launchProfile("profile-competing-ext", { installIwa: false });
      compUserDataDir = compProfile1.userDataDir;
      await compProfile1.close({ keepUserDataDir: true });

      await new Promise((r) => setTimeout(r, 1200));

      compProfile = await launchProfile("profile-competing-ext-2", {
        installIwa: false,
        extraExtensions: [competingExtDir],
        existingUserDataDir: compUserDataDir,
      });
      const compPopup = await openPopup(compProfile.ctx);

      const compState = await waitFor(
        "proxyLevelOfControl === controlled_by_other_extensions",
        async () => {
          const s = await getExtState(compPopup);
          return s.preflight?.proxyLevelOfControl === "controlled_by_other_extensions" ? s : null;
        },
        15_000
      );
      assert.equal(compState.preflight.canControlProxy, false);
      assert.equal(compState.preflight.proxyStatus, "warn");

      const ovrBanner = compPopup.locator(".banner-warn", {
        hasText: "Proxy Overridden by Another Extension",
      });
      await ovrBanner.waitFor({ state: "visible" });
      for (const label of ["Direct", "Tailnet", "Combined", "Exit Node"]) {
        assert.equal(
          await compPopup.locator(".mode-btn", { hasText: new RegExp(`^${label}$`) }).isDisabled(),
          true,
          `Expected ${label} button to be disabled when overridden by another extension`
        );
      }
      assert.equal(
        await compPopup.locator(".mode-btn", { hasText: /^Default$/ }).isDisabled(),
        false,
        "Expected Default button to remain enabled when overridden by another extension"
      );
      assert.equal(await getBadgeText(compPopup), "OVR");

      const rejectedCompResp = await compPopup.evaluate(async () => {
        return chrome.runtime.sendMessage({ type: "proxy.setMode", mode: "direct" });
      });
      assert.equal(rejectedCompResp?.ok, true);
      assert.equal(rejectedCompResp.data.proxyMode, "default");
      assert.match(rejectedCompResp.data.lastError || "", /another proxy extension/i);

      await ovrBanner.getByRole("button", { name: "Re-check" }).click();
      await ovrBanner.waitFor({ state: "visible" });
    } finally {
      if (compProfile) {
        await compProfile.close();
      } else if (compUserDataDir) {
        fs.rmSync(compUserDataDir, { recursive: true, force: true });
      }
      fs.rmSync(competingExtDir, { recursive: true, force: true });
    }
    log("PASS TEST 2");

    // ------------------------------------------------------------------
    // Test 3: Profile 1 Bootstrap, Version Parity, SSO Login, Disco Ping
    // ------------------------------------------------------------------
    log("TEST 3: Profile 1 bootstrap, version parity, interactive SSO login, and disco ping");
    profile1 = await launchProfile("profile1-host", { installIwa: true });
    const p1Popup = await openPopup(profile1.ctx);

    // Give --install-isolated-web-app-from-file time to finalize, retrying Launch cleanly.
    await waitFor(
      "Profile 1 IWA install + connect",
      async () => {
        const state = await getExtState(p1Popup);
        const admin = state.engines.find((e) => e.role === "admin");
        if (admin?.connected) return true;
        if (state.localIwaLaunchState === "launching") return false;

        const launchBtn = p1Popup.getByRole("button", { name: "Already Installed? Launch IWA" });
        if ((await launchBtn.count()) > 0 && (await launchBtn.first().isEnabled())) {
          await launchBtn.first().click();
          return false;
        }
        const installBtn = p1Popup.getByRole("button", { name: "Install IWA" });
        if ((await installBtn.count()) > 0) {
          await installBtn.first().click();
          return false;
        }
        const directLaunchBtn = p1Popup.getByRole("button", { name: "Launch IWA" });
        if ((await directLaunchBtn.count()) > 0) {
          await directLaunchBtn.first().click();
        }
        return false;
      },
      45_000,
      800
    );

    await p1Popup.getByRole("button", { name: "Minimize IWA" }).waitFor({ state: "visible" });
    await waitFor("SOCKS and control WS ports bound", async () => {
      const s = await getExtState(p1Popup);
      const st = s.engines.find((e) => e.role === "admin")?.status;
      return st?.socksPort && st?.controlPort && st?.engineMode === "tailscale" ? st : null;
    });

    // Version parity, permissions preflight, theme switching, + set Control URL to local testcontrol
    await clickTab(p1Popup, "Settings");
    const settingsText = await p1Popup.locator(".content").innerText();
    assert.ok(settingsText.includes(`Ext v${EXPECTED_VERSION}`), `Missing Ext v${EXPECTED_VERSION}`);
    assert.ok(settingsText.includes(`IWA v${EXPECTED_VERSION}`), `Missing IWA v${EXPECTED_VERSION}`);
    assert.ok(!settingsText.includes("(mismatch)"), "Unexpected version mismatch warning");

    const preflightCardText = await p1Popup
      .locator(".card", { hasText: "Permissions & Environment" })
      .innerText();
    assert.ok(preflightCardText.includes("Proxy Control"), "Preflight card missing Proxy Control");
    assert.ok(
      preflightCardText.includes("Ready (controllable by TsProxy)") ||
        preflightCardText.includes("Active (controlled by TsProxy)"),
      `Unexpected Proxy Control status: ${preflightCardText}`
    );

    const appearanceCard = p1Popup.locator(".card", { hasText: "Appearance" });
    await appearanceCard.getByRole("button", { name: "Light" }).click();
    const lightTheme = await p1Popup.evaluate(() => ({
      theme: document.documentElement.dataset.theme,
      bg: getComputedStyle(document.body).backgroundColor,
    }));
    assert.equal(lightTheme.theme, "light");
    assert.equal(lightTheme.bg, "rgb(248, 250, 252)");

    await appearanceCard.getByRole("button", { name: "Dark" }).click();
    const darkTheme = await p1Popup.evaluate(() => ({
      theme: document.documentElement.dataset.theme,
      bg: getComputedStyle(document.body).backgroundColor,
    }));
    assert.equal(darkTheme.theme, "dark");
    assert.equal(darkTheme.bg, "rgb(11, 17, 32)");

    await appearanceCard.getByRole("button", { name: "System" }).click();
    const sysTheme = await p1Popup.evaluate(() => document.documentElement.dataset.theme);
    assert.equal(sysTheme, "system");

    const controlInput = p1Popup.locator('input[type="url"]');
    await controlInput.fill(CONTROL_URL);
    await p1Popup.getByRole("button", { name: "Save Preferences" }).click();

    await clickTab(p1Popup, "Status");
    await waitFor(
      "NeedsLogin state with Sign In button",
      async () => {
        const s = await getExtState(p1Popup);
        const st = s.engines.find((e) => e.role === "admin")?.status;
        return st?.backendState === "NeedsLogin" && st?.controlUrl === CONTROL_URL ? st : null;
      },
      30_000
    );

    await p1Popup.getByRole("button", { name: "Sign In with Browser" }).click();
    await waitFor(
      "SSO auth approval tab",
      async () => {
        for (const p of profile1.ctx.pages()) {
          if (p.url().startsWith(`${CONTROL_URL}/auth/`)) {
            const body = await p.locator("body").innerText().catch(() => "");
            if (body.includes("TsProxy E2E Login Approved")) {
              await p.close().catch(() => {});
              return true;
            }
          }
        }
        return false;
      },
      25_000
    );

    const runningStatus = await waitFor(
      "Profile 1 Tailscale Running with peer-alpha and exit-router",
      async () => {
        const s = await getExtState(p1Popup);
        const st = s.engines.find((e) => e.role === "admin")?.status;
        if (st?.backendState !== "Running") return null;
        const names = (st.peers || []).map((p) => p.hostName);
        if (!names.includes("peer-alpha") || !names.includes("exit-router")) return null;
        return st;
      },
      35_000
    );

    const expectedTsVerRe = new RegExp(
      `^\\d+\\.\\d+\\.\\d+-tsproxy-${EXPECTED_VERSION.replaceAll(".", "\\.")}-wasm$`
    );
    assert.match(
      runningStatus.tailscaleVersion || "",
      expectedTsVerRe,
      `Unexpected tailscaleVersion: ${JSON.stringify(runningStatus.tailscaleVersion)}`
    );
    await clickTab(p1Popup, "Settings");
    const tsSettingsText = await p1Popup.locator(".card", { hasText: "Local IWA Setup & Identity" }).innerText();
    assert.ok(
      tsSettingsText.includes(`Tailscale ${runningStatus.tailscaleVersion}`),
      `Missing Tailscale ${runningStatus.tailscaleVersion} in Settings: ${tsSettingsText}`
    );
    await clickTab(p1Popup, "Status");

    const statusText = await p1Popup.locator(".content").innerText();
    assert.ok(statusText.includes("tail-e2e.ts.net"), "This Device missing tail-e2e.ts.net");

    const subnetCardText = await p1Popup.locator(".card", { hasText: "Subnet Routes" }).innerText();
    assert.ok(subnetCardText.includes("10.77.0.0/24"), `Subnet Routes card missing 10.77.0.0/24: ${subnetCardText}`);
    const exitRouterRowText = await p1Popup.locator(".list-item", { hasText: "exit-router" }).innerText();
    assert.ok(exitRouterRowText.includes("10.77.0.0/24"), `exit-router row missing 10.77.0.0/24: ${exitRouterRowText}`);

    const peerAlphaRow = p1Popup.locator(".list-item", { hasText: "peer-alpha" });
    const pingBtn = peerAlphaRow.getByRole("button", { name: "Ping" });
    let lastPeerRowTxt = "";
    let lastCurAddr = "";
    let lastPingAttempt = 0;
    try {
      await waitFor(
        "direct UDP Disco ping readout and curAddr for peer-alpha",
        async () => {
          lastPeerRowTxt = await peerAlphaRow.innerText();
          const s = await getExtState(p1Popup);
          const alpha = s.engines.find((e) => e.role === "admin")?.status?.peers?.find((p) => p.hostName === "peer-alpha");
          lastCurAddr = alpha?.curAddr || "";
          const directPingOk = /Ping:\s*\d+ms\s*\(direct \(198\.51\.100\.10:\d+\)\)/i.test(lastPeerRowTxt);
          const curAddrOk = lastCurAddr.startsWith("198.51.100.10:");
          if (directPingOk && curAddrOk) {
            return { lastPeerRowTxt, lastCurAddr };
          }
          if (Date.now() - lastPingAttempt > 2_500) {
            const disabled = await pingBtn.isDisabled().catch(() => true);
            if (!disabled) {
              lastPingAttempt = Date.now();
              await pingBtn.click();
            }
          }
          return null;
        },
        25_000,
        400
      );
      log(`Direct UDP verified: ${lastCurAddr}`);
      const udpDiag = await waitFor("udpDiag active with TX/RX packets", async () => {
        const s = await getExtState(p1Popup);
        const d = s.engines.find((e) => e.role === "admin")?.status?.udpDiag;
        return d?.enabled && d.txPackets > 0 && d.rxPackets > 0 ? d : null;
      });
      log(`udpDiag verified: sockets=${udpDiag.activeSockets} tx=${udpDiag.txPackets} rx=${udpDiag.rxPackets} err=${udpDiag.txErrors} rebinds=${udpDiag.rebinds}`);
      const alphaPqCap = await waitFor("peer-alpha PQ capability", async () => {
        const s = await getExtState(p1Popup);
        const alpha = s.engines.find((e) => e.role === "admin")?.status?.peers?.find((p) => p.hostName === "peer-alpha");
        return alpha?.pqCapable === true ? alpha : null;
      });
      log(`PQ capability verified for peer-alpha before WG traffic: pqCapable=${alphaPqCap.pqCapable} protocol=${alphaPqCap.protocol ?? ""}`);
    } catch (err) {
      log(`peer-alpha row text at timeout: ${JSON.stringify(lastPeerRowTxt)} curAddr=${JSON.stringify(lastCurAddr)}`);
      throw err;
    }

    const alphaMeta = await p1Popup.evaluate(async () => {
      const resp = await chrome.runtime.sendMessage({ type: "popup.getState" });
      const admin = resp?.data?.engines?.find((e) => e.role === "admin");
      const alpha = admin?.status?.peers?.find((p) => p.hostName === "peer-alpha");
      return alpha
        ? { ip: alpha.tailscaleIps?.[0] || "", dns: alpha.dnsName || "" }
        : null;
    });
    assert.ok(alphaMeta?.ip && alphaMeta?.dns, `Missing peer-alpha metadata: ${JSON.stringify(alphaMeta)}`);

    const thisDeviceCopyBtns = await p1Popup
      .locator(".card", { hasText: "This Device" })
      .locator(".node-copy-bar .copy-btn")
      .count();
    assert.ok(thisDeviceCopyBtns >= 1, "This Device card missing node copy buttons");

    const alphaIpBtn = peerAlphaRow.getByRole("button", { name: `Copy IPv4 ${alphaMeta.ip}` });
    await alphaIpBtn.click();
    await p1Popup.locator(".banner-notice", { hasText: `Copied ${alphaMeta.ip}` }).waitFor({
      state: "visible",
    });
    assert.equal(await alphaIpBtn.evaluate((el) => el.classList.contains("copied")), true);

    const alphaDnsBtn = peerAlphaRow.getByRole("button", {
      name: `Copy MagicDNS ${alphaMeta.dns}`,
    });
    await alphaDnsBtn.click();
    await p1Popup.locator(".banner-notice", { hasText: `Copied ${alphaMeta.dns}` }).waitFor({
      state: "visible",
    });
    assert.equal(await alphaDnsBtn.evaluate((el) => el.classList.contains("copied")), true);

    const alphaMoreBtn = peerAlphaRow.getByRole("button", {
      name: "More addresses for peer-alpha",
    });
    await alphaMoreBtn.click();
    assert.equal(await alphaMoreBtn.getAttribute("aria-expanded"), "true");
    const alphaMenu = peerAlphaRow.locator(".copy-menu");
    await alphaMenu.waitFor({ state: "visible" });
    const alphaMenuText = await alphaMenu.innerText();
    assert.match(alphaMenuText, /\bIPv4\b/i, `copy menu missing IPv4: ${alphaMenuText}`);
    assert.match(alphaMenuText, /\bMagicDNS\b/i, `copy menu missing MagicDNS: ${alphaMenuText}`);
    assert.match(alphaMenuText, /\bShort name\b/i, `copy menu missing Short name: ${alphaMenuText}`);
    await alphaMenu.getByRole("button", { name: "Copy Short name peer-alpha" }).click();
    await p1Popup.locator(".banner-notice", { hasText: "Copied peer-alpha" }).waitFor({
      state: "visible",
    });

    await p1Popup.keyboard.press("Escape");
    await waitFor("copy menu closed on Escape", async () => (await alphaMenu.count()) === 0, 5_000);
    log("PASS TEST 3");

    // ------------------------------------------------------------------
    // Test 4: Tailnet Mode Data-Plane Routing
    // ------------------------------------------------------------------
    log("TEST 4: Tailnet mode routing (MagicDNS FQDN, short name, subnet route, DIRECT split)");
    await clickMode(p1Popup, "Direct");
    const directPub = await fetchJson(profile1.ctx, "http://public.e2e.test/");
    assert.equal(directPub.clientIp, "198.51.100.20");
    await expectFetchBlocked(profile1.ctx, "http://10.77.0.10/", 4_000);

    await clickMode(p1Popup, "Tailnet");
    await waitFor("proxyMode=tailnet", async () => (await getExtState(p1Popup)).proxyMode === "tailnet");

    const fqdnRes = await fetchJson(profile1.ctx, "http://peer-alpha.tail-e2e.ts.net/");
    assert.equal(fqdnRes.peer, "peer-alpha");

    const alphaPq = await waitFor("peer-alpha active hybrid PQ protocol", async () => {
      const s = await getExtState(p1Popup);
      const alpha = s.engines.find((e) => e.role === "admin")?.status?.peers?.find((p) => p.hostName === "peer-alpha");
      return alpha?.pqCapable === true && alpha?.protocol === "wg-v1-ts-pqh-v1" ? alpha : null;
    });
    await p1Popup
      .locator(".list-item", { hasText: "peer-alpha" })
      .locator(".chip-pq", { hasText: "PQ" })
      .waitFor({ state: "visible", timeout: 5_000 });
    log(`Hybrid PQ verified for peer-alpha: pqCapable=${alphaPq.pqCapable} protocol=${alphaPq.protocol}`);

    const shortRes = await fetchJson(profile1.ctx, "http://peer-alpha/");
    assert.equal(shortRes.peer, "peer-alpha");

    const subnetRes = await fetchJson(profile1.ctx, "http://10.77.0.10/");
    assert.equal(subnetRes.name, "subnet-target");
    assert.equal(subnetRes.clientIp, "10.77.0.2");

    await expectFetchBlocked(profile1.ctx, "http://peer-alpha.tail-e2e.ts.net:18999/", 6_000);
    await waitFor(
      "socksDiag.lastError populated for failing Tailnet dial",
      async () => {
        const s = await getExtState(p1Popup);
        const eng = s.engines.find((e) => e.id === s.activeEngineId);
        return eng?.status?.socksDiag?.lastError?.includes("peer-alpha.tail-e2e.ts.net:18999")
          ? eng.status.socksDiag
          : null;
      },
      10_000
    );
    await p1Popup.locator(".card", { hasText: "Engine State" }).getByText(/Last SOCKS error/).waitFor({
      state: "visible",
      timeout: 5_000,
    });

    const tailnetPub = await fetchJson(profile1.ctx, "http://public.e2e.test/");
    assert.equal(tailnetPub.clientIp, "198.51.100.20");
    log("PASS TEST 4");

    // ------------------------------------------------------------------
    // Test 5: Exit Node Mode + allowLan Toggle
    // ------------------------------------------------------------------
    log("TEST 5: Exit Node mode and allowLan toggle");
    const exitSelect = p1Popup.locator(".card", { hasText: "Exit Node" }).locator("select");
    const exitOptionVal = await waitFor("exit-router option in dropdown", async () => {
      const opts = await exitSelect.locator("option").evaluateAll((els) =>
        els.map((e) => ({ value: e.value, text: e.textContent || "" }))
      );
      return opts.find((o) => o.text.includes("exit-router"))?.value ?? null;
    });
    await exitSelect.selectOption(exitOptionVal);
    await waitFor("activeExitNode updated", async () => {
      const s = await getExtState(p1Popup);
      return s.engines.find((e) => e.role === "admin")?.status?.activeExitNode?.id === exitOptionVal;
    });

    await clickMode(p1Popup, "Exit Node");
    await waitFor("proxyMode=exit_node", async () => (await getExtState(p1Popup)).proxyMode === "exit_node");

    const exitPub = await fetchJson(profile1.ctx, "http://public.e2e.test/");
    assert.equal(exitPub.name, "public-target");
    assert.equal(exitPub.clientIp, "198.51.100.10");

    const lanCheckbox = p1Popup
      .locator("label.check-row", { hasText: "Allow local network (LAN) access" })
      .locator('input[type="checkbox"]');
    assert.equal(await lanCheckbox.isChecked(), true);

    const lanDirect = await fetchJson(profile1.ctx, "http://172.30.0.40/");
    assert.equal(lanDirect.name, "lan-target");
    assert.equal(lanDirect.clientIp, "172.30.0.20");

    const subnetWhileAllowLan = await fetchJson(profile1.ctx, "http://10.77.0.10/");
    assert.equal(subnetWhileAllowLan.name, "subnet-target");
    assert.equal(subnetWhileAllowLan.clientIp, "10.77.0.2");

    await lanCheckbox.uncheck();
    await waitFor("allowLan=false propagated", async () => {
      const s = await getExtState(p1Popup);
      return s.engines.find((e) => e.role === "admin")?.status?.prefs?.allowLan === false;
    });
    await expectFetchBlocked(profile1.ctx, "http://172.30.0.40/", 6_000);

    const exitPubNoLan = await fetchJson(profile1.ctx, "http://public.e2e.test/");
    assert.equal(exitPubNoLan.name, "public-target");
    assert.equal(exitPubNoLan.clientIp, "198.51.100.10");

    const subnetNoLan = await fetchJson(profile1.ctx, "http://10.77.0.10/");
    assert.equal(subnetNoLan.name, "subnet-target");
    assert.equal(subnetNoLan.clientIp, "10.77.0.2");

    await lanCheckbox.check();
    await waitFor("allowLan=true restored", async () => {
      const s = await getExtState(p1Popup);
      return s.engines.find((e) => e.role === "admin")?.status?.prefs?.allowLan === true;
    });
    const lanRestored = await fetchJson(profile1.ctx, "http://172.30.0.40/");
    assert.equal(lanRestored.name, "lan-target");
    assert.equal(lanRestored.clientIp, "172.30.0.20");
    await clickMode(p1Popup, "Tailnet");
    log("PASS TEST 5");

    // ------------------------------------------------------------------
    // Test 6: Corp Relay v4 SSH/SFTP Relay (Auto Port, IWA Row, Override & Proxy-Mode Passthrough)
    // ------------------------------------------------------------------
    log("TEST 6: Corp Relay v4 SSH/SFTP relay (auto port, IWA status, manual override & passthrough)");
    const iwaPageT6 = profile1.ctx.pages().find((p) => p.url().startsWith(IWA_ORIGIN));
    assert.ok(iwaPageT6, "Expected IWA page to be open for profile1");
    await waitFor("IWA SSH Relay row shows Disabled", async () => {
      const text = await iwaPageT6.locator('[data-row="ssh-relay"]').textContent();
      return text?.includes("Disabled") ? text : null;
    });

    await clickTab(p1Popup, "Settings");
    const sshCard = p1Popup.locator(".card", { hasText: "SSH / SFTP Relay" });
    assert.equal(
      await sshCard.locator('input[type="number"]').count(),
      0,
      "Expected manual SSH relay port input to be collapsed by default"
    );

    const sshRelayCheckbox = sshCard
      .locator("label.check-row", { hasText: "Enable localhost Corp Relay v4" })
      .locator('input[type="checkbox"]');
    await sshRelayCheckbox.check();

    const enabledInfo = await waitFor(
      "sshRelayDiag.listening === true",
      async () => {
        const s = await getExtState(p1Popup);
        const eng = s.engines.find((e) => e.role === "admin");
        const diag = eng?.status?.sshRelayDiag;
        return diag?.listening && typeof diag.port === "number"
          ? { diag, cfg: eng.status.sshRelayConfig, controlPort: eng.status.controlPort }
          : null;
      },
      10_000
    );
    const autoPort = enabledInfo.diag.port;
    const controlPort = enabledInfo.controlPort;
    assert.ok(
      autoPort >= 61000 && autoPort <= 65535,
      `Expected auto SSH relay port in 61000..65535, got ${autoPort}`
    );
    assert.notEqual(autoPort, controlPort, "SSH relay port must not collide with controlPort");
    assert.equal(enabledInfo.cfg.port, autoPort, "Expected persisted sshRelayConfig.port to match bound port");

    const expectedRelayOpts = `--proxy-mode=corp-relay-v4@google.com --proxy-host=127.0.0.1 --proxy-port=${autoPort} --no-use-ssl --relay-method=direct`;
    await sshCard.getByText(expectedRelayOpts, { exact: true }).waitFor({ state: "visible" });
    await waitFor(`IWA SSH Relay row shows Listening :${autoPort}`, async () => {
      const text = await iwaPageT6.locator('[data-row="ssh-relay"]').textContent();
      return text?.includes(`Listening :${autoPort}`) ? text : null;
    });

    // Origin allowlist rejection
    const evilResp = await corpRelayHttpGet(autoPort, "/endpoint", "https://evil.example");
    assert.equal(evilResp.statusCode, 403, `Expected 403 for evil Origin, got ${evilResp.statusCode}`);
    await waitFor(
      "sshRelayDiag.lastReject recorded",
      async () => {
        const s = await getExtState(p1Popup);
        return s.engines.find((e) => e.role === "admin")?.status?.sshRelayDiag?.lastReject ?? null;
      },
      5_000
    );

    // Allowed ChromeOS Terminal origin on /endpoint and /cookie
    for (const p of ["/endpoint", "/cookie?version=2&method=direct"]) {
      const okResp = await corpRelayHttpGet(autoPort, p, "chrome-untrusted://terminal");
      assert.equal(okResp.statusCode, 200, `Expected 200 for ${p}, got ${okResp.statusCode}`);
      assert.equal(okResp.headers["access-control-allow-origin"], "chrome-untrusted://terminal");
      assert.equal(okResp.headers["access-control-allow-credentials"], "true");
      assert.equal(okResp.body, `)]}'\n{"endpoint":"127.0.0.1:${autoPort}"}`);
    }

    // Direct mode -> Direct TCP passthrough
    await clickMode(p1Popup, "Direct");
    await waitFor("effectiveProxyMode=direct", async () => {
      const s = await getExtState(p1Popup);
      return s.engines.find((e) => e.role === "admin")?.status?.effectiveProxyMode === "direct";
    });
    const relayDirect = await corpRelayFetchHttpJson(autoPort, "public.e2e.test", 80);
    assert.equal(relayDirect.json.name, "public-target");
    assert.equal(relayDirect.json.clientIp, "198.51.100.20");

    // Hardening check: Corp Relay v4 in Direct mode must refuse dialing TsProxy's own controlPort
    await assert.rejects(
      corpRelayFetchHttpJson(autoPort, "127.0.0.1", controlPort),
      /Corp Relay closed early|Refusing to dial|not allowed/i
    );

    // Tailnet mode -> Tailscale for tailnet host, Direct passthrough for public host
    await clickMode(p1Popup, "Tailnet");
    await waitFor("effectiveProxyMode=tailnet", async () => {
      const s = await getExtState(p1Popup);
      return s.engines.find((e) => e.role === "admin")?.status?.effectiveProxyMode === "tailnet";
    });
    const relayTailnetPeer = await corpRelayFetchHttpJson(autoPort, "peer-alpha.tail-e2e.ts.net", 80);
    assert.equal(relayTailnetPeer.json.peer, "peer-alpha");
    const relayTailnetPub = await corpRelayFetchHttpJson(autoPort, "public.e2e.test", 80);
    assert.equal(relayTailnetPub.json.clientIp, "198.51.100.20");

    // Exit Node mode -> Exit Node tunnel for public host
    await clickMode(p1Popup, "Exit Node");
    await waitFor("effectiveProxyMode=exit_node", async () => {
      const s = await getExtState(p1Popup);
      return s.engines.find((e) => e.role === "admin")?.status?.effectiveProxyMode === "exit_node";
    });
    const relayExitPub = await corpRelayFetchHttpJson(autoPort, "public.e2e.test", 80);
    assert.equal(relayExitPub.json.name, "public-target");
    assert.equal(relayExitPub.json.clientIp, "198.51.100.10");

    // Manual override via collapsed "Change port" disclosure
    const overridePort = autoPort === 65022 ? 65023 : 65022;
    await sshCard.getByRole("button", { name: "Change port" }).click();
    const portInput = sshCard.locator('input[type="number"]');
    await portInput.waitFor({ state: "visible" });
    await portInput.fill(String(overridePort));
    await sshCard.getByRole("button", { name: "Save" }).click();

    await waitFor(
      `sshRelay rebound to ${overridePort}`,
      async () => {
        const s = await getExtState(p1Popup);
        const eng = s.engines.find((e) => e.role === "admin");
        return eng?.status?.sshRelayDiag?.listening &&
          eng.status.sshRelayDiag.port === overridePort &&
          eng.status.sshRelayConfig?.port === overridePort
          ? true
          : null;
      },
      10_000
    );
    await assertPortRefused(autoPort);
    const expectedOverrideOpts = `--proxy-mode=corp-relay-v4@google.com --proxy-host=127.0.0.1 --proxy-port=${overridePort} --no-use-ssl --relay-method=direct`;
    await sshCard.getByText(expectedOverrideOpts, { exact: true }).waitFor({ state: "visible" });
    assert.equal(
      await sshCard.locator('input[type="number"]').count(),
      0,
      "Expected port editor to collapse after successful save"
    );
    await waitFor(`IWA SSH Relay row shows Listening :${overridePort}`, async () => {
      const text = await iwaPageT6.locator('[data-row="ssh-relay"]').textContent();
      return text?.includes(`Listening :${overridePort}`) ? text : null;
    });
    const overrideEndpoint = await corpRelayHttpGet(overridePort, "/endpoint", "chrome-untrusted://terminal");
    assert.equal(overrideEndpoint.statusCode, 200);
    assert.equal(overrideEndpoint.body, `)]}'\n{"endpoint":"127.0.0.1:${overridePort}"}`);
    const relayOverridePub = await corpRelayFetchHttpJson(overridePort, "public.e2e.test", 80);
    assert.equal(relayOverridePub.json.name, "public-target");
    assert.equal(relayOverridePub.json.clientIp, "198.51.100.10");

    // Sad path: colliding strict port override fails without dropping existing listener
    await sshCard.getByRole("button", { name: "Change port" }).click();
    await portInput.waitFor({ state: "visible" });
    await portInput.fill(String(controlPort));
    await sshCard.getByRole("button", { name: "Save" }).click();
    await p1Popup.locator(".banner.banner-danger").first().waitFor({ state: "visible", timeout: 5_000 });
    const afterCollision = await getExtState(p1Popup);
    const engAfterCollision = afterCollision.engines.find((e) => e.role === "admin");
    assert.equal(engAfterCollision?.status?.sshRelayDiag?.listening, true);
    assert.equal(engAfterCollision?.status?.sshRelayDiag?.port, overridePort);
    await sshCard.getByRole("button", { name: "Cancel" }).click();

    // Clearing the custom port input to empty reverts to the tailnet-hashed default port (placeholder)
    await sshCard.getByRole("button", { name: "Change port" }).click();
    await portInput.waitFor({ state: "visible" });
    assert.equal(await portInput.getAttribute("placeholder"), String(autoPort));
    await portInput.fill("");
    await sshCard.getByRole("button", { name: "Save" }).click();
    await waitFor(
      `sshRelay reverted to default port ${autoPort}`,
      async () => {
        const s = await getExtState(p1Popup);
        const eng = s.engines.find((e) => e.role === "admin");
        return eng?.status?.sshRelayDiag?.listening &&
          eng.status.sshRelayDiag.port === autoPort &&
          eng.status.sshRelayConfig?.port === autoPort &&
          eng.status.sshRelayConfig?.customPort === null
          ? true
          : null;
      },
      10_000
    );
    await assertPortRefused(overridePort);

    // Restore Tailnet mode and disable relay
    await clickMode(p1Popup, "Tailnet");
    await waitFor("effectiveProxyMode=tailnet restored", async () => {
      const s = await getExtState(p1Popup);
      return s.engines.find((e) => e.role === "admin")?.status?.effectiveProxyMode === "tailnet";
    });
    await sshRelayCheckbox.uncheck();
    await waitFor(
      "sshRelayDiag.listening === false",
      async () => {
        const s = await getExtState(p1Popup);
        const eng = s.engines.find((e) => e.role === "admin");
        return eng?.status?.sshRelayDiag?.listening === false;
      },
      10_000
    );
    await assertPortRefused(autoPort);
    await waitFor("IWA SSH Relay row returns to Disabled", async () => {
      const text = await iwaPageT6.locator('[data-row="ssh-relay"]').textContent();
      return text?.includes("Disabled") ? text : null;
    });

    // Strict port-conflict warning in IWA (must NOT automatically switch ports)
    const blockerSrv = net.createServer();
    await new Promise((resolve, reject) => {
      blockerSrv.once("error", reject);
      blockerSrv.listen(autoPort, "127.0.0.1", () => resolve());
    });
    try {
      await sshRelayCheckbox.check();
      await waitFor(
        "IWA ssh-relay-warning callout visible on port conflict",
        async () => {
          const callout = iwaPageT6.locator('[data-callout="ssh-relay-warning"]');
          if (!(await callout.isVisible())) return null;
          const text = await callout.textContent();
          return text?.includes(String(autoPort)) ? text : null;
        },
        8_000
      );
      const conflictState = await getExtState(p1Popup);
      const conflictEng = conflictState.engines.find((e) => e.role === "admin");
      assert.equal(conflictEng?.status?.sshRelayConfig?.port, autoPort, "Must not auto-switch port on conflict");
      assert.equal(conflictEng?.status?.sshRelayDiag?.listening, false);
    } finally {
      await new Promise((resolve) => blockerSrv.close(() => resolve()));
    }
    // Once port is free, enabling SSH relay binds autoPort cleanly and clears the IWA warning
    await sshRelayCheckbox.check();
    await waitFor(
      `sshRelay binds ${autoPort} after port freed`,
      async () => {
        const s = await getExtState(p1Popup);
        const eng = s.engines.find((e) => e.role === "admin");
        return eng?.status?.sshRelayDiag?.listening && eng.status.sshRelayDiag.port === autoPort
          ? true
          : null;
      },
      10_000
    );
    await waitFor("IWA ssh-relay-warning callout hidden after clean bind", async () => {
      return !(await iwaPageT6.locator('[data-callout="ssh-relay-warning"]').isVisible());
    });
    await sshRelayCheckbox.uncheck();
    await waitFor("sshRelay disabled cleanly after conflict recovery", async () => {
      const s = await getExtState(p1Popup);
      return s.engines.find((e) => e.role === "admin")?.status?.sshRelayDiag?.listening === false;
    });

    // Verify clearing Exit Node back to None resets activeExitNode and disables Exit Node mode button
    await clickTab(p1Popup, "Status");
    const exitClearSelect = p1Popup.locator(".card", { hasText: "Exit Node" }).locator("select");
    await exitClearSelect.selectOption("");
    await waitFor("activeExitNode cleared to null", async () => {
      const s = await getExtState(p1Popup);
      const eng = s.engines.find((e) => e.role === "admin");
      return eng?.status?.activeExitNode === null ? true : null;
    });
    const exitModeBtn = p1Popup.locator(".mode-bar button", { hasText: "Exit Node" });
    await waitFor("Exit Node mode button disabled after clearing", async () =>
      await exitModeBtn.isDisabled()
    );
    log("PASS TEST 6");

    // ------------------------------------------------------------------
    // Test 7: Cross-Profile Sharing, Single-Use v2 Invites, Sad Paths, Live Label Update, & Revocation
    // ------------------------------------------------------------------
    log("TEST 7: Cross-profile sharing, single-use v2 invites, sad paths, live client label propagation, and revocation");
    await clickTab(p1Popup, "Clients & Keys");
    const initAdminState = await getExtState(p1Popup);
    const initInvite = initAdminState.engines.find((e) => e.role === "admin")?.status?.pendingInvite ?? null;
    assert.equal(initInvite, null, `Expected pendingInvite to start null when idle, got ${JSON.stringify(initInvite)}`);
    assert.equal(
      await p1Popup.getByRole("button", { name: "Rotate" }).count(),
      0,
      "Expected manual Rotate button to be removed"
    );

    await p1Popup.getByRole("button", { name: "Generate & Copy Key" }).click();
    const activeInvite = await waitFor("pendingInvite created on demand", async () => {
      const s = await getExtState(p1Popup);
      return s.engines.find((e) => e.role === "admin")?.status?.pendingInvite ?? null;
    });
    const shareUri = activeInvite.uri;
    assert.ok(shareUri.startsWith("tsproxy://v2/"), `Expected tsproxy://v2/ URI, got ${shareUri}`);
    assert.equal(activeInvite.seq, 1, `Expected first invite seq=1, got ${activeInvite.seq}`);
    await p1Popup.locator(".card", { hasText: "Share This Engine" }).getByText(/expires in \d+:\d{2}/i).waitFor({
      state: "visible",
      timeout: 5_000,
    });

    // Sad path: malformed share URI
    const p1ImportInput = p1Popup.locator('input[placeholder="tsproxy://v2/..."]');
    await p1ImportInput.fill("not-a-valid-uri");
    await p1Popup.getByRole("button", { name: "Add Engine" }).click();
    const malformedBanner = p1Popup.locator(".banner-danger");
    await malformedBanner.waitFor({ state: "visible" });
    await malformedBanner.getByRole("button", { name: "Dismiss error" }).click();

    // Sad path: legacy tsproxy://v1/ URI rejected inline
    await p1ImportInput.fill(makeLegacyV1Uri(shareUri));
    await p1Popup.getByRole("button", { name: "Add Engine" }).click();
    const legacyBanner = p1Popup.locator(".banner-danger", { hasText: /legacy tsproxy:\/\/v1\//i });
    await legacyBanner.waitFor({ state: "visible" });
    await legacyBanner.getByRole("button", { name: "Dismiss error" }).click();

    // Sad path: expired tsproxy://v2/ URI rejected inline
    await p1ImportInput.fill(makeExpiredShareUri(shareUri));
    await p1Popup.getByRole("button", { name: "Add Engine" }).click();
    const expiredBanner = p1Popup.locator(".banner-danger", { hasText: /expired/i });
    await expiredBanner.waitFor({ state: "visible" });
    await expiredBanner.getByRole("button", { name: "Dismiss error" }).click();

    // Sad path: importing Profile 1's own same-profile share URI
    await p1ImportInput.fill(shareUri);
    await p1Popup.getByRole("button", { name: "Add Engine" }).click();
    const selfImportBanner = p1Popup.locator(".banner-danger", {
      hasText: "already connected automatically as Admin",
    });
    await selfImportBanner.waitFor({ state: "visible" });
    await selfImportBanner.getByRole("button", { name: "Dismiss error" }).click();

    profile2 = await launchProfile("profile2-secondary", { installIwa: false });
    const p2Popup = await openPopup(profile2.ctx);
    await clickTab(p2Popup, "Clients & Keys");

    // Sad path: tampered secret in share URI fails mutual HMAC handshake without consuming invite #1
    const tamperedUri = tamperShareUri(shareUri);
    await p2Popup.locator('input[placeholder="tsproxy://v2/..."]').fill(tamperedUri);
    await p2Popup.getByRole("button", { name: "Add Engine" }).click();

    const tamperedEng = await waitFor(
      "tampered share URI authError on Profile 2",
      async () => {
        const s = await getExtState(p2Popup);
        return s.engines.find((e) => e.role === "readonly" && e.authError && !e.connected) ?? null;
      },
      15_000
    );
    const tamperedCardText = await p2Popup
      .locator(".card", { hasText: "Connect to Another Profile's IWA" })
      .innerText();
    assert.ok(
      tamperedCardText.includes(tamperedEng.authError),
      `Expected auth error ${JSON.stringify(tamperedEng.authError)} in Imported Engines, got: ${tamperedCardText}`
    );
    await p2Popup
      .locator(".card", { hasText: "Connect to Another Profile's IWA" })
      .getByRole("button", { name: "Remove" })
      .click();
    await waitFor("tampered engine removed", async () => {
      const s = await getExtState(p2Popup);
      return !s.engines.some((e) => e.role === "readonly");
    });

    await p2Popup.locator('input[placeholder="tsproxy://v2/..."]').fill(shareUri);
    await p2Popup.getByRole("button", { name: "Add Engine" }).click();

    await waitFor("Profile 2 connected to shared engine", async () => {
      const s = await getExtState(p2Popup);
      return s.engines.some((e) => e.role === "readonly" && e.connected && e.status?.backendState === "Running");
    });

    await waitFor("Profile 1 pendingInvite cleared after pairing", async () => {
      const s = await getExtState(p1Popup);
      return (s.engines.find((e) => e.role === "admin")?.status?.pendingInvite ?? null) === null;
    });

    const labelField = p2Popup.locator(".field", { hasText: "Client Name for This Profile" });
    await labelField.locator("input").fill("Corp E2E Profile");
    await labelField.getByRole("button", { name: "Save" }).click();

    await waitFor("Profile 1 Authorized Clients live-updated to Corp E2E Profile", async () => {
      const txt = await p1Popup.locator(".card", { hasText: "Share This Engine" }).innerText();
      return txt.includes("Corp E2E Profile") && txt.includes("Connected");
    });

    await clickMode(p2Popup, "Tailnet");
    await waitFor("Profile 2 proxyMode=tailnet", async () => (await getExtState(p2Popup)).proxyMode === "tailnet");

    const p2Res = await fetchJson(profile2.ctx, "http://peer-alpha.tail-e2e.ts.net/");
    assert.equal(p2Res.peer, "peer-alpha");

    await p1Popup
      .locator(".list-item", { hasText: "Corp E2E Profile" })
      .getByRole("button", { name: "Revoke" })
      .click();

    await p2Popup.locator(".banner-danger", { hasText: "FAIL-CLOSED" }).waitFor({ timeout: 15_000 });
    await expectFetchBlocked(profile2.ctx, "http://peer-alpha.tail-e2e.ts.net/", 5_000);

    // Sad path: reusing the already-consumed invite #1 fails with "no longer valid"
    await p2Popup
      .locator(".card", { hasText: "Connect to Another Profile's IWA" })
      .getByRole("button", { name: "Remove" })
      .click();
    await waitFor("revoked engine removed", async () => {
      const s = await getExtState(p2Popup);
      return !s.engines.some((e) => e.role === "readonly");
    });
    await p2Popup.locator('input[placeholder="tsproxy://v2/..."]').fill(shareUri);
    await p2Popup.getByRole("button", { name: "Add Engine" }).click();
    const reusedEng = await waitFor(
      "reused share URI authError on Profile 2",
      async () => {
        const s = await getExtState(p2Popup);
        return s.engines.find((e) => e.role === "readonly" && e.authError && !e.connected) ?? null;
      },
      15_000
    );
    assert.match(
      reusedEng.authError,
      /no longer valid/i,
      `Expected reused key error to mention "no longer valid", got: ${reusedEng.authError}`
    );

    await profile2.close();
    profile2 = null;
    log("PASS TEST 7");

    // ------------------------------------------------------------------
    // Test 8: Fail-Closed Recovery, Logout, Auth-Key Sad Path, and Re-Login
    // ------------------------------------------------------------------
    log("TEST 8: Fail-closed recovery, logout, invalid auth key, and pre-auth key re-login");
    await clickTab(p1Popup, "Status");
    const iwaPage = profile1.ctx.pages().find((p) => p.url().startsWith(IWA_ORIGIN));
    assert.ok(iwaPage, `Could not find open IWA page matching ${IWA_ORIGIN}`);
    await resetNotifRecorder(profile1.ctx);
    await iwaPage.close();

    await p1Popup.locator(".banner-danger", { hasText: "FAIL-CLOSED: Targeted Traffic Blocked" }).waitFor({
      timeout: 15_000,
    });
    assert.equal(await getBadgeText(p1Popup), "!");
    const test8CreateEvt = await waitFor(
      "immediate tsproxy-fail-closed notification create on intentional close",
      async () => {
        const events = await getNotifEvents(profile1.ctx);
        return events.find((e) => e.op === "create" && e.id === "tsproxy-fail-closed") ?? null;
      },
      5_000,
      100
    );
    assert.ok(
      test8CreateEvt.buttons.includes("Relaunch Engine"),
      `Expected 'Relaunch Engine' button in fail-closed notification, got: ${JSON.stringify(test8CreateEvt.buttons)}`
    );
    log(`TEST 8 active notifications: ${JSON.stringify(await getActiveNotifications(p1Popup))}`);
    await expectFetchBlocked(profile1.ctx, "http://peer-alpha.tail-e2e.ts.net/", 5_000);

    await p1Popup.getByRole("button", { name: "Relaunch Engine" }).click();
    await waitFor(
      "Fail-closed cleared and Tailscale Running again",
      async () => {
        const s = await getExtState(p1Popup);
        const st = s.engines.find((e) => e.role === "admin")?.status;
        return !s.failClosedAlert?.active && st?.backendState === "Running" ? st : null;
      },
      35_000
    );
    const test8EventsAfter = await getNotifEvents(profile1.ctx);
    assert.ok(
      test8EventsAfter.some(
        (e) => e.op === "clear" && e.id === "tsproxy-fail-closed" && e.ts >= test8CreateEvt.ts
      ),
      `Expected tsproxy-fail-closed clear after relaunch, got: ${JSON.stringify(test8EventsAfter)}`
    );
    const recoveredRes = await fetchJson(profile1.ctx, "http://peer-alpha.tail-e2e.ts.net/");
    assert.equal(recoveredRes.peer, "peer-alpha");

    await clickTab(p1Popup, "Settings");
    await p1Popup.getByRole("button", { name: "Log Out" }).click();
    await p1Popup.getByRole("button", { name: "Confirm Log Out" }).click();

    await clickTab(p1Popup, "Status");
    await waitFor(
      "NeedsLogin after logout",
      async () => {
        const s = await getExtState(p1Popup);
        return s.engines.find((e) => e.role === "admin")?.status?.backendState === "NeedsLogin";
      },
      20_000
    );

    await setAuthMode("authkey");

    // Sad path: invalid pre-auth key surfaces error and remains NeedsLogin
    await p1Popup.getByRole("button", { name: "Use Pre-Auth Key" }).click();
    await p1Popup.locator('input[placeholder="tskey-auth-..."]').fill("tskey-wrong-invalid");
    await p1Popup.getByRole("button", { name: "Connect" }).click();

    const invalidAuthSt = await waitFor(
      "invalid authkey error surfaced",
      async () => {
        const s = await getExtState(p1Popup);
        const st = s.engines.find((e) => e.role === "admin")?.status;
        return st?.errorMessage && /invalid authkey/i.test(st.errorMessage) ? st : null;
      },
      20_000
    );
    assert.notEqual(invalidAuthSt.backendState, "Running");
    const errText = await p1Popup.locator(".text-danger").first().innerText();
    assert.match(errText, /invalid authkey/i);

    await p1Popup.getByRole("button", { name: "Use Pre-Auth Key" }).click();
    await p1Popup.locator('input[placeholder="tskey-auth-..."]').fill(AUTH_KEY);
    await p1Popup.getByRole("button", { name: "Connect" }).click();

    await waitFor(
      "Running again after pre-auth key login",
      async () => {
        const s = await getExtState(p1Popup);
        const st = s.engines.find((e) => e.role === "admin")?.status;
        return st?.backendState === "Running" && !st?.errorMessage ? st : null;
      },
      35_000
    );
    const reAuthRes = await fetchJson(profile1.ctx, "http://peer-alpha.tail-e2e.ts.net/");
    assert.equal(reAuthRes.peer, "peer-alpha");
    // Switch testcontrol to open mode so the node registered via pre-auth key in TEST 8 can reconnect
    // after relaunch in TEST 9 (testcontrol.go:1045 checks RequireAuthKey on every RegisterReq, and
    // testcontrol.go:1162 only marks nodeKeyAuthed on interactive /auth/ completion).
    await setAuthMode("open");
    log("PASS TEST 8");

    // ------------------------------------------------------------------
    // Test 9: Combined Multi-Tailnet Routing, Conflict Exclusion, Partial Degradation, & Fail-Open
    // ------------------------------------------------------------------
    log("TEST 9: Combined multi-tailnet routing, conflict exclusion, partial degradation, and fail-open");
    profile2 = await launchProfile("profile2-tailnet2", { installIwa: true });
    const p2Popup8 = await openPopup(profile2.ctx);

    await waitFor(
      "Profile 2 IWA install + connect",
      async () => {
        const state = await getExtState(p2Popup8);
        const admin = state.engines.find((e) => e.role === "admin");
        if (admin?.connected) return true;
        if (state.localIwaLaunchState === "launching") return false;

        const launchBtn = p2Popup8.getByRole("button", { name: "Already Installed? Launch IWA" });
        if ((await launchBtn.count()) > 0 && (await launchBtn.first().isEnabled())) {
          await launchBtn.first().click();
          return false;
        }
        const installBtn = p2Popup8.getByRole("button", { name: "Install IWA" });
        if ((await installBtn.count()) > 0) {
          await installBtn.first().click();
          return false;
        }
        const directLaunchBtn = p2Popup8.getByRole("button", { name: "Launch IWA" });
        if ((await directLaunchBtn.count()) > 0) {
          await directLaunchBtn.first().click();
        }
        return false;
      },
      45_000,
      800
    );

    await waitFor("Profile 2 SOCKS and control WS ports bound", async () => {
      const s = await getExtState(p2Popup8);
      const st = s.engines.find((e) => e.role === "admin")?.status;
      return st?.socksPort && st?.controlPort && st?.engineMode === "tailscale" ? st : null;
    });

    await clickTab(p2Popup8, "Settings");
    await p2Popup8
      .locator(".field", { hasText: "Engine Display Label" })
      .locator("input")
      .fill("Tailnet Two");
    await p2Popup8.locator('input[type="url"]').fill(CONTROL2_URL);
    await p2Popup8.getByRole("button", { name: "Save Preferences" }).click();

    await clickTab(p2Popup8, "Status");
    await waitFor(
      "Profile 2 NeedsLogin with CONTROL2_URL",
      async () => {
        const s = await getExtState(p2Popup8);
        const st = s.engines.find((e) => e.role === "admin")?.status;
        return st?.backendState === "NeedsLogin" && st?.controlUrl === CONTROL2_URL ? st : null;
      },
      30_000
    );

    await p2Popup8.getByRole("button", { name: "Use Pre-Auth Key" }).click();
    await p2Popup8.locator('input[placeholder="tskey-auth-..."]').fill(AUTH_KEY);
    await p2Popup8.getByRole("button", { name: "Connect" }).click();

    await waitFor(
      "Profile 2 Running on tail-e2e2.ts.net with peer-beta and exit-router",
      async () => {
        const s = await getExtState(p2Popup8);
        const st = s.engines.find((e) => e.role === "admin")?.status;
        if (st?.backendState !== "Running" || st?.magicDnsSuffix !== "tail-e2e2.ts.net") return null;
        const names = (st.peers || []).map((p) => p.hostName);
        if (!names.includes("peer-beta") || !names.includes("exit-router")) return null;
        return st;
      },
      35_000
    );

    await clickTab(p2Popup8, "Clients & Keys");
    await p2Popup8.getByRole("button", { name: "Generate & Copy Key" }).click();
    const shareUri2 = await waitFor("Profile 2 pendingInvite available", async () => {
      const s = await getExtState(p2Popup8);
      return s.engines.find((e) => e.role === "admin")?.status?.pendingInvite?.uri ?? null;
    });

    await clickTab(p1Popup, "Clients & Keys");
    await p1Popup.locator('input[placeholder="tsproxy://v2/..."]').fill(shareUri2);
    await p1Popup.getByRole("button", { name: "Add Engine" }).click();

    await waitFor(
      "Profile 1 connected to Tailnet Two remote engine",
      async () => {
        const s = await getExtState(p1Popup);
        return (
          s.engines.find(
            (e) =>
              e.role === "readonly" &&
              e.connected &&
              e.status?.backendState === "Running" &&
              e.status?.magicDnsSuffix === "tail-e2e2.ts.net"
          ) ?? null
        );
      },
      20_000
    );

    await clickMode(p1Popup, "Combined");
    const combinedState = await waitFor(
      "Profile 1 proxyMode=combined with conflicts computed",
      async () => {
        const s = await getExtState(p1Popup);
        return s.proxyMode === "combined" && (s.combinedConflicts?.length ?? 0) > 0 ? s : null;
      },
      10_000
    );

    assert.ok(
      combinedState.combinedConflicts.some(
        (c) => c.kind === "subnet_overlap" && c.value.includes("10.77.0.0/24")
      ),
      `Missing subnet_overlap conflict for 10.77.0.0/24: ${JSON.stringify(combinedState.combinedConflicts)}`
    );
    assert.ok(
      combinedState.combinedConflicts.some(
        (c) => c.kind === "short_hostname" && c.value === "exit-router"
      ),
      `Missing short_hostname conflict for exit-router: ${JSON.stringify(combinedState.combinedConflicts)}`
    );
    assert.ok(
      combinedState.combinedConflicts.some(
        (c) => c.kind === "peer_ip" && c.value === "100.64.0.1"
      ),
      `Missing peer_ip conflict for 100.64.0.1: ${JSON.stringify(combinedState.combinedConflicts)}`
    );

    const conflictBox = p1Popup.locator(".conflict-box");
    await conflictBox.waitFor({ state: "visible" });
    await conflictBox.getByRole("button", { name: "Details" }).click();
    const conflictText = await conflictBox.innerText();
    assert.ok(conflictText.includes("subnet_overlap"), "Conflict details missing subnet_overlap");
    assert.ok(conflictText.includes("short_hostname"), "Conflict details missing short_hostname");
    assert.ok(conflictText.includes("peer_ip"), "Conflict details missing peer_ip");

    // Non-colliding routes across both tailnets + DIRECT public
    const cAlphaFqdn = await fetchJson(profile1.ctx, "http://peer-alpha.tail-e2e.ts.net/");
    assert.equal(cAlphaFqdn.peer, "peer-alpha");
    const cAlphaShort = await fetchJson(profile1.ctx, "http://peer-alpha/");
    assert.equal(cAlphaShort.peer, "peer-alpha");

    const cBetaFqdn = await fetchJson(profile1.ctx, "http://peer-beta.tail-e2e2.ts.net/");
    assert.equal(cBetaFqdn.peer, "peer-beta");
    const cBetaShort = await fetchJson(profile1.ctx, "http://peer-beta/");
    assert.equal(cBetaShort.peer, "peer-beta");

    const cSub2 = await fetchJson(profile1.ctx, "http://10.88.0.10/");
    assert.equal(cSub2.name, "subnet2-target");
    assert.equal(cSub2.clientIp, "10.88.0.2");

    const cPub = await fetchJson(profile1.ctx, "http://public.e2e.test/");
    assert.equal(cPub.clientIp, "198.51.100.20");

    // Colliding routes must be excluded (sent DIRECT in combined mode -> unreachable in air-gapped net)
    await expectFetchBlocked(profile1.ctx, "http://10.77.0.10/", 4_000);
    await expectFetchBlocked(profile1.ctx, "http://100.64.0.1/", 4_000);

    // Partial degradation: closing Engine 2 leaves Combined active on Engine 1
    const iwaPage2 = profile2.ctx.pages().find((p) => p.url().startsWith(IWA_ORIGIN));
    assert.ok(iwaPage2, `Could not find open IWA page on Profile 2 matching ${IWA_ORIGIN}`);
    await iwaPage2.close();

    await waitFor(
      "Engine 2 disconnected on Profile 1",
      async () => {
        const s = await getExtState(p1Popup);
        const remote = s.engines.find((e) => e.role === "readonly");
        return remote && !remote.connected ? s : null;
      },
      15_000
    );
    const degradedState = await getExtState(p1Popup);
    assert.equal(degradedState.proxyMode, "combined");
    assert.ok(!degradedState.failClosedAlert?.active, "Unexpected fail-closed on partial degradation");

    const degradedAlpha = await fetchJson(profile1.ctx, "http://peer-alpha.tail-e2e.ts.net/");
    assert.equal(degradedAlpha.peer, "peer-alpha");

    await profile2.close();
    profile2 = null;

    // Full loss in Combined mode triggers fail-closed, then Relaunch recovers
    const iwaPage1b = profile1.ctx.pages().find((p) => p.url().startsWith(IWA_ORIGIN));
    assert.ok(iwaPage1b, `Could not find open IWA page on Profile 1 matching ${IWA_ORIGIN}`);
    await iwaPage1b.close();

    await p1Popup
      .locator(".banner-danger", { hasText: "All combined tailnet engines unavailable" })
      .waitFor({ timeout: 15_000 });
    await p1Popup.getByRole("button", { name: "Relaunch Engine" }).click();
    try {
      await waitFor(
        "Profile 1 recovered from Combined full-loss fail-closed",
        async () => {
          const s = await getExtState(p1Popup);
          const st = s.engines.find((e) => e.role === "admin")?.status;
          return !s.failClosedAlert?.active && st?.backendState === "Running" ? st : null;
        },
        35_000
      );
    } catch (err) {
      const dump = await getExtState(p1Popup).catch((e) => ({ dumpErr: e.message }));
      const pages = profile1.ctx.pages().map((p) => p.url());
      log(`TEST 9 relaunch timeout state: ${JSON.stringify({ pages, proxyMode: dump.proxyMode, failClosedAlert: dump.failClosedAlert, localIwaLaunchState: dump.localIwaLaunchState, lastError: dump.lastError, admin: dump.engines?.find((e) => e.role === "admin") })}`);
      throw err;
    }

    // Fail-Open recovery: reverts to Default instead of blocking
    await clickTab(p1Popup, "Settings");
    const failOpenRadio = p1Popup
      .locator("label.check-row", { hasText: "Fail-Open" })
      .locator('input[type="radio"]');
    await failOpenRadio.check();
    await waitFor("failSafeMode=fail_open", async () => (await getExtState(p1Popup)).failSafeMode === "fail_open");

    await clickMode(p1Popup, "Tailnet");
    await waitFor("proxyMode=tailnet before fail-open test", async () => (await getExtState(p1Popup)).proxyMode === "tailnet");

    const iwaPage1c = profile1.ctx.pages().find((p) => p.url().startsWith(IWA_ORIGIN));
    assert.ok(iwaPage1c, `Could not find open IWA page on Profile 1 matching ${IWA_ORIGIN}`);
    await resetNotifRecorder(profile1.ctx);
    await iwaPage1c.close();

    await waitFor(
      "Fail-open reverted proxyMode to default without fail-closed alert",
      async () => {
        const s = await getExtState(p1Popup);
        return s.proxyMode === "default" && !s.failClosedAlert?.active ? s : null;
      },
      15_000
    );
    await waitFor(
      "tsproxy-fail-open notification create",
      async () => {
        const events = await getNotifEvents(profile1.ctx);
        return events.find((e) => e.op === "create" && e.id === "tsproxy-fail-open") ?? null;
      },
      5_000,
      100
    );
    const failOpenPub = await fetchJson(profile1.ctx, "http://public.e2e.test/");
    assert.equal(failOpenPub.clientIp, "198.51.100.20");

    await p1Popup
      .locator("label.check-row", { hasText: "Fail-Closed" })
      .locator('input[type="radio"]')
      .check();
    await waitFor("failSafeMode=fail_closed restored", async () => (await getExtState(p1Popup)).failSafeMode === "fail_closed");
    log("PASS TEST 9");

    // ------------------------------------------------------------------
    // Test 10: Network-Change & Wake Recovery
    // ------------------------------------------------------------------
    log("TEST 10: Network-change (live IP swap, NIC down/up) and wake refreshNetwork recovery");
    await clickTab(p1Popup, "Status");
    await p1Popup.getByRole("button", { name: "Launch IWA" }).click();
    await waitFor(
      "Profile 1 Running with peer-alpha after TEST 10 launch",
      async () => {
        const s = await getExtState(p1Popup);
        const st = s.engines.find((e) => e.role === "admin")?.status;
        if (st?.backendState !== "Running") return null;
        return st.peers?.some((p) => p.hostName === "peer-alpha") ? st : null;
      },
      35_000
    );

    const relayPort = await ensureSshRelayEnabled(p1Popup);
    await clickTab(p1Popup, "Status");
    await clickMode(p1Popup, "Tailnet");
    await waitFor("proxyMode=tailnet and effectiveProxyMode=tailnet for TEST 10", async () => {
      const s = await getExtState(p1Popup);
      const st = s.engines.find((e) => e.role === "admin")?.status;
      return s.proxyMode === "tailnet" && st?.effectiveProxyMode === "tailnet" ? true : null;
    });

    const t10BasePeer = await fetchJson(profile1.ctx, "http://peer-alpha.tail-e2e.ts.net/");
    assert.equal(t10BasePeer.peer, "peer-alpha");
    const t10BasePub = await fetchJson(profile1.ctx, "http://public.e2e.test/");
    assert.equal(t10BasePub.clientIp, "198.51.100.20");
    const t10BaseRelay = await corpRelayFetchHttpJson(relayPort, "peer-alpha.tail-e2e.ts.net", 80);
    assert.equal(t10BaseRelay.json.peer, "peer-alpha");

    const pubIf = findInterfaceForIp("198.51.100.20");
    const lanIf = findInterfaceForIp("172.30.0.20");
    log(`TEST 10 interfaces: pubIf=${pubIf} lanIf=${lanIf} relayPort=${relayPort}`);

    try {
      // 10A: Live IP-address swap without going offline (reproduces Chromebook Test 1)
      log("TEST 10A: Live IP swap 198.51.100.20 -> 198.51.100.25 on " + pubIf);
      swapInterfaceIp(pubIf, "198.51.100.20/24", "198.51.100.25/24");

      await waitFor(
        "auto-recovery (ping + fetch) after live IP swap to 198.51.100.25",
        async () => {
          const pingRes = await pingPeerAlpha(p1Popup);
          if (pingRes?.error || typeof pingRes?.latencyMs !== "number") return null;
          const peerRes = await fetchJson(profile1.ctx, "http://peer-alpha.tail-e2e.ts.net/", 6_000);
          return peerRes.peer === "peer-alpha" ? { pingRes, peerRes } : null;
        },
        45_000,
        1_000
      );
      const state10A = await getExtState(p1Popup);
      assert.ok(!state10A.failClosedAlert?.active, "Unexpected fail-closed alert during live IP swap");
      assert.equal(state10A.proxyMode, "tailnet");
      const pub10A = await fetchJson(profile1.ctx, "http://public.e2e.test/");
      assert.equal(pub10A.clientIp, "198.51.100.25");
      const relay10A = await corpRelayFetchHttpJson(relayPort, "peer-alpha.tail-e2e.ts.net", 80);
      assert.equal(relay10A.json.peer, "peer-alpha");
      log("PASS TEST 10A");

      // 10B: Full NIC down 4s -> back up on same IP 198.51.100.25 (reproduces Chromebook Test 2)
      log("TEST 10B: NIC down 4s -> up on " + pubIf + " and " + lanIf);
      const iwaPageT10 = profile1.ctx.pages().find((p) => p.url().startsWith(IWA_ORIGIN));
      assert.ok(iwaPageT10, "Expected open IWA page for TEST 10B");
      runIp(["link", "set", "dev", pubIf, "down"]);
      runIp(["link", "set", "dev", lanIf, "down"]);
      await new Promise((r) => setTimeout(r, 4_000));
      const onlineDuringDown = await iwaPageT10.evaluate(() => navigator.onLine).catch(() => null);
      log(`TEST 10B navigator.onLine while NICs down: ${String(onlineDuringDown)}`);
      runIp(["link", "set", "dev", pubIf, "up"]);
      runIp(["link", "set", "dev", lanIf, "up"]);

      await waitFor(
        "auto-recovery (ping + fetch) after NIC down/up",
        async () => {
          const pingRes = await pingPeerAlpha(p1Popup);
          if (pingRes?.error || typeof pingRes?.latencyMs !== "number") return null;
          const peerRes = await fetchJson(profile1.ctx, "http://peer-alpha.tail-e2e.ts.net/", 6_000);
          return peerRes.peer === "peer-alpha" ? { pingRes, peerRes } : null;
        },
        45_000,
        1_000
      );
      const state10B = await getExtState(p1Popup);
      assert.ok(!state10B.failClosedAlert?.active, "Unexpected fail-closed alert during NIC down/up");
      assert.equal(state10B.proxyMode, "tailnet");
      const relay10B = await corpRelayFetchHttpJson(relayPort, "peer-alpha.tail-e2e.ts.net", 80);
      assert.equal(relay10B.json.peer, "peer-alpha");
      log("PASS TEST 10B");

      // Restore original IP 198.51.100.20 before 10C
      log("TEST 10: Restoring IP 198.51.100.25 -> 198.51.100.20 on " + pubIf);
      swapInterfaceIp(pubIf, "198.51.100.25/24", "198.51.100.20/24");
      await waitFor(
        "recovery after restoring 198.51.100.20",
        async () => {
          const pubRes = await fetchJson(profile1.ctx, "http://public.e2e.test/", 6_000);
          if (pubRes.clientIp !== "198.51.100.20") return null;
          const peerRes = await fetchJson(profile1.ctx, "http://peer-alpha.tail-e2e.ts.net/", 6_000);
          return peerRes.peer === "peer-alpha" ? peerRes : null;
        },
        45_000,
        1_000
      );
    } finally {
      try {
        runIp(["link", "set", "dev", pubIf, "up"], { quiet: true });
      } catch {
        // Ignore cleanup errors
      }
      try {
        runIp(["link", "set", "dev", lanIf, "up"], { quiet: true });
      } catch {
        // Ignore cleanup errors
      }
      try {
        runIp(["addr", "replace", "198.51.100.20/24", "dev", pubIf], { quiet: true });
      } catch {
        // Ignore cleanup errors
      }
      try {
        runIp(["addr", "del", "198.51.100.25/24", "dev", pubIf], { quiet: true });
      } catch {
        // Ignore cleanup errors
      }
    }

    // 10C: Explicit engine.refreshNetwork forced reset RPC (wake-detected path)
    log("TEST 10C: Explicit engine.refreshNetwork forced reset RPC");
    await adminRpc(p1Popup, {
      method: "engine.refreshNetwork",
      params: { reason: "e2e-restore-sync", forceReset: false },
    });
    await new Promise((r) => setTimeout(r, 3_000));
    const refreshRes = await adminRpc(p1Popup, {
      method: "engine.refreshNetwork",
      params: { reason: "e2e-wake", forceReset: true },
    });
    log(`TEST 10C refreshNetwork result: ${JSON.stringify(refreshRes)}`);
    assert.equal(refreshRes?.hasIP, true, `Expected hasIP=true, got ${JSON.stringify(refreshRes)}`);
    assert.equal(refreshRes?.resetRan, true, `Expected resetRan=true, got ${JSON.stringify(refreshRes)}`);
    const state10C = await getExtState(p1Popup);
    assert.ok(!state10C.failClosedAlert?.active, "Unexpected fail-closed alert after refreshNetwork");

    await waitFor(
      "ping + fetch + relay healthy after forced refreshNetwork",
      async () => {
        const pingRes = await pingPeerAlpha(p1Popup);
        if (pingRes?.error || typeof pingRes?.latencyMs !== "number") return null;
        const peerRes = await fetchJson(profile1.ctx, "http://peer-alpha.tail-e2e.ts.net/", 6_000);
        if (peerRes.peer !== "peer-alpha") return null;
        const relayRes = await corpRelayFetchHttpJson(relayPort, "peer-alpha.tail-e2e.ts.net", 80);
        return relayRes.json.peer === "peer-alpha" ? { pingRes, peerRes, relayRes } : null;
      },
      25_000,
      1_000
    );
    log("PASS TEST 10");

    // ------------------------------------------------------------------
    // Test 11: Unintentional IWA Crash ("Aw, Snap!") & Silent-Zombie Watchdog Auto-Restart
    // ------------------------------------------------------------------
    log("TEST 11: Unintentional IWA crash (Tailnet, Default) and silent-zombie SIGSTOP watchdog");
    let frozenPid = null;
    try {
      // 11A: Page.crash in Tailnet mode + SSH Proxy recovery (attempt #1 -> silent recovery, zero toast)
      log("TEST 11A: Page.crash in Tailnet mode");
      const iwaPage1 = profile1.ctx.pages().find((p) => p.url().startsWith(IWA_ORIGIN));
      assert.ok(iwaPage1, `Could not find open IWA page matching ${IWA_ORIGIN}`);
      await resetNotifRecorder(profile1.ctx);
      await triggerPageCrash(profile1.ctx, iwaPage1);

      await waitFor(
        "failClosedAlert active after Tailnet crash",
        async () => ((await getExtState(p1Popup)).failClosedAlert?.active ? true : null),
        10_000,
        200
      );
      const tFailClosed11A = Date.now();
      assert.equal(await getBadgeText(p1Popup), "!");
      const early11AEvents = await getNotifEvents(profile1.ctx);
      assert.equal(
        early11AEvents.filter((e) => e.op === "create" && e.id === "tsproxy-fail-closed").length,
        0,
        `Unexpected immediate fail-closed toast on attempt #1: ${JSON.stringify(early11AEvents)}`
      );

      const iwaPage2 = await waitFor(
        "auto-relaunch fresh IWA after Tailnet Page.crash",
        async () => {
          if (!iwaPage1.isClosed()) return null;
          const openIwas = profile1.ctx.pages().filter((p) => p.url().startsWith(IWA_ORIGIN));
          if (openIwas.length !== 1 || openIwas[0] === iwaPage1) return null;
          const s = await getExtState(p1Popup);
          const eng = s.engines.find((e) => e.role === "admin");
          const st = eng?.status;
          if (
            s.failClosedAlert?.active ||
            s.proxyMode !== "tailnet" ||
            st?.backendState !== "Running" ||
            !st?.sshRelayDiag?.listening ||
            st.sshRelayDiag.port !== relayPort
          ) {
            return null;
          }
          return openIwas[0];
        },
        45_000
      );
      const recoveryMs11A = Date.now() - tFailClosed11A;
      const post11AEvents = await getNotifEvents(profile1.ctx);
      log(`TEST 11A recovery elapsed=${recoveryMs11A}ms notifEvents=${JSON.stringify(post11AEvents)}`);
      assert.equal(
        post11AEvents.filter((e) => e.op === "create" && e.id === "tsproxy-fail-closed").length,
        0,
        `Expected zero fail-closed toasts during attempt #1 auto-recovery (${recoveryMs11A}ms): ${JSON.stringify(post11AEvents)}`
      );
      const peer11A = await fetchJson(profile1.ctx, "http://peer-alpha.tail-e2e.ts.net/");
      assert.equal(peer11A.peer, "peer-alpha");
      const relay11A = await corpRelayFetchHttpJson(relayPort, "peer-alpha.tail-e2e.ts.net", 80);
      assert.equal(relay11A.json.peer, "peer-alpha");
      log("PASS TEST 11A");

      // 11B: Page.crash in Default mode (verifies "always restart" policy for SSH Proxy)
      log("TEST 11B: Page.crash in Default mode");
      await clickMode(p1Popup, "Default");
      await waitFor("proxyMode=default and effectiveProxyMode=default", async () => {
        const s = await getExtState(p1Popup);
        const st = s.engines.find((e) => e.role === "admin")?.status;
        return s.proxyMode === "default" && st?.effectiveProxyMode === "default" ? true : null;
      });
      await resetNotifRecorder(profile1.ctx);
      await triggerPageCrash(profile1.ctx, iwaPage2);
      await new Promise((r) => setTimeout(r, 500));
      const renderersBeforeRelaunch = listChromiumRendererPids();

      const iwaPage3 = await waitFor(
        "auto-relaunch fresh IWA after Default Page.crash",
        async () => {
          if (!iwaPage2.isClosed()) return null;
          const openIwas = profile1.ctx.pages().filter((p) => p.url().startsWith(IWA_ORIGIN));
          if (openIwas.length !== 1 || openIwas[0] === iwaPage2) return null;
          const s = await getExtState(p1Popup);
          const st = s.engines.find((e) => e.role === "admin")?.status;
          if (
            s.proxyMode !== "default" ||
            s.failClosedAlert?.active ||
            st?.backendState !== "Running" ||
            !st?.sshRelayDiag?.listening ||
            st.sshRelayDiag.port !== relayPort
          ) {
            return null;
          }
          return openIwas[0];
        },
        45_000
      );
      const post11BEvents = await getNotifEvents(profile1.ctx);
      assert.equal(
        post11BEvents.filter((e) => e.op === "create" && e.id === "tsproxy-fail-closed").length,
        0,
        `Unexpected fail-closed toast in Default mode crash: ${JSON.stringify(post11BEvents)}`
      );
      const relay11B = await corpRelayFetchHttpJson(relayPort, "public.e2e.test", 80);
      assert.equal(relay11B.json.name, "public-target");
      assert.equal(relay11B.json.clientIp, "198.51.100.20");
      log("PASS TEST 11B");

      // 11C: Silent Zombie Port (SIGSTOP on IWA renderer -> autonomous 15s/25s heartbeat watchdog, attempt #3)
      log("TEST 11C: Silent-zombie SIGSTOP heartbeat watchdog");
      await clickMode(p1Popup, "Tailnet");
      await waitFor("proxyMode=tailnet and effectiveProxyMode=tailnet for TEST 11C", async () => {
        const s = await getExtState(p1Popup);
        const st = s.engines.find((e) => e.role === "admin")?.status;
        return s.proxyMode === "tailnet" && st?.effectiveProxyMode === "tailnet" ? true : null;
      });

      const allRenderers = [...listChromiumRendererPids().entries()].map(([pid, info]) => {
        const prev = renderersBeforeRelaunch.get(pid);
        return {
          pid,
          rssKb: info.rssKb,
          isExtension: info.isExtension,
          isIwa: info.isIwa,
          isNew: !prev,
          rssDeltaKb: info.rssKb - (prev?.rssKb ?? 0),
        };
      });
      const nonExtRenderers = allRenderers.filter((r) => !r.isExtension);
      const iwaRenderers = nonExtRenderers
        .filter((r) => r.isIwa)
        .sort((a, b) => b.rssKb - a.rssKb);
      const newNonExtRenderers = nonExtRenderers
        .filter((r) => r.isNew)
        .sort((a, b) => b.rssKb - a.rssKb);
      const byDeltaRenderers = [...nonExtRenderers].sort(
        (a, b) => b.rssDeltaKb - a.rssDeltaKb || b.rssKb - a.rssKb
      );
      log(`TEST 11C renderer candidates: ${JSON.stringify(allRenderers)}`);
      const targetRenderer = iwaRenderers[0] ?? newNonExtRenderers[0] ?? byDeltaRenderers[0];
      assert.ok(targetRenderer, "Expected at least one non-extension Chromium renderer PID in TEST 11C");
      frozenPid = targetRenderer.pid;
      log(`TEST 11C freezing renderer PID ${frozenPid} (isIwa=${targetRenderer.isIwa}, isNew=${targetRenderer.isNew}, rssKb=${targetRenderer.rssKb}, rssDeltaKb=${targetRenderer.rssDeltaKb})`);
      await resetNotifRecorder(profile1.ctx);
      process.kill(frozenPid, "SIGSTOP");

      await new Promise((r) => setTimeout(r, 1_500));
      const stateWhileFrozen = await getExtState(p1Popup);
      const adminWhileFrozen = stateWhileFrozen.engines.find((e) => e.role === "admin");
      assert.equal(
        adminWhileFrozen?.connected,
        true,
        "Expected port to stay silently connected shortly after SIGSTOP"
      );

      // Do NOT call getExtState() here — it triggers popup.getState -> checkLivenessIfStale(12s).
      // Poll ONLY profile1.ctx.pages() so the autonomous 15s/25s background watchdog is exercised.
      let iwaPage4;
      try {
        iwaPage4 = await waitFor(
          "autonomous watchdog closed frozen IWA and relaunched fresh IWA",
          () => {
            if (!iwaPage3.isClosed()) return null;
            const openIwas = profile1.ctx.pages().filter((p) => p.url().startsWith(IWA_ORIGIN));
            return openIwas.find((p) => p !== iwaPage3) ?? null;
          },
          95_000,
          500
        );
      } catch (err) {
        const diag = {
          iwaPage3Closed: iwaPage3.isClosed(),
          openPages: profile1.ctx.pages().map((p) => p.url()),
          extState: await getExtState(p1Popup).catch((e) => ({ err: e.message })),
        };
        log(`TEST 11C watchdog timeout diagnostics: ${JSON.stringify(diag)}`);
        throw err;
      }
      try {
        process.kill(frozenPid, "SIGCONT");
      } catch {
        // Ignore if Chromium already terminated the frozen process
      }
      frozenPid = null;

      await waitFor(
        "recovered Running + SSH relay after SIGSTOP watchdog restart",
        async () => {
          const s = await getExtState(p1Popup);
          const st = s.engines.find((e) => e.role === "admin")?.status;
          return (
            !s.failClosedAlert?.active &&
            s.proxyMode === "tailnet" &&
            st?.backendState === "Running" &&
            st?.sshRelayDiag?.listening &&
            st.sshRelayDiag.port === relayPort
          )
            ? true
            : null;
        },
        45_000
      );
      const post11CEvents = await getNotifEvents(profile1.ctx);
      log(`TEST 11C notifEvents=${JSON.stringify(post11CEvents)}`);
      const create11CEvt = post11CEvents.find(
        (e) => e.op === "create" && e.id === "tsproxy-fail-closed"
      );
      assert.ok(
        create11CEvt,
        `Expected immediate tsproxy-fail-closed toast on attempt #3 (SIGSTOP): ${JSON.stringify(post11CEvents)}`
      );
      assert.ok(
        post11CEvents.some(
          (e) => e.op === "clear" && e.id === "tsproxy-fail-closed" && e.ts >= create11CEvt.ts
        ),
        `Expected tsproxy-fail-closed clear after attempt #3 recovery: ${JSON.stringify(post11CEvents)}`
      );
      const peer11C = await fetchJson(profile1.ctx, "http://peer-alpha.tail-e2e.ts.net/");
      assert.equal(peer11C.peer, "peer-alpha");
      const relay11C = await corpRelayFetchHttpJson(relayPort, "peer-alpha.tail-e2e.ts.net", 80);
      assert.equal(relay11C.json.peer, "peer-alpha");
      log("PASS TEST 11C");

      // 11D: Attempt #4 budget exhausted (immediate toast, no auto-relaunch, manual relaunch recovers)
      log("TEST 11D: Attempt #4 budget exhausted (immediate toast, no auto-relaunch)");
      await Promise.race([
        resetNotifRecorder(profile1.ctx),
        new Promise((_, reject) => setTimeout(() => reject(new Error("TEST 11D resetNotifRecorder timed out")), 10_000)),
      ]);
      const iwaRenderers11D = [...listChromiumRendererPids().entries()]
        .filter(([, info]) => info.isIwa && !info.isExtension)
        .sort((a, b) => b[1].rssKb - a[1].rssKb);
      assert.ok(
        iwaRenderers11D.length > 0,
        `Expected at least one live IWA renderer PID in TEST 11D, got: ${JSON.stringify([...listChromiumRendererPids().entries()])}`
      );
      const [iwa4Pid, iwa4Info] = iwaRenderers11D[0];
      log(`TEST 11D: sending SIGKILL to IWA renderer PID ${iwa4Pid} (rssKb=${iwa4Info.rssKb})`);
      process.kill(iwa4Pid, "SIGKILL");
      await waitFor(
        "failClosedAlert active after attempt #4 SIGKILL",
        async () => ((await getExtState(p1Popup)).failClosedAlert?.active ? true : null),
        10_000,
        200
      );
      assert.equal(await getBadgeText(p1Popup), "!");
      const create11DEvt = await waitFor(
        "immediate tsproxy-fail-closed toast on attempt #4 budget exhausted",
        async () => {
          const events = await getNotifEvents(profile1.ctx);
          return events.find((e) => e.op === "create" && e.id === "tsproxy-fail-closed") ?? null;
        },
        5_000,
        100
      );
      log(`TEST 11D: got immediate toast ${JSON.stringify(create11DEvt)}; waiting 3s to confirm no auto-relaunch`);
      await new Promise((r) => setTimeout(r, 3_000));
      const autoLaunched11D = profile1.ctx
        .pages()
        .filter((p) => p.url().startsWith(IWA_ORIGIN) && p !== iwaPage4);
      assert.equal(
        autoLaunched11D.length,
        0,
        `Expected no auto-relaunch after attempt #4 budget exhausted, found ${autoLaunched11D.length} page(s)`
      );
      await p1Popup.locator(".banner-danger").getByRole("button", { name: "Relaunch Engine" }).click();
      await waitFor(
        "manual relaunch recovered after attempt #4 budget exhausted",
        async () => {
          const s = await getExtState(p1Popup);
          const st = s.engines.find((e) => e.role === "admin")?.status;
          return !s.failClosedAlert?.active && st?.backendState === "Running" ? st : null;
        },
        35_000
      );
      const post11DEvents = await getNotifEvents(profile1.ctx);
      assert.ok(
        post11DEvents.some(
          (e) => e.op === "clear" && e.id === "tsproxy-fail-closed" && e.ts >= create11DEvt.ts
        ),
        `Expected tsproxy-fail-closed clear after manual relaunch in 11D: ${JSON.stringify(post11DEvents)}`
      );
      log("PASS TEST 11D");

      // 11E: Concurrent duplicate IWA windows coalesce via Web Locks singleton gate
      log("TEST 11E: Spawning 2 duplicate IWA windows concurrently (3 total) in same profile");
      const before11EState = await getExtState(p1Popup);
      const before11EAdmin = before11EState.engines.find((e) => e.role === "admin");
      assert.ok(before11EAdmin?.connected && before11EAdmin.status?.backendState === "Running");
      const primaryInstanceId = before11EAdmin.status.instanceId;
      const primarySocksPort = before11EAdmin.status.socksPort;
      await resetNotifRecorder(profile1.ctx);

      await p1Popup.evaluate(
        (url) => Promise.all([chrome.windows.create({ url }), chrome.windows.create({ url })]),
        `${IWA_ORIGIN}/`
      );
      try {
        await waitFor(
          "duplicate IWA windows self-close down to 1",
          async () => {
            const iwaPages = profile1.ctx.pages().filter((p) => p.url().startsWith(IWA_ORIGIN));
            return iwaPages.length === 1 ? iwaPages : null;
          },
          10_000,
          200
        );
      } catch (err) {
        const remaining = profile1.ctx.pages().filter((p) => p.url().startsWith(IWA_ORIGIN));
        const diag = [];
        for (const p of remaining) {
          let text = "";
          try {
            text = await p.locator("body").innerText({ timeout: 2_000 });
          } catch (e) {
            text = `<err: ${e.message}>`;
          }
          diag.push({ url: p.url(), text: text.slice(0, 300) });
        }
        log(`TEST 11E diagnostic remaining IWA pages (${remaining.length}): ${JSON.stringify(diag)}`);
        throw err;
      }
      await new Promise((r) => setTimeout(r, 2_000));
      const pagesAfter11E = profile1.ctx.pages().filter((p) => p.url().startsWith(IWA_ORIGIN));
      assert.equal(
        pagesAfter11E.length,
        1,
        `Expected exactly 1 IWA page after settling, found ${pagesAfter11E.length}`
      );
      const after11EState = await getExtState(p1Popup);
      const after11EAdmin = after11EState.engines.find((e) => e.role === "admin");
      assert.equal(after11EAdmin?.connected, true);
      assert.equal(after11EAdmin?.status?.backendState, "Running");
      assert.equal(after11EAdmin?.status?.instanceId, primaryInstanceId);
      assert.equal(after11EAdmin?.status?.socksPort, primarySocksPort);
      assert.ok(!after11EState.failClosedAlert?.active);
      const notif11E = (await getNotifEvents(profile1.ctx)).filter(
        (e) => e.op === "create" && e.id === "tsproxy-fail-closed"
      );
      assert.equal(
        notif11E.length,
        0,
        `Expected zero fail-closed toasts during duplicate window coalescing: ${JSON.stringify(notif11E)}`
      );
      const peer11E = await fetchJson(profile1.ctx, "http://peer-alpha.tail-e2e.ts.net/");
      assert.equal(peer11E.peer, "peer-alpha");
      log("PASS TEST 11E");
      log("PASS TEST 11");
    } finally {
      if (frozenPid !== null) {
        try {
          process.kill(frozenPid, "SIGCONT");
        } catch {
          // Ignore cleanup errors
        }
      }
    }

    // ------------------------------------------------------------------
    // Test 12: Protocol Compatibility, Incompatibility Surfacing & Version Skew
    // ------------------------------------------------------------------
    log("TEST 12: Protocol compatibility, incompatibility surfacing, and soft version skew");
    await clickMode(p1Popup, "Default");
    await waitFor("Default mode active before TEST 12", async () => {
      const s = await getExtState(p1Popup);
      return s.proxyMode === "default" && !s.failClosedAlert?.active;
    });

    const iwaPageT12 = profile1.ctx.pages().find((p) => p.url().startsWith(IWA_ORIGIN));
    assert.ok(iwaPageT12, "Expected open IWA page for TEST 12");

    // 12A: Full real round-trip: Extension sends incompatible HELLO to real IWA -> IWA shows callout & sends INCOMPATIBLE back -> recovery on compatible HELLO
    log("TEST 12A: Real IWA HELLO rejection callout -> INCOMPATIBLE round-trip -> compatible recovery");
    const swT12 = getTsProxySw(profile1.ctx);
    await swT12.evaluate(() => {
      globalThis.__e2eCapturedAdminPort = null;
      if (!globalThis.__e2eAdminPortCaptureInstalled) {
        chrome.runtime.onConnectExternal.addListener((port) => {
          if (port.name === "tsproxy-admin") {
            globalThis.__e2eCapturedAdminPort = port;
          }
        });
        globalThis.__e2eAdminPortCaptureInstalled = true;
      }
    });
    await iwaPageT12.reload({ waitUntil: "domcontentloaded" });
    await waitFor("real IWA reconnected cleanly after reload (12A)", async () => {
      const s = await getExtState(p1Popup);
      const admin = s.engines.find((e) => e.role === "admin");
      const hasCaptured = await swT12.evaluate(() => Boolean(globalThis.__e2eCapturedAdminPort));
      return admin?.connected &&
        admin.status?.appVersion === EXPECTED_VERSION &&
        !s.localProtocolIncompatibility &&
        !s.versionSkew &&
        hasCaptured
        ? true
        : null;
    }, 25_000);
    assert.equal(await getBadgeText(p1Popup), "");

    // Inject an incompatible HELLO (requiring IWA protocol v99+) over the real connected admin port
    await swT12.evaluate(() => {
      globalThis.__e2eCapturedAdminPort.postMessage({
        type: "HELLO",
        appVersion: "9.0.0",
        protocolVersion: 99,
        minIwaProtocolVersion: 99,
      });
    });

    await waitFor("real IWA displays protocol-incompatible callout (12A)", async () => {
      const callout = iwaPageT12.locator('[data-callout="protocol-incompatible"]');
      if (!(await callout.isVisible())) return null;
      const text = await callout.textContent();
      return text?.includes("TsProxy IWA Update Required") && text?.includes("protocol v99+")
        ? text
        : null;
    }, 10_000);
    await waitFor("real extension popup surfaces IWA's INCOMPATIBLE complaint (12A)", async () => {
      const banner = p1Popup.locator('[data-banner="protocol-incompatible"]');
      if (!(await banner.isVisible())) return null;
      const text = await banner.textContent();
      return text?.includes("TsProxy IWA Update Required") && text?.includes("protocol v99+")
        ? text
        : null;
    }, 10_000);
    assert.equal(await getBadgeText(p1Popup), "UPD");

    // Send a compatible HELLO -> real IWA clears callout, re-announces, and extension clears banner & badge
    await swT12.evaluate((ver) => {
      globalThis.__e2eCapturedAdminPort.postMessage({
        type: "HELLO",
        appVersion: ver,
        protocolVersion: 2,
        minIwaProtocolVersion: 1,
      });
    }, EXPECTED_VERSION);
    await waitFor("real IWA hides protocol-incompatible callout after compatible HELLO (12A)", async () => {
      return !(await iwaPageT12.locator('[data-callout="protocol-incompatible"]').isVisible());
    }, 10_000);
    await waitFor("extension clears incompatibility banner and badge (12A)", async () => {
      const s = await getExtState(p1Popup);
      const badge = await getBadgeText(p1Popup);
      return !s.localProtocolIncompatibility && badge === "" ? true : null;
    }, 10_000);
    log("PASS TEST 12A");

    // Close the real IWA window and open a static same-origin IWA document (no main.ts reconnect loop)
    // so synthetic peer wire tests (12B-12D) speak directly from the authentic isolated-app:// origin.
    const synthIwaPage = await profile1.ctx.newPage();
    await synthIwaPage.goto(`${IWA_ORIGIN}/.well-known/manifest.webmanifest`, {
      waitUntil: "domcontentloaded",
    });
    await iwaPageT12.close();
    await waitFor("real IWA disconnected cleanly before synthetic wire tests", async () => {
      const s = await getExtState(p1Popup);
      return !s.engines.find((e) => e.role === "admin")?.connected;
    }, 10_000);

    try {
      // 12B: Extension HELLO handshake + IWA INCOMPATIBLE complaint + disconnect without auto-restart loop
      log("TEST 12B: Extension HELLO + IWA INCOMPATIBLE complaint propagation + zero auto-restart");
      const helloReceived = await synthIwaPage.evaluate(async (extId) => {
        return new Promise((resolve, reject) => {
          const port = chrome.runtime.connect(extId, { name: "tsproxy-admin" });
          globalThis.__e2eSyntheticAdminPort = port;
          const timer = setTimeout(() => reject(new Error("Timed out waiting for HELLO")), 5000);
          port.onMessage.addListener((msg) => {
            if (msg && msg.type === "HELLO") {
              clearTimeout(timer);
              port.postMessage({
                type: "INCOMPATIBLE",
                reason: "TsProxy IWA (v9.0.0) requires extension protocol v99+",
                action: "update_extension",
                iwaVersion: "9.0.0",
                iwaProtocolVersion: 99,
                minExtensionProtocolVersion: 99,
              });
              resolve(msg);
            }
          });
        });
      }, EXT_ID);
      assert.equal(helloReceived.type, "HELLO");
      assert.equal(helloReceived.appVersion, EXPECTED_VERSION);
      assert.equal(helloReceived.protocolVersion, 2);
      assert.equal(helloReceived.minIwaProtocolVersion, 1);

      await waitFor("protocol-incompatible banner visible in popup (12B)", async () => {
        const banner = p1Popup.locator('[data-banner="protocol-incompatible"]');
        if (!(await banner.isVisible())) return null;
        const text = await banner.textContent();
        return text?.includes("TsProxy Extension Update Required") && text?.includes("protocol v99+")
          ? text
          : null;
      });
      assert.equal(await getBadgeText(p1Popup), "UPD");
      const state12B = await getExtState(p1Popup);
      assert.equal(state12B.localAutoRestart, null);

      // Disconnecting the incompatible port must NOT trigger auto-restart or clear the banner
      await synthIwaPage.evaluate(() => {
        globalThis.__e2eSyntheticAdminPort?.disconnect();
        globalThis.__e2eSyntheticAdminPort = null;
      });
      await new Promise((r) => setTimeout(r, 2_800));
      const state12BAfterDisc = await getExtState(p1Popup);
      assert.equal(state12BAfterDisc.localAutoRestart, null);
      assert.ok(state12BAfterDisc.localProtocolIncompatibility?.reason.includes("protocol v99+"));
      assert.equal(await getBadgeText(p1Popup), "UPD");
      log("PASS TEST 12B");

      // 12C: Extension-side ANNOUNCE min-version floor enforcement
      log("TEST 12C: Extension-side ANNOUNCE minExtensionProtocolVersion floor check");
      await synthIwaPage.evaluate((extId) => {
        const port = chrome.runtime.connect(extId, { name: "tsproxy-admin" });
        globalThis.__e2eSyntheticAdminPort = port;
        port.postMessage({
          type: "ANNOUNCE",
          protocolVersion: 77,
          minExtensionProtocolVersion: 77,
          status: {
            instanceId: "synth-incompat",
            label: "Future IWA",
            appVersion: "9.0.0",
            engineMode: "tailscale",
            backendState: "Running",
            controlUrl: "https://controlplane.tailscale.com",
            magicDnsSuffix: "tail-e2e.ts.net",
            searchDomains: [],
            derpHosts: [],
            socksPort: 41234,
            controlPort: 61234,
            selfNode: null,
            peers: [],
            acceptedSubnets: [],
            activeExitNode: null,
            prefs: {
              controlUrl: "",
              hostname: "chromeos-iwa",
              exitNodeId: null,
              allowLan: true,
              acceptDns: true,
              acceptRoutes: true,
            },
          },
        });
      }, EXT_ID);
      await waitFor("protocol-incompatible banner updated from ANNOUNCE floor (12C)", async () => {
        const text = await p1Popup.locator('[data-banner="protocol-incompatible"]').textContent();
        return text?.includes("protocol v77+") ? text : null;
      });
      assert.equal(await getBadgeText(p1Popup), "UPD");
      log("PASS TEST 12C");

      // 12D: Soft version skew (compatible protocol, mismatched appVersion) -> amber UPD badge + skew banner
      log("TEST 12D: Soft version skew banner + UPD badge");
      await synthIwaPage.evaluate((extId) => {
        globalThis.__e2eSyntheticAdminPort?.disconnect();
        const port = chrome.runtime.connect(extId, { name: "tsproxy-admin" });
        globalThis.__e2eSyntheticAdminPort = port;
        port.postMessage({
          type: "ANNOUNCE",
          protocolVersion: 2,
          minExtensionProtocolVersion: 1,
          capabilities: ["sshRelay.portOverride", "sshRelay.syncedDefaultPort"],
          status: {
            instanceId: "synth-skew",
            label: "Skew IWA",
            appVersion: "0.0.1",
            engineMode: "tailscale",
            backendState: "Running",
            controlUrl: "https://controlplane.tailscale.com",
            magicDnsSuffix: "tail-e2e.ts.net",
            searchDomains: [],
            derpHosts: [],
            socksPort: 41234,
            controlPort: 61234,
            selfNode: null,
            peers: [],
            acceptedSubnets: [],
            activeExitNode: null,
            prefs: {
              controlUrl: "",
              hostname: "chromeos-iwa",
              exitNodeId: null,
              allowLan: true,
              acceptDns: true,
              acceptRoutes: true,
            },
          },
        });
      }, EXT_ID);
      await waitFor("version-skew banner visible in popup (12D)", async () => {
        const banner = p1Popup.locator('[data-banner="version-skew"]');
        if (!(await banner.isVisible())) return null;
        const text = await banner.textContent();
        return text?.includes("0.0.1") ? text : null;
      });
      assert.equal(
        await p1Popup.locator('[data-banner="protocol-incompatible"]').isVisible(),
        false
      );
      assert.equal(await getBadgeText(p1Popup), "UPD");
      await synthIwaPage.evaluate(() => {
        globalThis.__e2eSyntheticAdminPort?.disconnect();
        globalThis.__e2eSyntheticAdminPort = null;
      });
      log("PASS TEST 12D");
    } finally {
      await synthIwaPage.close().catch(() => {});
    }
    log("PASS TEST 12");

    log("ALL 12 E2E TESTS PASSED");
  } finally {
    if (profile2) await profile2.close();
    if (profile1) await profile1.close();
    if (profile0) await profile0.close();
  }
}

runTests().catch((err) => {
  console.error("E2E SUITE FAILED:", err);
  process.exit(1);
});
