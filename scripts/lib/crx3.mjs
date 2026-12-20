import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const CRX3_MAGIC = Buffer.from("Cr24", "ascii");
const CRX3_SIGNATURE_CONTEXT = Buffer.from("CRX3 SignedData\x00", "utf-8"); // 16 bytes
const CRX3_VERSION = 3;

function encodeVarint(value) {
  let n = BigInt(value);
  if (n < 0n) {
    throw new Error(`Cannot varint-encode negative value: ${value}`);
  }
  const out = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n > 0n) b |= 0x80;
    out.push(b);
  } while (n > 0n);
  return Buffer.from(out);
}

function decodeVarint(buf, offset) {
  let result = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const b = BigInt(buf[pos++]);
    result |= (b & 0x7fn) << shift;
    if ((b & 0x80n) === 0n) {
      return { value: Number(result), nextOffset: pos };
    }
    shift += 7n;
    if (shift > 63n) {
      throw new Error("Protobuf varint overflow");
    }
  }
  throw new Error("Truncated protobuf varint");
}

function encodeLengthDelimited(fieldNumber, payload) {
  const tag = encodeVarint((fieldNumber << 3) | 2);
  const len = encodeVarint(payload.length);
  return Buffer.concat([tag, len, payload]);
}

function parseLengthDelimitedFields(buf) {
  const fields = new Map();
  let pos = 0;
  while (pos < buf.length) {
    const tagRes = decodeVarint(buf, pos);
    pos = tagRes.nextOffset;
    const fieldNumber = tagRes.value >>> 3;
    const wireType = tagRes.value & 0x07;
    if (wireType === 2) {
      const lenRes = decodeVarint(buf, pos);
      pos = lenRes.nextOffset;
      const end = pos + lenRes.value;
      if (end > buf.length) {
        throw new Error(`Truncated length-delimited protobuf field ${fieldNumber}`);
      }
      const list = fields.get(fieldNumber) ?? [];
      list.push(buf.subarray(pos, end));
      fields.set(fieldNumber, list);
      pos = end;
    } else if (wireType === 0) {
      pos = decodeVarint(buf, pos).nextOffset;
    } else if (wireType === 1) {
      pos += 8;
    } else if (wireType === 5) {
      pos += 4;
    } else {
      throw new Error(`Unsupported protobuf wire type ${wireType} for field ${fieldNumber}`);
    }
    if (pos > buf.length) {
      throw new Error("Protobuf field exceeds buffer length");
    }
  }
  return fields;
}

function promptMuted(promptText) {
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });
    const origWrite = rl._writeToOutput.bind(rl);
    let muted = false;
    rl._writeToOutput = (str) => {
      if (muted) {
        if (str === "\n" || str === "\r\n" || str === "\r") {
          origWrite(str);
        }
        return;
      }
      origWrite(str);
    };
    rl.question(promptText, (answer) => {
      rl.close();
      resolve(answer);
    });
    muted = true;
    rl.on("SIGINT", () => {
      rl.close();
      reject(new Error("Passphrase prompt aborted"));
    });
  });
}

export async function readRsaPrivateKey(keyPath, explicitPassphrase) {
  if (!fs.existsSync(keyPath)) {
    throw new Error(`Missing CRX3 RSA signing key at ${keyPath}.`);
  }
  const pem = fs.readFileSync(keyPath, "utf-8");
  let passphrase = explicitPassphrase ?? process.env.CRX_SIGNING_KEY_PASSPHRASE;
  if (passphrase === undefined && pem.includes("ENCRYPTED")) {
    if (process.stdin.isTTY) {
      passphrase = await promptMuted(`Enter passphrase for ${keyPath}: `);
    } else {
      throw new Error(
        `Signing key ${keyPath} is encrypted; set CRX_SIGNING_KEY_PASSPHRASE or run interactively.`
      );
    }
  }

  const privateKey = crypto.createPrivateKey({
    key: pem,
    format: "pem",
    passphrase,
  });
  if (privateKey.asymmetricKeyType !== "rsa") {
    throw new Error(`Expected RSA private key at ${keyPath}, got ${privateKey.asymmetricKeyType}.`);
  }
  const pubObj = crypto.createPublicKey(privateKey);
  const publicKeyDer = pubObj.export({ type: "spki", format: "der" });
  const publicKeyPem = pubObj.export({ type: "spki", format: "pem" }).toString();
  const crxId = crypto.createHash("sha256").update(publicKeyDer).digest().subarray(0, 16);
  return {
    privateKey,
    publicKeyDer,
    publicKeyPem,
    crxId,
    crxIdHex: crxId.toString("hex"),
  };
}

