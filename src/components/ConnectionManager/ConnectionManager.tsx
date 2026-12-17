import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { useSearchParams } from "react-router-dom";
import { invoke } from "@tauri-apps/api/core";
import { useNetworkData } from "../../hooks/useNetworkData";
import { useSettingsStore } from "../../store/settingsStore";
import GeoIPLocation from "../Dashboard/GeoIPLocation";
import DiagnosticFilterBar from "../DiagnosticFilterBar";
import { probeDescription, probeLimitations } from "../../utils/diagnostics";
import {
  isFilterEmpty,
  parseFilters,
  serializeFilters,
  type DiagnosticFilterSet,
} from "../../utils/diagnosticFilters";
import { matchesConnection } from "../../utils/connectionFilters";
import { resolveDomainIps } from "../../utils/hostResolver";

interface ConnectionInfo {
  pid: number;
  process_name: string;
  protocol: string;
  local_address: string;
  local_port: number;
  remote_address: string;
  remote_port: number;
  state: string;
}

const DISPLAY_LIMIT = 100;

interface DomainState {
  key: string;
  map: Record<string, string[]>;
  failed: Record<string, string>;
  resolving: boolean;
}

export default function ConnectionManager() {
  const [connections, setConnections] = useState<ConnectionInfo[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { settings } = useSettingsStore();

  // Filters handed over from the Emergency Kit (or any future deep link) live
  // in the URL so they survive refreshes and can be shared as a link.
  const [searchParams, setSearchParams] = useSearchParams();
  const filters = useMemo(() => parseFilters(searchParams), [searchParams]);
  const filterKey = serializeFilters(filters);
  const hasFilters = !isFilterEmpty(filters);

  const [domainState, setDomainState] = useState<DomainState>({
    key: "",
    map: {},
    failed: {},
    resolving: false,
  });

  // Domain criteria are explicit: they only trigger DNS resolution when the
  // user has actually applied a domain filter (never during passive polling).
  useEffect(() => {
    if (filters.domains.length === 0) {
      setDomainState({ key: filterKey, map: {}, failed: {}, resolving: false });
      return;
    }
    let cancelled = false;
    setDomainState({ key: filterKey, map: {}, failed: {}, resolving: true });
    void resolveDomainIps(filters.domains).then(({ map, failed }) => {
      if (!cancelled) setDomainState({ key: filterKey, map, failed, resolving: false });
    });
    return () => {
      cancelled = true;
    };
    // filterKey captures every domain change from the URL.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey]);

  const currentDomainState: DomainState =
    domainState.key === filterKey
      ? domainState
      : { key: filterKey, map: {}, failed: {}, resolving: filters.domains.length > 0 };

  // IP address info comes from the app-level shared poll (owned by App.tsx).
  const { ipInfo, loading: ipLoading, ipError, geoipQueried, lastCheckedAt, stale, hasRun } = useNetworkData();
  const geoOptions = { enabled: settings.show_geoip, loading: ipLoading, error: ipError, hasQueried: geoipQueried };

  // Guard against out-of-order responses: only apply the result of the most
  // recent request.
  const requestSeq = useRef(0);

  const fetchConnections = useCallback(async () => {
    const seq = ++requestSeq.current;
    try {
      setLoading(true);
      setError(null);
      const conns = await invoke<ConnectionInfo[]>("get_active_connections");
      if (seq !== requestSeq.current) return; // stale response
      // Keep the full snapshot so filters can find targets beyond the first
      // 100 rows; rendering is still capped by DISPLAY_LIMIT below.
      setTotalCount(conns.length);
      setConnections(conns);
    } catch (err) {
      if (seq !== requestSeq.current) return;
      // Tauri rejects invoke() with a string, NOT an Error instance — the old
      // `instanceof Error` check always fell through to the generic message.
      const errorMsg = typeof err === "string" ? err : String(err ?? "获取连接数据失败");
      console.error("Failed to fetch connection data:", err);
      setError(errorMsg);
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchConnections();

    // Auto-refresh honoring the user's refresh interval (min 3s for the
    // connection snapshot).
    const intervalMs = Math.max(3000, (settings.refresh_interval_secs || 5) * 1000);
    const interval = setInterval(fetchConnections, intervalMs);

    return () => clearInterval(interval);
  }, [fetchConnections, settings.refresh_interval_secs]);

  const filteredConnections = connections.filter((conn) =>
    matchesConnection(conn, filters, currentDomainState.map)
  );
  const visibleConnections = filteredConnections.slice(0, DISPLAY_LIMIT);

  const applyFilters = (next: DiagnosticFilterSet) => {
    const query = serializeFilters(next);
    setSearchParams(query ? new URLSearchParams(query) : {}, { replace: true });
  };

  return (
    <div className="p-6 space-y-6">
      <div className="mb-6">
        <h2 className="text-2xl font-bold text-gray-800 dark:text-gray-100">连接管理</h2>
        <p className="text-gray-500 dark:text-gray-400">管理活跃的网络连接</p>
      </div>

      {/* Error Banner */}
      {error && (
        <div className="bg-yellow-50 dark:bg-yellow-900/30 border border-yellow-200 dark:border-yellow-800 text-yellow-700 dark:text-yellow-300 px-4 py-3 rounded-lg flex items-center justify-between">
          <span>{error}</span>
          <button
            onClick={() => setError(null)}
            className="text-yellow-600 dark:text-yellow-400 hover:text-yellow-800 dark:hover:text-yellow-200 text-sm"
          >
            关闭
          </button>
        </div>
      )}

      {/* IP Address Information */}
      <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-4">
        <h3 className="text-sm font-medium text-gray-700 dark:text-gray-200 mb-3">IP地址信息</h3>

        <div className="space-y-3">
          <div className="space-y-1">
            <div className="flex items-start gap-3">
              <span className="text-blue-600 font-mono text-sm">探测 IPv4:</span>
              <span className="font-mono text-sm text-gray-800 dark:text-gray-200">{ipInfo?.ipv4 || (ipLoading ? "获取中…" : hasRun ? "未获取到" : "未检测")}</span>
            </div>
            <div className="flex items-start gap-3 pl-16">
              <span className="text-gray-500 dark:text-gray-400 text-sm">📍</span>
              <GeoIPLocation geoip={ipInfo?.ipv4_geoip} {...geoOptions} />
              <p className="text-xs text-gray-500">{lastCheckedAt ? `上次主动检测：${new Date(lastCheckedAt).toLocaleString()}` : "未进行主动检测"}{stale ? " · 设置已变更，请重新检测" : ""}</p>
            </div>
          </div>

          <div className="space-y-1">
            <div className="flex items-start gap-3">
              <span className="text-purple-600 font-mono text-sm">本地接口 IPv6:</span>
              <span className="font-mono text-sm text-gray-800 dark:text-gray-200">{ipInfo?.ipv6 || "未检测到"}</span>
            </div>
            <div className="flex items-start gap-3 pl-16">
              <span className="text-gray-500 dark:text-gray-400 text-sm">📍</span>
              <GeoIPLocation geoip={ipInfo?.ipv6_geoip} {...geoOptions} />
            </div>
          </div>
        </div>
        {ipInfo?.public_ipv4_probe && <p className="mt-2 text-xs text-gray-500 dark:text-gray-400 break-all">{probeDescription(ipInfo.public_ipv4_probe)}</p>}
        <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">IPv6 来自本地接口 {ipInfo?.ipv6_interface || "（未确定）"}，不代表实际出口。{probeLimitations}</p>
      </div>

      {/* Active Connections */}
      <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-4">
        <div className="flex justify-between items-center mb-4">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-medium text-gray-700 dark:text-gray-200">活跃连接</h3>
            <span className="text-green-600 text-sm">✅ 正常</span>
            <span className="text-gray-500 dark:text-gray-400 text-sm">
              ({totalCount}个{hasFilters ? `，匹配 ${filteredConnections.length} 个` : ""})
            </span>
            {filteredConnections.length > DISPLAY_LIMIT && (
              <span className="text-xs text-orange-600">显示前{DISPLAY_LIMIT}个</span>
            )}
          </div>
          <div className="flex gap-2">
            <button
              onClick={fetchConnections}
              className="px-3 py-1.5 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors"
              disabled={loading}
            >
              {loading ? "刷新中..." : "刷新"}
            </button>
          </div>
        </div>

        {hasFilters && (
          <div className="mb-3">
            <DiagnosticFilterBar
              filters={filters}
              onChange={applyFilters}
              extra={
                filters.domains.length > 0 ? (
                  <>
                    {currentDomainState.resolving && <span>正在通过系统 DNS 解析域名…</span>}
                    {!currentDomainState.resolving &&
                      filters.domains.map((domain) => {
                        const resolved = currentDomainState.map[domain];
                        const failure = currentDomainState.failed[domain];
                        if (resolved && resolved.length > 0) {
                          return (
                            <span key={domain} className="mr-3">
                              域名 {domain} → {resolved.join(", ")}
                            </span>
                          );
                        }
                        if (failure) {
                          return (
                            <span key={domain} className="mr-3 text-amber-600 dark:text-amber-400">
                              域名 {domain} 解析失败：{failure}
                            </span>
                          );
                        }
                        return null;
                      })}
                  </>
                ) : undefined
              }
              hint="多个条件满足任一即匹配；IP / PID 直接匹配连接，域名条件会先解析为 IP 再匹配。"
            />
          </div>
        )}

        <div className="space-y-2 h-[400px] overflow-y-auto">
          {visibleConnections.length === 0 ? (
            <div className="text-center text-gray-500 dark:text-gray-400 py-10">
              {hasFilters
                ? currentDomainState.resolving
                  ? "正在解析域名…"
                  : "没有符合筛选条件的连接"
                : "暂无活跃连接或权限不足"}
            </div>
          ) : (
            visibleConnections.map((conn, index) => (
              <div key={`${conn.pid}-${conn.remote_address}-${index}`} className="flex items-start gap-3 p-3 bg-gray-50 dark:bg-gray-700/50 rounded-lg">
                <div className="flex-1">
                  <div className="font-medium text-gray-800 dark:text-gray-100 text-sm">
                    {conn.process_name} ({conn.pid}) → <span className="font-mono">{conn.remote_address}:{conn.remote_port}</span>
                  </div>
                  <div className="text-xs text-gray-500 dark:text-gray-400 flex items-center gap-2 mt-1">
                    <span>{conn.protocol}</span>
                    <span>|</span>
                    <span>{conn.state}</span>
                    <span>|</span>
                    <span className="font-mono">{conn.local_address}:{conn.local_port}</span>
                  </div>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
