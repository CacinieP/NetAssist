import { invoke } from "@tauri-apps/api/core";

export interface DomainResolution {
  map: Record<string, string[]>;
  failed: Record<string, string>;
}

function describeError(err: unknown): string {
  if (typeof err === "string") return err;
  if (err instanceof Error) return err.message;
  return String(err ?? "域名解析失败");
}

/**
 * Resolve domain filter criteria to IPs. This runs only after an explicit user
 * action (clicking a diagnosis filter link), never as background polling.
 */
export async function resolveDomainIps(domains: string[]): Promise<DomainResolution> {
  const unique = [...new Set(domains)].slice(0, 10);
  const map: Record<string, string[]> = {};
  const failed: Record<string, string> = {};

  await Promise.all(
    unique.map(async (domain) => {
      try {
        const ips = await invoke<string[]>("resolve_host_ips", { host: domain });
        if (Array.isArray(ips) && ips.length > 0) map[domain] = ips;
        else failed[domain] = "未返回地址";
      } catch (err) {
        failed[domain] = describeError(err);
      }
    })
  );

  return { map, failed };
}
