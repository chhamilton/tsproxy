import readline from "node:readline";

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