export function packCrx3Bytes(zipBytes, privateKey) {
  const zipBuf = Buffer.isBuffer(zipBytes) ? zipBytes : Buffer.from(zipBytes);
  if (zipBuf.length < 4 || zipBuf[0] !== 0x50 || zipBuf[1] !== 0x4b) {
    throw new Error("Input archive does not start with ZIP magic bytes (PK)");
  }

  const keyObj =
    privateKey instanceof crypto.KeyObject ? privateKey : crypto.createPrivateKey(privateKey);
  if (keyObj.asymmetricKeyType !== "rsa") {
    throw new Error(`CRX3 RSA signer requires an RSA key, got ${keyObj.asymmetricKeyType}`);
  }

  const publicKeyDer = crypto.createPublicKey(keyObj).export({ type: "spki", format: "der" });
  const crxId = crypto.createHash("sha256").update(publicKeyDer).digest().subarray(0, 16);
  const signedHeaderData = encodeLengthDelimited(1, crxId); // SignedData { crx_id = 1 }

  const signedHeaderSize = Buffer.alloc(4);
  signedHeaderSize.writeUInt32LE(signedHeaderData.length, 0);

  // Matches Chromium components/crx_file/crx_creator.cc (RSA_PKCS1_SHA256)
  const signer = crypto.createSign("RSA-SHA256");
  signer.update(CRX3_SIGNATURE_CONTEXT);
  signer.update(signedHeaderSize);
  signer.update(signedHeaderData);
  signer.update(zipBuf);
  const signature = signer.sign(keyObj);

  const proof = Buffer.concat([
    encodeLengthDelimited(1, publicKeyDer), // AsymmetricKeyProof.public_key
    encodeLengthDelimited(2, signature), // AsymmetricKeyProof.signature
  ]);
  const header = Buffer.concat([
    encodeLengthDelimited(2, proof), // CrxFileHeader.sha256_with_rsa
    encodeLengthDelimited(10000, signedHeaderData), // CrxFileHeader.signed_header_data
  ]);

  const preamble = Buffer.alloc(12);
  CRX3_MAGIC.copy(preamble, 0);
  preamble.writeUInt32LE(CRX3_VERSION, 4);
  preamble.writeUInt32LE(header.length, 8);

  return Buffer.concat([preamble, header, zipBuf]);
}

