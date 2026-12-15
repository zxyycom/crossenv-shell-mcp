import { z } from "zod/v4";
import { shellEnvironmentDescription, shellIdentifier, type ShellEnvironment } from "./catalog.ts";
import { fileLimits } from "./files/contract.ts";

export const shellTimeoutMs = 600_000;
export const shellCommandLimit = 8192;
export const projectShellServerInfo = { name: "project-shell", version: "3.0.0" };
export const projectShellToolNames = ["shell", "transfer_file", "wait_transfer", "cancel_transfer"] as const;
const waitSeconds = z.number().int().min(0).max(120).optional().describe("Wait budget in seconds, 0–120; default 5. Zero returns immediately; positive waits until terminal or budget expires.");
export const transferIdSchema = z.string().uuid();
export const waitTransferSchema = z.object({ transfer_id: transferIdSchema, wait_seconds: waitSeconds });
export const cancelTransferSchema = z.object({ transfer_id: transferIdSchema });
export function fileToolSchema(catalog: readonly ShellEnvironment[], hostTargetId?: string) {
  const filePath = z.string().min(1).refine((value) => Buffer.byteLength(value, "utf8") <= fileLimits.pathBytes && !/[\x00-\x1f\x7f]/.test(value), "路径须为不含控制字符的绝对路径，最多 4096 UTF-8 字节");
  const styles = catalog.map((route) => `${route.environment}: ${route.shell === "bash" ? "POSIX" : "Windows"}`).join("; ");
  const endpoint = z.object({ targetId: z.enum([...new Set([...(hostTargetId ? [hostTargetId] : []), ...catalog.map(({ environment }) => environment)])]).describe(`Canonical target ID. Host is ${hostTargetId ?? "unavailable"} (Windows); exactly one endpoint must be host. Target path styles: ${styles}.`), path: filePath.describe("Literal absolute path on this endpoint; parent must exist; no links or overwrite.") });
  return z.object({ source: endpoint, destination: endpoint, wait_seconds: waitSeconds });
}
export const fileToolDescription = "Transfer one ordinary file (up to 100 MiB) between the host and a different registered target, exactly one host endpoint. Requires authorization for exact paths. SHA-256 and no-overwrite publication; bytes stay out of model context. Wait budget 0–120 seconds, default 5. If running, wait_transfer using the ID, never restart. ETAs estimate bytes only; terminal receipt confirms publication and cleanup.";

type ShellTargets = {
  catalog: readonly ShellEnvironment[];
  hostTargetId: string;
};

function shellPair(route: ShellEnvironment, hostTargetId: string) {
  return {
    targetId: route.environment,
    shell: shellIdentifier(route),
    ...(route.environment === hostTargetId ? { allowLocal: true as const } : {}),
  };
}

export function shellToolSchema({ catalog, hostTargetId }: ShellTargets) {
  if (!catalog.length) throw new Error("Shell catalog 不能为空");
  const command = z.string()
    .refine((value) => {
      const length = Array.from(value).length;
      return length > 0 && length <= shellCommandLimit && !value.includes("\0");
    }, `command 必须包含 1 至 ${shellCommandLimit} 个 Unicode 字符且不含 NUL`)
    .describe(`UTF-8 command source, 1–${shellCommandLimit} Unicode characters without NUL.`)
    .meta({ minLength: 1, maxLength: shellCommandLimit });
  const localHint = `Use the agent's built-in shell for ${hostTargetId}. Only set allowLocal: true for an explicitly authorized host call.`;
  const branches = catalog.map((route) => {
    const { targetId, shell, allowLocal } = shellPair(route, hostTargetId);
    const input = z.object({
      targetId: z.literal(targetId).describe(`${route.displayName}; shell ${shell}`),
      shell: z.literal(shell).describe("Required fixed interpreter product and major.minor for this target."),
      command,
    });
    return allowLocal
      ? input.extend({ allowLocal: z.literal(allowLocal, { error: localHint }).describe(localHint) })
      : input;
  });
  return z.discriminatedUnion("targetId", branches as [typeof branches[number], ...typeof branches]);
}
export function shellToolDescription({ catalog, hostTargetId }: ShellTargets): string {
  return `Run a cross-environment command. Use the agent's built-in shell for its current environment. Host: ${hostTargetId}. `
    + "No TTY or additional stdin. Commands can change target state; stdout and stderr are returned verbatim. "
    + `Supported pairs: ${shellEnvironmentDescription(catalog)}`;
}
export function shellToolsConfiguration({ catalog, hostTargetId }: ShellTargets) {
  return {
    transport: "stdio",
    runtime: "node",
    tools: [
      {
        name: "shell",
        parameters: ["targetId", "shell", "command", "allowLocal"],
        environments: catalog.map((route) => shellPair(route, hostTargetId)),
        commandLimit: shellCommandLimit,
        timeoutMs: shellTimeoutMs,
      },
      {
        name: "transfer_file",
        parameters: ["source", "destination", "wait_seconds"],
        byteLimit: fileLimits.bytes,
        timeoutMs: fileLimits.totalMs,
      },
      { name: "wait_transfer", parameters: ["transfer_id", "wait_seconds"], waitSeconds: 120 },
      { name: "cancel_transfer", parameters: ["transfer_id"] },
    ],
  };
}
