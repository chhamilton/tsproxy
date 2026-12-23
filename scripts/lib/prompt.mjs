import fs from "node:fs";
import readline from "node:readline";

export async function readPemWithPassphrase(
  keyPath,
  { envVar, label = keyPath, explicitPassphrase }
) {
  if (!fs.existsSync(keyPath)) {
    throw new Error(`Missing ${label} at ${keyPath}.`);
  }
  const pem = fs.readFileSync(keyPath, "utf-8");
  let passphrase = explicitPassphrase ?? process.env[envVar];
  if (passphrase === undefined && pem.includes("ENCRYPTED")) {
    if (process.stdin.isTTY) {
      passphrase = await promptMuted(`Enter passphrase for ${keyPath}: `);
    } else {
      throw new Error(
        `Signing key ${keyPath} is encrypted; set ${envVar} or run interactively.`
      );
    }
  }
  return { pem, passphrase };
}

export function promptMuted(promptText) {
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
