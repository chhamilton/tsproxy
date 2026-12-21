import { EngineStatus } from "@tsproxy/shared";

export function resolveBackendState(input: {
  snapshotState?: EngineStatus["backendState"] | null;
  wasmError: string | null;
  socksBindError: string | null;
}): EngineStatus["backendState"] {
  if (input.wasmError) {
    return "Error";
  }
  if (input.socksBindError) {
    return "Error";
  }
  return input.snapshotState ?? "Starting";
}

export function combineErrorMessages(parts: Array<string | null | undefined>): string | null {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    if (!part) continue;
    if (!seen.has(part)) {
      seen.add(part);
      out.push(part);
    }
  }
  return out.length > 0 ? out.join(" | ") : null;
}

export async function retryPreferredPort<T>(
  attempts: number,
  delayMs: number,
  strictBind: () => Promise<T>,
  fallbackBind: () => Promise<T>
): Promise<T> {
  for (let i = 0; i < attempts; i++) {
    try {
      return await strictBind();
    } catch {
      if (i < attempts - 1) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  return fallbackBind();
}
