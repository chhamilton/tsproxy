export async function writeClipboardText(val: string): Promise<void> {
  let clipboardErr: unknown = null;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(val);
      return;
    } catch (err) {
      clipboardErr = err;
    }
  }
  const textarea = document.createElement("textarea");
  textarea.value = val;
  textarea.setAttribute("readonly", "");
  textarea.style.position = "fixed";
  textarea.style.top = "-9999px";
  textarea.style.left = "-9999px";
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } finally {
    document.body.removeChild(textarea);
  }
  if (!ok) {
    throw clipboardErr instanceof Error ? clipboardErr : new Error("Clipboard copy failed");
  }
}

export async function openOrCopyChromeUrl(
  url: string,
  label: string,
  onNotice: (msg: string) => void,
  onError: (err: string) => void
): Promise<void> {
  try {
    await chrome.tabs.create({ url });
  } catch {
    try {
      await writeClipboardText(url);
      onNotice(`Copied ${label}`);
    } catch (err) {
      onError((err as Error).message);
    }
  }
}