export function verifyCrx3Bytes(crxBytes, expectedPublicKeyPem) {
  const buf = Buffer.isBuffer(crxBytes) ? crxBytes : Buffer.from(crxBytes);
  if (buf.length < 12) {
    throw new Error("CRX3 file is truncated (< 12 bytes)");
  }
  if (!buf.subarray(0, 4).equals(CRX3_MAGIC)) {
    throw new Error("Invalid CRX3 magic header (expected Cr24)");
  }
  const version = buf.readUInt32LE(4);
  if (version !== CRX3_VERSION) {
    throw new Error(`Unsupported CRX format version ${version} (expected 3)`);
  }
  const headerLen = buf.readUInt32LE(8);
  const archiveStart = 12 + headerLen;
  if (headerLen === 0 || archiveStart > buf.length) {
    throw new Error("CRX3 header length is invalid or out of bounds");
  }

  const headerBuf = buf.subarray(12, archiveStart);
  const zipBuf = buf.subarray(archiveStart);
  if (
    zipBuf.length < 4 ||
    zipBuf[0] !== 0x50 ||
    zipBuf[1] !== 0x4b ||
    zipBuf[2] !== 0x03 ||
    zipBuf[3] !== 0x04
  ) {
    throw new Error("Embedded CRX3 payload does not start with ZIP local file header (PK\\x03\\x04)");
  }

  const headerFields = parseLengthDelimitedFields(headerBuf);
  const signedHeaderList = headerFields.get(10000);
  if (!signedHeaderList || signedHeaderList.length !== 1) {
    throw new Error("CRX3 header missing unique signed_header_data (field 10000)");
  }
  const signedHeaderData = signedHeaderList[0];
  const signedDataFields = parseLengthDelimitedFields(signedHeaderData);
  const crxIdList = signedDataFields.get(1);
  if (!crxIdList || crxIdList.length !== 1 || crxIdList[0].length !== 16) {
    throw new Error("CRX3 signed_header_data missing 16-byte crx_id (field 1)");
  }
  const crxId = crxIdList[0];

  const rsaProofs = headerFields.get(2) ?? [];
  if (rsaProofs.length === 0) {
    throw new Error("CRX3 header contains no sha256_with_rsa proofs (field 2)");
  }

  const signedHeaderSize = Buffer.alloc(4);
  signedHeaderSize.writeUInt32LE(signedHeaderData.length, 0);

  let expectedDer = null;
  if (expectedPublicKeyPem) {
    expectedDer = crypto.createPublicKey(expectedPublicKeyPem).export({
      type: "spki",
      format: "der",
    });
  }

  let matchedKey = null;
  for (const proofBytes of rsaProofs) {
    const pf = parseLengthDelimitedFields(proofBytes);
    const pubDer = pf.get(1)?.[0];
    const sig = pf.get(2)?.[0];
    if (!pubDer || !sig) continue;

    const derivedId = crypto.createHash("sha256").update(pubDer).digest().subarray(0, 16);
    if (!derivedId.equals(crxId)) continue;

    const pubObj = crypto.createPublicKey({ key: pubDer, format: "der", type: "spki" });
    const verifier = crypto.createVerify("RSA-SHA256");
    verifier.update(CRX3_SIGNATURE_CONTEXT);
    verifier.update(signedHeaderSize);
    verifier.update(signedHeaderData);
    verifier.update(zipBuf);
    if (!verifier.verify(pubObj, sig)) {
      throw new Error("CRX3 RSA_PKCS1_SHA256 signature verification failed");
    }

    if (expectedDer && !Buffer.from(pubDer).equals(Buffer.from(expectedDer))) {
      throw new Error("CRX3 signing public key does not match expected public key");
    }

    matchedKey = pubObj.export({ type: "spki", format: "pem" }).toString();
    break;
  }

  if (!matchedKey) {
    throw new Error("No CRX3 sha256_with_rsa proof matches signed_header_data.crx_id");
  }

  return {
    crxIdHex: Buffer.from(crxId).toString("hex"),
    publicKeyPem: matchedKey,
    zipByteLength: zipBuf.length,
    headerByteLength: headerBuf.length,
  };
}

export async function signZipToCrx3({ zipPath, outputPath, keyPath, passphrase }) {
  const { privateKey, publicKeyPem } = await readRsaPrivateKey(keyPath, passphrase);
  const zipBytes = fs.readFileSync(zipPath);
  const crxBytes = packCrx3Bytes(zipBytes, privateKey);

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, crxBytes);

  const verified = verifyCrx3Bytes(fs.readFileSync(outputPath), publicKeyPem);
  const sha256 = crypto.createHash("sha256").update(crxBytes).digest("hex");
  return {
    outputPath,
    byteLength: crxBytes.byteLength,
    sha256,
    crxIdHex: verified.crxIdHex,
    publicKeyPem: verified.publicKeyPem,
  };
}
