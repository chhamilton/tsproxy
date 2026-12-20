import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const outDir = path.join(rootDir, "assets/cws");
const distCwsDir = path.join(rootDir, "packages/extension/dist-cws");

if (!process.env.TSPROXY_IN_DOCKER) {
  if (!fs.existsSync(path.join(distCwsDir, "popup.html"))) {
    throw new Error(
      `Missing ${path.join(distCwsDir, "popup.html")}. Run 'npm run build:cws' first.`
    );
  }
  const uid = process.getuid ? process.getuid() : 1000;
  const gid = process.getgid ? process.getgid() : 1000;
  console.log("Launching Docker Chromium (e2e-e2e-browser:latest) to render CWS assets...");
  execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "--entrypoint",
      "node",
      "--user",
      `${uid}:${gid}`,
      "-e",
      "HOME=/tmp",
      "-e",
      "TSPROXY_IN_DOCKER=1",
      "-e",
      "NODE_PATH=/e2e-runner/node_modules",
      "-v",
      `${rootDir}:/work`,
      "-w",
      "/work",
      "e2e-e2e-browser:latest",
      "scripts/gen-cws-assets.mjs",
    ],
    { stdio: "inherit" }
  );
  process.exit(0);
}

// ---------- Pure-Node PNG RGBA -> 24-bit RGB (no alpha, CWS compliant) ----------
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c >>> 0;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}
function rgbaPngToRgbPng(buf, bgRgb = [15, 23, 42]) {
  let off = 8;
  let w = 0;
  let h = 0;
  let colorType = 0;
  const idats = [];
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === "IDAT") {
      idats.push(data);
    }
    off += 12 + len;
  }
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : 4;
  const srcStride = w * bpp;
  const raw = zlib.inflateSync(Buffer.concat(idats));
  const decoded = Buffer.alloc(w * h * bpp);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (srcStride + 1)];
    const ro = y * (srcStride + 1) + 1;
    const wo = y * srcStride;
    for (let x = 0; x < srcStride; x++) {
      const v = raw[ro + x];
      const a = x >= bpp ? decoded[wo + x - bpp] : 0;
      const b = y > 0 ? decoded[wo - srcStride + x] : 0;
      const c = x >= bpp && y > 0 ? decoded[wo - srcStride + x - bpp] : 0;
      decoded[wo + x] =
        f === 1
          ? (v + a) & 255
          : f === 2
            ? (v + b) & 255
            : f === 3
              ? (v + ((a + b) >> 1)) & 255
              : f === 4
                ? (v + paeth(a, b, c)) & 255
                : v;
    }
  }
  const outStride = w * 3 + 1;
  const outRaw = Buffer.alloc(outStride * h);
  for (let y = 0; y < h; y++) {
    outRaw[y * outStride] = 0;
    for (let x = 0; x < w; x++) {
      const si = (y * w + x) * bpp;
      const di = y * outStride + 1 + x * 3;
      if (bpp === 4) {
        const a = decoded[si + 3] / 255;
        const inv = 1 - a;
        outRaw[di] = Math.round(decoded[si] * a + bgRgb[0] * inv);
        outRaw[di + 1] = Math.round(decoded[si + 1] * a + bgRgb[1] * inv);
        outRaw[di + 2] = Math.round(decoded[si + 2] * a + bgRgb[2] * inv);
      } else {
        outRaw[di] = decoded[si];
        outRaw[di + 1] = decoded[si + 1];
        outRaw[di + 2] = decoded[si + 2];
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB (no alpha)
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(outRaw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

// ---------- Synthetic Non-Identifying Fixtures ----------
const appVersion = fs.readFileSync(path.join(rootDir, "VERSION"), "utf-8").trim();
const prodCfgPath = path.join(rootDir, "config/prod.json");
const prodCfg = fs.existsSync(prodCfgPath)
  ? JSON.parse(fs.readFileSync(prodCfgPath, "utf-8"))
  : {
      iwaBundleId: "2si27jnzpdesnggfoqlc2juppt6linebv2g3avbbci74szmcqvoqaaic",
      iwaOrigin: "isolated-app://2si27jnzpdesnggfoqlc2juppt6linebv2g3avbbci74szmcqvoqaaic",
    };

function makeFixtures() {
  const now = Date.now();
  const baseEngineStatus = (exitActive) => ({
    instanceId: "inst-homelab",
    label: "Personal Profile",
    appVersion,
    tailscaleVersion: "1.107.0",
    engineMode: "tailscale",
    backendState: "Running",
    controlUrl: "https://controlplane.tailscale.com",
    magicDnsSuffix: "homelab.ts.net",
    searchDomains: ["homelab.ts.net"],
    splitDnsDomains: [],
    derpHosts: ["derp1.tailscale.com"],
    socksPort: 41820,
    controlPort: 61420,
    tailnetName: "alex@example.com",
    healthWarnings: [],
    selfNode: {
      id: "node-self",
      hostName: "chromeos-iwa",
      dnsName: "chromeos-iwa.homelab.ts.net.",
      tailscaleIps: ["100.64.0.10", "fd7a:115c:a1e0::10"],
      os: "chromeos",
      online: true,
      exitNodeOption: false,
      exitNodeActive: false,
      primaryRoutes: [],
      pqCapable: true,
    },
    peers: [
      {
        id: "node-nas",
        hostName: "nas-home",
        dnsName: "nas-home.homelab.ts.net.",
        tailscaleIps: ["100.64.0.21"],
        os: "linux",
        online: true,
        exitNodeOption: false,
        exitNodeActive: false,
        primaryRoutes: ["10.20.0.0/24"],
        tags: ["tag:server"],
        curAddr: "198.51.100.12:41641",
        protocol: "wg-v1-ts-pqh-v1",
        pqCapable: true,
      },
      {
        id: "node-router",
        hostName: "router-edge",
        dnsName: "router-edge.homelab.ts.net.",
        tailscaleIps: ["100.64.0.1"],
        os: "freebsd",
        online: true,
        exitNodeOption: true,
        exitNodeActive: false,
        primaryRoutes: ["10.30.0.0/24"],
        protocol: "wg-v1-ts-pqh-v1",
        pqCapable: true,
      },
      {
        id: "node-dev",
        hostName: "dev-box",
        dnsName: "dev-box.homelab.ts.net.",
        tailscaleIps: ["100.64.0.35"],
        os: "linux",
        online: true,
        exitNodeOption: false,
        exitNodeActive: false,
        primaryRoutes: [],
        protocol: "wg-v1-ts-pqh-v1",
        pqCapable: true,
      },
      {
        id: "node-exit",
        hostName: "exit-us-east",
        dnsName: "exit-us-east.homelab.ts.net.",
        tailscaleIps: ["100.64.0.50"],
        os: "linux",
        online: true,
        exitNodeOption: true,
        exitNodeActive: exitActive,
        primaryRoutes: [],
        protocol: "wg-v1-ts-pqh-v1",
        pqCapable: true,
      },
    ],
    acceptedSubnets: ["10.20.0.0/24", "10.30.0.0/24"],
    activeExitNode: { id: "node-exit", label: "exit-us-east" },
    prefs: {
      controlUrl: "",
      hostname: "chromeos-iwa",
      exitNodeId: "node-exit",
      allowLan: true,
      acceptDns: true,
      acceptRoutes: true,
      directUdp: true,
    },
    clockStats: { ticks: 14200, maxDriftMs: 12, lastTickAt: now },
    wsDiag: { listening: true, port: 61420, lastError: null, lastReject: null, totalAccepted: 2 },
    socksDiag: { totalConnections: 18, activeConnections: 2, lastError: null, lastErrorAt: null },
    udpDiag: {
      available: true,
      enabled: true,
      activeSockets: 2,
      txPackets: 4820,
      rxPackets: 4195,
      txDropped: 0,
      rxDropped: 0,
      txErrors: 0,
      rebinds: 0,
      lastError: null,
    },
    sshRelayConfig: { enabled: true, port: 65022 },
    sshRelayDiag: {
      enabled: true,
      listening: true,
      port: 65022,
      activeSessions: 1,
      totalSessions: 14,
      lastRoute: "tailnet",
      lastError: null,
      lastErrorAt: null,
      lastReject: null,
    },
    sharedClients: [
      {
        clientId: "client-work",
        label: "Work Profile",
        connected: true,
        createdAt: now - 3600_000,
        lastSeenAt: now - 2_000,
      },
      {
        clientId: "client-secondary",
        label: "Secondary Profile",
        connected: true,
        createdAt: now - 1800_000,
        lastSeenAt: now - 5_000,
      },
    ],
    pendingInvite: {
      uri: "tsproxy://v2/eyJ2IjoyLCJpZCI6ImV4YW1wbGUtaW5zdGFuY2UiLCJzZXEiOjR9",
      seq: 4,
      createdAt: now - 22_000,
      expiresAt: now + 278_000,
    },
  });

  const remoteEngine = {
    id: "remote-work",
    label: "work.ts.net",
    role: "readonly",
    connected: true,
    authError: null,
    port: 62410,
    clientId: "client-personal",
    status: {
      instanceId: "inst-work",
      label: "work.ts.net",
      appVersion,
      tailscaleVersion: "1.107.0",
      engineMode: "tailscale",
      backendState: "Running",
      controlUrl: "https://controlplane.tailscale.com",
      magicDnsSuffix: "work.ts.net",
      searchDomains: ["work.ts.net"],
      derpHosts: ["derp1.tailscale.com"],
      socksPort: 42910,
      controlPort: 62410,
      tailnetName: "alex@example.org",
      healthWarnings: [],
      selfNode: {
        id: "work-self",
        hostName: "work-book",
        dnsName: "work-book.work.ts.net.",
        tailscaleIps: ["100.80.0.14"],
        os: "chromeos",
        online: true,
        exitNodeOption: false,
        exitNodeActive: false,
        primaryRoutes: [],
      },
      peers: [
        {
          id: "work-build",
          hostName: "build-01",
          dnsName: "build-01.work.ts.net.",
          tailscaleIps: ["100.80.0.22"],
          os: "linux",
          online: true,
          exitNodeOption: false,
          exitNodeActive: false,
          primaryRoutes: ["172.16.40.0/24"],
          protocol: "wg-v1-ts-pqh-v1",
          pqCapable: true,
        },
        {
          id: "work-git",
          hostName: "git-mirror",
          dnsName: "git-mirror.work.ts.net.",
          tailscaleIps: ["100.80.0.31"],
          os: "linux",
          online: true,
          exitNodeOption: false,
          exitNodeActive: false,
          primaryRoutes: [],
          pqCapable: true,
        },
      ],
      acceptedSubnets: ["172.16.40.0/24"],
      activeExitNode: null,
      prefs: {
        controlUrl: "",
        hostname: "work-book",
        exitNodeId: null,
        allowLan: true,
        acceptDns: true,
        acceptRoutes: true,
        directUdp: true,
      },
      sharedClients: [],
    },
  };

  const preflight = {
    checkedAt: now,
    proxyApiAvailable: true,
    hasProxyPermission: true,
    hasLoopbackHostPermission: true,
    proxyLevelOfControl: "controlled_by_this_extension",
    proxyError: null,
    incognitoAccessAllowed: false,
    incognitoProxyBlocked: false,
    platformOs: "cros",
    chromeMajorVersion: 146,
    iwaPlatformStatus: "supported",
    iwaPlatformNote: "ChromeOS supports Isolated Web Apps natively via chrome://web-app-internals.",
    canControlProxy: true,
    proxyStatus: "ok",
    proxyMessage: "Proxy control is active for this profile.",
  };

  return {
    status: {
      proxyMode: "tailnet",
      failSafeMode: "fail_closed",
      activeEngineId: "local-admin",
      profileLabel: "Personal Profile",
      localIwaOrigin: prodCfg.iwaOrigin,
      localIwaWindowOpen: true,
      localIwaKnownInstalled: true,
      localIwaLaunchState: "idle",
      levelOfControl: "controlled_by_this_extension",
      preflight,
      theme: "light",
      combinedConflicts: [],
      failClosedAlert: null,
      engines: [
        {
          id: "local-admin",
          label: "homelab.ts.net",
          role: "admin",
          connected: true,
          authError: null,
          status: baseEngineStatus(false),
        },
        remoteEngine,
      ],
      lastError: null,
    },
    sharing: {
      proxyMode: "combined",
      failSafeMode: "fail_closed",
      activeEngineId: "local-admin",
      profileLabel: "Personal Profile",
      localIwaOrigin: prodCfg.iwaOrigin,
      localIwaWindowOpen: true,
      localIwaKnownInstalled: true,
      localIwaLaunchState: "idle",
      levelOfControl: "controlled_by_this_extension",
      preflight,
      theme: "light",
      combinedConflicts: [],
      failClosedAlert: null,
      engines: [
        {
          id: "local-admin",
          label: "homelab.ts.net",
          role: "admin",
          connected: true,
          authError: null,
          status: baseEngineStatus(false),
        },
        remoteEngine,
      ],
      lastError: null,
    },
    settings: {
      proxyMode: "exit_node",
      failSafeMode: "fail_closed",
      activeEngineId: "local-admin",
      profileLabel: "Personal Profile",
      localIwaOrigin: prodCfg.iwaOrigin,
      localIwaWindowOpen: true,
      localIwaKnownInstalled: true,
      localIwaLaunchState: "idle",
      levelOfControl: "controlled_by_this_extension",
      preflight,
      theme: "dark",
      combinedConflicts: [],
      failClosedAlert: null,
      engines: [
        {
          id: "local-admin",
          label: "homelab.ts.net",
          role: "admin",
          connected: true,
          authError: null,
          status: baseEngineStatus(true),
        },
        remoteEngine,
      ],
      lastError: null,
    },
  };
}

// ---------- HTML Showcase Templates ----------
function renderBrowserShowcase({
  dark,
  badgeText,
  badgeColor,
  modeIconPath,
  omniboxUrl,
  scenario,
  eyebrow,
  headline,
  bullets,
  tags,
}) {
  const bg = dark
    ? "radial-gradient(circle at 18% 20%, #172554 0%, #091020 55%, #050811 100%)"
    : "radial-gradient(circle at 15% 15%, #dbeafe 0%, #f1f5f9 52%, #e2e8f0 100%)";
  const winBg = dark ? "#0f172a" : "#ffffff";
  const winBorder = dark ? "#2a374f" : "#cbd5e1";
  const tabStripBg = dark ? "#0b1120" : "#dde5f0";
  const activeTabBg = dark ? "#1e293b" : "#ffffff";
  const toolbarBg = dark ? "#1e293b" : "#f8fafc";
  const toolbarBorder = dark ? "#334155" : "#cbd5e1";
  const omniBg = dark ? "#0f172a" : "#eef2f6";
  const textPrimary = dark ? "#f8fafc" : "#0f172a";
  const textMuted = dark ? "#94a3b8" : "#475569";
  const iconBtnBg = dark ? "rgba(148,163,184,0.14)" : "rgba(15,23,42,0.06)";
  const iconHighlight = dark ? "rgba(59,130,246,0.22)" : "rgba(37,99,235,0.12)";
  const iconHighlightBorder = dark ? "rgba(96,165,250,0.55)" : "rgba(37,99,235,0.35)";
  const pillBg = dark ? "rgba(30,41,59,0.9)" : "rgba(255,255,255,0.85)";
  const pillBorder = dark ? "#334155" : "#cbd5e1";
  const popupBorder = dark ? "#334155" : "#cbd5e1";
  const viewportBg = dark
    ? "linear-gradient(135deg, #0b1222 0%, #111c33 100%)"
    : "linear-gradient(135deg, #f8fafc 0%, #eef4ff 100%)";

  const bulletHtml = bullets
    .map(
      ([title, desc]) =>
        `<li><span class="check" style="background:${badgeColor}"></span><div><strong>${title}</strong><span>${desc}</span></div></li>`
    )
    .join("");
  const tagHtml = tags.map((t) => `<span class="tag">${t}</span>`).join("");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; width: 1280px; height: 800px; overflow: hidden; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: ${bg}; }
  .stage { width: 1280px; height: 800px; padding: 30px 36px; display: flex; align-items: center; justify-content: center; }
  .browser {
    width: 1208px; height: 740px; background: ${winBg}; border: 1px solid ${winBorder};
    border-radius: 14px; overflow: hidden; display: flex; flex-direction: column;
    box-shadow: 0 28px 65px rgba(2, 6, 23, ${dark ? "0.65" : "0.2"});
    position: relative;
  }
  .tab-strip {
    height: 40px; background: ${tabStripBg}; display: flex; align-items: flex-end;
    padding: 0 14px; gap: 10px;
  }
  .dots { display: flex; gap: 7px; align-items: center; height: 100%; margin-right: 10px; }
  .dots i { width: 11px; height: 11px; border-radius: 50%; display: block; opacity: 0.85; }
  .tab {
    height: 31px; padding: 0 16px; border-radius: 9px 9px 0 0; font-size: 12px; font-weight: 500;
    display: flex; align-items: center; gap: 8px; color: ${textMuted};
  }
  .tab.active { background: ${activeTabBg}; color: ${textPrimary}; box-shadow: 0 -1px 0 ${toolbarBorder}; }
  .tab img { width: 14px; height: 14px; border-radius: 3px; }
  .toolbar {
    height: 48px; background: ${toolbarBg}; border-bottom: 1px solid ${toolbarBorder};
    display: flex; align-items: center; padding: 0 14px; gap: 10px; position: relative; z-index: 3;
  }
  .nav-glyphs { display: flex; gap: 12px; color: ${textMuted}; font-size: 15px; font-weight: 600; padding: 0 4px; }
  .omnibox {
    flex: 1; height: 32px; background: ${omniBg}; border-radius: 999px; border: 1px solid ${dark ? "#283548" : "#d8e0eb"};
    display: flex; align-items: center; padding: 0 14px; font-size: 12.5px; color: ${textMuted}; gap: 8px;
  }
  .omnibox .lock { width: 9px; height: 9px; border-radius: 2px; border: 1.5px solid ${textMuted}; display: inline-block; }
  .omnibox .host { color: ${textPrimary}; font-weight: 500; }
  .ext-strip { display: flex; align-items: center; gap: 6px; padding-left: 4px; }
  .ext-slot {
    width: 32px; height: 32px; border-radius: 8px; display: flex; align-items: center; justify-content: center;
    background: ${iconBtnBg}; color: ${textMuted}; font-size: 13px;
  }
  .ts-action {
    width: 36px; height: 34px; border-radius: 8px; background: ${iconHighlight};
    border: 1.5px solid ${iconHighlightBorder}; position: relative;
    display: flex; align-items: center; justify-content: center;
  }
  .ts-action img { width: 22px; height: 22px; display: block; margin-top: -2px; }
  .ts-badge {
    position: absolute; bottom: 1px; right: 1px; min-width: 19px; height: 12px; padding: 0 3px;
    border-radius: 3px; background: ${badgeColor}; color: #fff; font-size: 8.5px; font-weight: 800;
    letter-spacing: 0.02em; display: flex; align-items: center; justify-content: center; line-height: 1;
    box-shadow: 0 1px 2px rgba(0,0,0,0.35);
  }
  .ext-divider { width: 1px; height: 18px; background: ${toolbarBorder}; margin: 0 2px; }
  .viewport {
    flex: 1; background: ${viewportBg}; position: relative; display: flex; align-items: center;
    padding: 40px 52px; gap: 40px;
  }
  .copy {
    flex: 1; max-width: 650px; display: flex; flex-direction: column; gap: 20px; z-index: 1;
  }
  .brand-row { display: flex; align-items: center; gap: 14px; }
  .brand-row img { width: 52px; height: 52px; border-radius: 12px; }
  .eyebrow {
    font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.09em;
    color: ${badgeColor};
  }
  .brand-sub { font-size: 13px; color: ${textMuted}; margin-top: 2px; }
  h1 {
    margin: 0; font-size: 40px; line-height: 1.1; letter-spacing: -0.025em;
    color: ${textPrimary}; font-weight: 800;
  }
  ul { list-style: none; padding: 0; margin: 4px 0 0; display: flex; flex-direction: column; gap: 16px; }
  li { display: flex; align-items: flex-start; gap: 12px; }
  .check { width: 10px; height: 10px; border-radius: 3px; margin-top: 6px; flex-shrink: 0; }
  li strong { display: block; font-size: 15.5px; color: ${textPrimary}; font-weight: 650; }
  li span { display: block; font-size: 13.5px; color: ${textMuted}; margin-top: 2px; line-height: 1.4; }
  .tags { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; }
  .tag {
    font-size: 12px; font-weight: 600; color: ${textPrimary}; background: ${pillBg};
    border: 1px solid ${pillBorder}; border-radius: 999px; padding: 5px 12px;
  }
  .popup-wrap {
    position: absolute; top: 8px; right: 50px; width: 392px; height: 592px;
    border-radius: 12px; border: 1px solid ${popupBorder}; overflow: hidden;
    background: ${dark ? "#0b1120" : "#f8fafc"};
    box-shadow: 0 22px 50px rgba(2, 6, 23, ${dark ? "0.7" : "0.24"}), 0 4px 12px rgba(2,6,23,0.12);
  }
  .popup-wrap::before { content: ""; display: none; }
  .popup-wrap iframe { width: 390px; height: 590px; border: 0; display: block; }
</style>
</head>
<body>
  <div class="stage">
    <div class="browser">
      <div class="tab-strip">
        <div class="dots">
          <i style="background:#ef4444"></i>
          <i style="background:#f59e0b"></i>
          <i style="background:#22c55e"></i>
        </div>
        <div class="tab active"><img src="/ext-icons/icon-128.png" alt="" />${omniboxUrl}</div>
        <div class="tab">ChromeOS Terminal</div>
      </div>
      <div class="toolbar">
        <div class="nav-glyphs"><span>←</span><span>→</span><span>↻</span></div>
        <div class="omnibox"><span class="lock"></span><span class="host">${omniboxUrl}</span></div>
        <div class="ext-strip">
          <div class="ts-action">
            <img src="${modeIconPath}" alt="" />
            <span class="ts-badge">${badgeText}</span>
          </div>
          <div class="ext-divider"></div>
          <div class="ext-slot">⊕</div>
          <div class="ext-slot">⋮</div>
        </div>
      </div>
      <div class="viewport">
        <div class="copy">
          <div class="brand-row">
            <img src="/ext-icons/icon-128.png" alt="TsProxy" />
            <div>
              <div class="eyebrow">${eyebrow}</div>
              <div class="brand-sub">TsProxy v${appVersion} · ChromeOS Tailscale &amp; Headscale</div>
            </div>
          </div>
          <h1>${headline}</h1>
          <ul>${bulletHtml}</ul>
          <div class="tags">${tagHtml}</div>
        </div>
        <div class="popup-wrap">
          <iframe id="popup-frame" src="/ext/popup.html?scenario=${scenario}"></iframe>
        </div>
      </div>
    </div>
  </div>
</body>
</html>`;
}

function renderIwaShowcase() {
  const iwaOriginShort = `${prodCfg.iwaOrigin.slice(0, 32)}…`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0; width: 1280px; height: 800px; overflow: hidden;
    font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background: radial-gradient(circle at 82% 20%, #cffafe 0%, #f1f5f9 50%, #e2e8f0 100%);
    color: #0f172a;
  }
  .stage {
    width: 1280px; height: 800px; padding: 52px 60px;
    display: flex; align-items: center; justify-content: space-between; gap: 56px;
  }
  .copy { flex: 1; max-width: 560px; display: flex; flex-direction: column; gap: 20px; }
  .brand-row { display: flex; align-items: center; gap: 14px; }
  .brand-row img { width: 54px; height: 54px; border-radius: 12px; }
  .eyebrow { font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.09em; color: #0284c7; }
  .brand-sub { font-size: 13px; color: #475569; margin-top: 2px; }
  h1 { margin: 0; font-size: 40px; line-height: 1.1; letter-spacing: -0.025em; font-weight: 800; color: #0f172a; }
  ul { list-style: none; padding: 0; margin: 4px 0 0; display: flex; flex-direction: column; gap: 16px; }
  li { display: flex; align-items: flex-start; gap: 12px; }
  .check { width: 10px; height: 10px; border-radius: 3px; background: #0284c7; margin-top: 6px; flex-shrink: 0; }
  li strong { display: block; font-size: 15.5px; font-weight: 650; }
  li span { display: block; font-size: 13.5px; color: #475569; margin-top: 2px; line-height: 1.4; }
  .tags { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 6px; }
  .tag {
    font-size: 12px; font-weight: 600; background: rgba(255,255,255,0.88);
    border: 1px solid #cbd5e1; border-radius: 999px; padding: 5px 12px; color: #0f172a;
  }

  .iwa-win {
    width: 520px; border-radius: 14px; overflow: hidden; background: #f8fafc;
    border: 1px solid #cbd5e1; box-shadow: 0 28px 65px rgba(2, 6, 23, 0.18);
  }
  .iwa-titlebar {
    height: 44px; background: #e2e8f0; border-bottom: 1px solid #cbd5e1;
    display: flex; align-items: center; justify-content: space-between; padding: 0 14px;
  }
  .iwa-tb-left { display: flex; align-items: center; gap: 9px; min-width: 0; }
  .iwa-tb-left img { width: 22px; height: 22px; border-radius: 5px; }
  .iwa-tb-title { font-size: 13px; font-weight: 650; color: #0f172a; }
  .iwa-tb-origin {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10.5px;
    color: #475569; background: rgba(255,255,255,0.72); border: 1px solid #cbd5e1;
    padding: 2px 7px; border-radius: 6px;
  }
  .iwa-tb-ctrl { display: flex; gap: 8px; color: #475569; font-size: 14px; font-weight: 600; }
  .iwa-body { padding: 34px; display: flex; align-items: center; justify-content: center; }

  /* Exact mirror of packages/iwa/index.html light theme */
  .card {
    width: 100%; max-width: 448px; background: #ffffff; border: 1px solid #cbd5e1;
    border-radius: 12px; padding: 20px; display: flex; flex-direction: column; gap: 14px;
  }
  .header { display: flex; align-items: center; justify-content: space-between; }
  .card h2 { margin: 0; font-size: 18px; font-weight: 600; color: #0f172a; }
  .badge {
    font-size: 12px; color: #0284c7; background: rgba(56, 189, 248, 0.12);
    border: 1px solid rgba(56, 189, 248, 0.35); padding: 2px 8px; border-radius: 999px;
  }
  .note { margin: 0; font-size: 13px; line-height: 1.45; color: #475569; }
  .section { border-top: 1px solid #cbd5e1; padding-top: 12px; display: flex; flex-direction: column; gap: 8px; }
  .row { display: flex; align-items: center; justify-content: space-between; font-size: 13px; }
  .row-label { color: #475569; }
  .row-val { display: inline-flex; align-items: center; gap: 6px; font-weight: 500; color: #0f172a; }
  .mono { font-family: ui-monospace, monospace; font-size: 12px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; display: inline-block; }
  .dot-ok { background: #16a34a; }
  .chip-list { display: flex; flex-wrap: wrap; gap: 6px; }
  .chip {
    font-size: 11px; padding: 2px 8px; border-radius: 999px;
    background: rgba(148, 163, 184, 0.16); border: 1px solid #cbd5e1; color: #0f172a;
  }
  .share-label { font-size: 12px; color: #475569; }
  .share-meta { font-size: 11px; color: #475569; }
  .share-row { display: flex; gap: 8px; align-items: center; }
  .key-preview {
    flex: 1; font-size: 12px; background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 6px;
    padding: 8px 10px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    font-family: ui-monospace, monospace; color: #0f172a;
  }
  .btn {
    background: #2563eb; color: #fff; border: none; border-radius: 6px; padding: 8px 12px;
    font-size: 13px; font-weight: 500; white-space: nowrap;
  }
  .btn-secondary {
    background: transparent; color: #0f172a; border: 1px solid #cbd5e1;
  }
</style>
</head>
<body>
  <div class="stage">
    <div class="copy">
      <div class="brand-row">
        <img src="/iwa-icons/icon-128.png" alt="TsProxy Engine" />
        <div>
          <div class="eyebrow">Companion Isolated Web App</div>
          <div class="brand-sub">TsProxy Engine v${appVersion} · Signed Web Bundle (.swbn)</div>
        </div>
      </div>
      <h1>Passive WASM Tailscale Engine</h1>
      <ul>
        <li><span class="check"></span><div><strong>Direct Sockets Power, Zero Clutter</strong><span>Runs Go/WASM Tailscale with local SOCKS5, UDP P2P, and Corp Relay v4 SSH proxy — all controlled from the extension.</span></div></li>
        <li><span class="check"></span><div><strong>Live Presence &amp; Relay Status</strong><span>Shows main-extension link, active SSH relay port, and connected secondary Chrome profiles at a glance.</span></div></li>
        <li><span class="check"></span><div><strong>Single-Use 5-Minute Invite Keys</strong><span>Mint expiring pairing keys on demand to share your running tailnet with other profiles on the same device.</span></div></li>
      </ul>
      <div class="tags">
        <span class="tag">Isolated Web App</span>
        <span class="tag">Signed Auto-Updates</span>
        <span class="tag">BSD-3-Clause</span>
      </div>
    </div>

    <div class="iwa-win">
      <div class="iwa-titlebar">
        <div class="iwa-tb-left">
          <img src="/iwa-icons/icon-48.png" alt="" />
          <span class="iwa-tb-title">TsProxy Engine</span>
          <span class="iwa-tb-origin">${iwaOriginShort}</span>
        </div>
        <div class="iwa-tb-ctrl"><span>—</span><span>×</span></div>
      </div>
      <div class="iwa-body">
        <main class="card">
          <div class="header">
            <h2>TsProxy Engine</h2>
            <span class="badge">v${appVersion}</span>
          </div>
          <p class="note">All configuration lives in the TsProxy Chrome extension. Minimize this window — closing it stops the tunnel.</p>
          <section class="section">
            <div class="row">
              <span class="row-label">Main Profile Extension</span>
              <span class="row-val"><span class="dot dot-ok"></span>Connected</span>
            </div>
            <div class="row">
              <span class="row-label">Engine Status</span>
              <span class="row-val mono">Running · SOCKS :41820 · WS :61420</span>
            </div>
            <div class="row">
              <span class="row-label">SSH Relay</span>
              <span class="row-val mono"><span class="dot dot-ok"></span>Listening :65022 (1 active)</span>
            </div>
            <div class="row">
              <span class="row-label">Secondary Profiles</span>
              <span class="row-val">2 connected</span>
            </div>
            <div class="chip-list">
              <span class="chip">Work Profile</span>
              <span class="chip">Secondary Profile</span>
            </div>
          </section>
          <section class="section">
            <div class="share-label">Share Key with Another Profile</div>
            <div class="share-row">
              <code class="key-preview">tsproxy://v2/eyJ2IjoyLCJpZCI6ImV4…</code>
              <span class="btn">Copy Key</span>
              <span class="btn btn-secondary">New Key</span>
            </div>
            <div class="share-meta">Single-use · expires in 4m 38s</div>
          </section>
        </main>
      </div>
    </div>
  </div>
</body>
</html>`;
}

function renderPromoTile() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0; width: 440px; height: 280px; overflow: hidden;
    font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    background:
      radial-gradient(circle at 82% 20%, rgba(14,165,233,0.28) 0%, transparent 52%),
      radial-gradient(circle at 18% 85%, rgba(22,163,74,0.24) 0%, transparent 55%),
      linear-gradient(145deg, #0b1120 0%, #111c36 58%, #172554 100%);
    color: #f8fafc;
  }
  .tile {
    width: 440px; height: 280px; padding: 28px 30px;
    display: flex; flex-direction: column; justify-content: space-between;
  }
  .top { display: flex; align-items: center; gap: 16px; }
  .top img { width: 66px; height: 66px; border-radius: 15px; box-shadow: 0 10px 24px rgba(0,0,0,0.45); }
  h1 { margin: 0; font-size: 38px; line-height: 1; font-weight: 800; letter-spacing: -0.03em; }
  .sub { margin-top: 6px; font-size: 13.5px; color: #cbd5e1; font-weight: 500; }
  .desc {
    margin: 0; font-size: 14.5px; line-height: 1.4; color: #e2e8f0; max-width: 380px;
  }
  .pills { display: flex; flex-wrap: wrap; gap: 7px; }
  .pill {
    font-size: 11px; font-weight: 700; padding: 4px 10px; border-radius: 999px;
    letter-spacing: 0.02em; border: 1px solid;
  }
  .p-ts { background: rgba(22,163,74,0.2); border-color: rgba(34,197,94,0.55); color: #86efac; }
  .p-all { background: rgba(99,102,241,0.22); border-color: rgba(129,140,248,0.6); color: #c7d2fe; }
  .p-exit { background: rgba(192,38,211,0.2); border-color: rgba(232,121,249,0.55); color: #f5d0fe; }
  .p-ssh { background: rgba(14,165,233,0.2); border-color: rgba(56,189,248,0.55); color: #bae6fd; }
</style>
</head>
<body>
  <div class="tile">
    <div class="top">
      <img src="/ext-icons/icon-128.png" alt="TsProxy" />
      <div>
        <h1>TsProxy</h1>
        <div class="sub">Tailscale &amp; Headscale for ChromeOS</div>
      </div>
    </div>
    <p class="desc">Multi-profile tailnet sharing, Combined routing, and built-in SSH relay — powered by a local Isolated Web App.</p>
    <div class="pills">
      <span class="pill p-ts">Tailnet</span>
      <span class="pill p-all">Combined</span>
      <span class="pill p-exit">Exit Node</span>
      <span class="pill p-ssh">SSH Relay</span>
    </div>
  </div>
</body>
</html>`;
}

// ---------- Static Server ----------
const MIME = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "application/javascript; charset=utf-8"],
  [".mjs", "application/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".map", "application/json; charset=utf-8"],
]);

function serveFile(res, filePath) {
  if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    res.writeHead(404);
    res.end("Not found");
    return;
  }
  res.writeHead(200, { "Content-Type": MIME.get(path.extname(filePath)) ?? "application/octet-stream" });
  fs.createReadStream(filePath).pipe(res);
}

const fixtures = makeFixtures();

const showcases = {
  status: renderBrowserShowcase({
    dark: false,
    badgeText: "TS",
    badgeColor: "#16a34a",
    modeIconPath: "/ext-icons/modes/tailnet-32.png",
    omniboxUrl: "nas-home.homelab.ts.net",
    scenario: "status",
    eyebrow: "Status & Peer Diagnostics",
    headline: "Your Tailnet in ChromeOS — No VPN App Needed",
    bullets: [
      ["Instant Tailnet Switching", "Route MagicDNS names, 100.x IPs, and subnet routes while public sites stay direct."],
      ["Direct UDP & Hybrid PQ WireGuard", "See live peer-to-peer sockets, PQ handshake badges, and one-click IP/hostname copy."],
      ["Built-In Corp Relay v4 SSH Proxy", "Connect ChromeOS Terminal and Secure Shell over your tailnet and subnet routes."],
    ],
    tags: ["MagicDNS", "Subnet Routes", "Direct UDP P2P", "PQ Ready"],
  }),
  sharing: renderBrowserShowcase({
    dark: false,
    badgeText: "ALL",
    badgeColor: "#6366f1",
    modeIconPath: "/ext-icons/modes/combined-32.png",
    omniboxUrl: "build-01.work.ts.net",
    scenario: "sharing",
    eyebrow: "Multi-Profile & Combined Mode",
    headline: "Share Engines Across Profiles & Combine Tailnets",
    bullets: [
      ["Single-Use 5-Minute Invite Keys", "Exchange expiring keys over an AES-256-GCM loopback WebSocket for read-only access."],
      ["Per-Client Labels & Revocation", "Monitor every connected Chrome profile and revoke individual clients instantaneously."],
      ["Combined Multi-Tailnet Routing", "Merge non-conflicting DNS suffixes and subnet routes across multiple IWAs at once."],
    ],
    tags: ["Multi-Profile", "Combined Mode", "Conflict Detection", "AES-256-GCM"],
  }),
  settings: renderBrowserShowcase({
    dark: true,
    badgeText: "EXIT",
    badgeColor: "#c026d3",
    modeIconPath: "/ext-icons/modes/exit_node-32.png",
    omniboxUrl: "chromeos-iwa.homelab.ts.net",
    scenario: "settings",
    eyebrow: "Settings, Headscale & Dark Mode",
    headline: "Fail-Closed Safety &amp; Control-Plane Choice",
    bullets: [
      ["Tailscale or Headscale", "Leave the control server blank for Tailscale, or point to any self-hosted Headscale URL."],
      ["Fail-Closed by Default", "Blocks targeted traffic if an engine disconnects unexpectedly, with one-click recovery."],
      ["SSH Relay & Preflight Checks", "Configure the local Corp Relay v4 port and verify proxy permissions before switching."],
    ],
    tags: ["Dark / Light / System", "Headscale", "Fail-Closed", "Corp Relay v4"],
  }),
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (url.pathname === "/ext/popup.html") {
    const scenario = url.searchParams.get("scenario") ?? "status";
    const state = fixtures[scenario] ?? fixtures.status;
    let html = fs.readFileSync(path.join(distCwsDir, "popup.html"), "utf-8");
    const mockScript = `<script>
(function(){
  const MOCK = ${JSON.stringify(state)};
  try { localStorage.setItem("tsproxy-theme", MOCK.theme || "light"); } catch {}
  document.documentElement.dataset.theme = MOCK.theme || "light";
  window.chrome = {
    runtime: {
      connect() {
        return {
          onMessage: { addListener() {}, removeListener() {} },
          onDisconnect: { addListener() {}, removeListener() {} },
          postMessage() {},
          disconnect() {}
        };
      },
      sendMessage(cmd) {
        if (cmd && cmd.type === "popup.getState") return Promise.resolve({ ok: true, data: MOCK });
        return Promise.resolve({ ok: true, data: {} });
      }
    },
    tabs: { create() { return Promise.resolve({}); } }
  };
})();
</script>`;
    html = html.replace(
      "<head>",
      `<head>\n${mockScript}\n<style>body{min-height:590px;max-height:590px;overflow:hidden}.app{height:590px}</style>`
    );
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
    return;
  }
  if (url.pathname.startsWith("/ext/")) {
    serveFile(res, path.join(distCwsDir, url.pathname.slice("/ext/".length)));
    return;
  }
  if (url.pathname.startsWith("/ext-icons/")) {
    serveFile(res, path.join(rootDir, "packages/extension/public/icons", url.pathname.slice("/ext-icons/".length)));
    return;
  }
  if (url.pathname.startsWith("/iwa-icons/")) {
    serveFile(res, path.join(rootDir, "packages/iwa/public/icons", url.pathname.slice("/iwa-icons/".length)));
    return;
  }
  if (url.pathname === "/showcase/iwa") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(renderIwaShowcase());
    return;
  }
  if (url.pathname.startsWith("/showcase/")) {
    const key = url.pathname.slice("/showcase/".length);
    if (showcases[key]) {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(showcases[key]);
      return;
    }
  }
  if (url.pathname === "/promo") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(renderPromoTile());
    return;
  }
  res.writeHead(404);
  res.end("Not found");
});

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

const require = createRequire(import.meta.url);
const { chromium } = require("playwright-core");

fs.mkdirSync(outDir, { recursive: true });
const browser = await chromium.launch({ headless: true });

try {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();

  const shotJobs = [
    { name: "screenshot-1-status.png", url: `${baseUrl}/showcase/status`, tabClick: null, bg: [226, 232, 240] },
    { name: "screenshot-2-sharing.png", url: `${baseUrl}/showcase/sharing`, tabClick: "Clients & Keys", bg: [226, 232, 240] },
    { name: "screenshot-3-settings.png", url: `${baseUrl}/showcase/settings`, tabClick: "Settings", bg: [11, 17, 32] },
    { name: "screenshot-4-iwa.png", url: `${baseUrl}/showcase/iwa`, tabClick: null, bg: [226, 232, 240] },
  ];

  for (const job of shotJobs) {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(job.url, { waitUntil: "networkidle" });
    if (job.tabClick) {
      const frame = page.frameLocator("#popup-frame");
      await frame.getByRole("button", { name: job.tabClick }).click();
    }
    await page.waitForTimeout(250);
    const rgbaBuf = await page.screenshot({ type: "png" });
    const rgbBuf = rgbaPngToRgbPng(rgbaBuf, job.bg);
    fs.writeFileSync(path.join(outDir, job.name), rgbBuf);
    console.log(`Generated ${path.join("assets/cws", job.name)} (1280x800 RGB)`);
  }

  await page.setViewportSize({ width: 440, height: 280 });
  await page.goto(`${baseUrl}/promo`, { waitUntil: "networkidle" });
  await page.waitForTimeout(150);
  const promoRgba = await page.screenshot({ type: "png" });
  fs.writeFileSync(path.join(outDir, "promo-small-440x280.png"), rgbaPngToRgbPng(promoRgba, [11, 17, 32]));
  console.log("Generated assets/cws/promo-small-440x280.png (440x280 RGB)");
} finally {
  await browser.close();
  server.close();
}
