import { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { useSearchParams } from "react-router-dom";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { writeFile } from "@tauri-apps/plugin-fs";
import * as echarts from "echarts";
import { Activity, AlertTriangle, Download, Upload, BarChart3, PieChart, FileText, Plus, Trash2, Edit, X, Save } from "lucide-react";
import { useRealtimeTraffic } from "../../hooks/useTrafficData";
import { formatSpeed, formatBytes } from "../../utils/formatUtils";
import { createPollingController, settlePair } from "../../utils/polling";
import { alertStatusPresentation } from "../../utils/trafficAlerts";
import type { AlertStatus } from "../../utils/trafficAlerts";
import { formatAppSpeed as appSpeed, formatAppBytes as appBytes, trafficExportMetadata } from "../../utils/trafficPresentation";
import { useSettingsStore } from "../../store/settingsStore";
import HistoryTrendChart, { type TrafficHistory } from "./HistoryTrendChart";
import DiagnosticFilterBar from "../DiagnosticFilterBar";
import {
  isFilterEmpty,
  parseFilters,
  serializeFilters,
  type DiagnosticFilterSet,
} from "../../utils/diagnosticFilters";
import {
  matchesTrafficApp,
  matchingConnectionPids,
  type ConnectionForFilter,
} from "../../utils/connectionFilters";
import { resolveDomainIps } from "../../utils/hostResolver";

const NO_PIDS: number[] = [];

/** Local-time "YYYY-MM-DD HH:mm:ss" for export rows (no locale commas). */
function formatLocalTimestamp(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

type ExportPeriod = "day" | "week" | "month" | "all";

const EXPORT_PERIOD_LABELS: Record<ExportPeriod, string> = {
  day: "今日",
  week: "本周",
  month: "本月",
  all: "全部历史",
};

// ==================== Type Definitions ====================

interface AppTraffic {
  name: string;
  pid: number;
  download_bytes: number;
  upload_bytes: number;
  current_download_bps: number;
  current_upload_bps: number;
  traffic_available?: boolean;
  sample_seconds?: number | null;
}

interface CumulativeTraffic {
  total_download_bytes: number;
  total_upload_bytes: number;
  start_timestamp: number;
  end_timestamp: number;
  period: string;
}

interface TrafficAlert {
  id: string;
  name: string;
  alert_type: string;
  threshold_bytes: number;
  period: string;
  enabled: boolean;
  triggered: boolean;
  last_triggered: number | null;
}


type SortField = "name" | "download" | "upload" | "total" | "percent";
type SortOrder = "asc" | "desc";
type Period = "day" | "week" | "month";

const GB_BYTES = 1024 * 1024 * 1024;

/// Threshold editor: keeps the raw text the user types (so "0.", ".5" and
/// other in-progress inputs are not mangled by float↔byte round-tripping)
/// and only converts to integer bytes when the value is committed. The
/// backend stores threshold_bytes as u64, so fractional results must be
/// rounded before being sent.
function ThresholdInput({
  valueBytes,
  onChange,
  className,
}: {
  valueBytes: number;
  onChange: (bytes: number) => void;
  className?: string;
}) {
  const [text, setText] = useState<string>(() => (valueBytes / GB_BYTES).toFixed(2).replace(/\.?0+$/, ""));

  // Keep text in sync when a different alert is loaded into the editor.
  const lastValueRef = useRef(valueBytes);
  if (lastValueRef.current !== valueBytes) {
    lastValueRef.current = valueBytes;
    setText((valueBytes / GB_BYTES).toString());
  }

  const commit = (raw: string) => {
    const num = parseFloat(raw);
    if (isNaN(num) || num <= 0) {
      onChange(0);
      return;
    }
    onChange(Math.round(num * GB_BYTES));
  };

  return (
    <input
      type="text"
      inputMode="decimal"
      value={text}
      onChange={e => {
        setText(e.target.value);
        commit(e.target.value);
      }}
      onBlur={() => commit(text)}
      className={className || "w-full px-3 py-2 text-sm border border-gray-300 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"}
    />
  );
}

// ==================== Sub-Components ====================

// 1. 累计流量统计卡片
const CumulativeStatsCard = ({
  data,
  loading,
  error,
  period,
  onPeriodChange,
}: {
  data: CumulativeTraffic | null;
  loading: boolean;
  error: string | null;
  period: Period;
  onPeriodChange: (period: Period) => void;
}) => {
  const periods: { key: Period; label: string }[] = [
    { key: "day", label: "今日" },
    { key: "week", label: "本周" },
    { key: "month", label: "本月" },
  ];

  return (
    <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-4">
      <div className="flex items-center justify-between mb-3">
        <h3 className="text-sm font-medium text-gray-700 dark:text-gray-200">累计流量（路由接口统计）</h3>
        <div className="flex gap-1">
          {periods.map(p => (
            <button
              key={p.key}
              onClick={() => onPeriodChange(p.key)}
              className={`px-2 py-1 text-xs rounded transition-colors ${
                period === p.key
                  ? "bg-blue-50 dark:bg-blue-900/40 text-blue-600 dark:text-blue-300"
                  : "bg-gray-50 dark:bg-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-gray-600"
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>
      </div>
      {error ? (
        <p className="text-sm text-red-600 py-4">获取失败：{error}</p>
      ) : loading || !data || data.period !== period ? (
        <div className="animate-pulse h-16 bg-gray-100 dark:bg-gray-700 rounded" aria-label="加载累计流量"></div>
      ) : (
        <div className="grid grid-cols-3 gap-4">
          <div className="text-center">
            <div className="text-xs text-gray-500 dark:text-gray-400 mb-1">总流量</div>
            <div className="text-lg font-semibold text-gray-800 dark:text-gray-100">{formatBytes((data?.total_download_bytes || 0) + (data?.total_upload_bytes || 0))}</div>
          </div>
          <div className="text-center">
            <div className="flex items-center justify-center gap-1 text-xs text-green-600 mb-1">
              <Download size={12} />
              <span>下载</span>
            </div>
            <div className="text-sm font-medium text-gray-700 dark:text-gray-300">{formatBytes(data?.total_download_bytes || 0)}</div>
          </div>
          <div className="text-center">
            <div className="flex items-center justify-center gap-1 text-xs text-blue-600 mb-1">
              <Upload size={12} />
              <span>上传</span>
            </div>
            <div className="text-sm font-medium text-gray-700 dark:text-gray-300">{formatBytes(data?.total_upload_bytes || 0)}</div>
          </div>
        </div>
      )}
    </div>
  );
};

// 2. 流量告警组件
const TrafficAlertCard = ({
  alerts,
  alertStatuses,
  error,
  onManageAlerts,
}: {
  alerts: TrafficAlert[];
  alertStatuses: AlertStatus[];
  error: string | null;
  onManageAlerts: () => void;
}) => {
  const getStatus = (alertId: string) => alertStatuses.find(s => s.alert_id === alertId);

  return (
    <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-4">
      <div className="flex items-center justify-between mb-3">
        <h3 className="text-sm font-medium text-gray-700 dark:text-gray-200 flex items-center gap-2">
          <AlertTriangle size={16} className="text-amber-500" />
          流量告警
        </h3>
        <button
          onClick={onManageAlerts}
          className="text-xs text-blue-600 dark:text-blue-400 hover:text-blue-800 dark:hover:text-blue-300 hover:underline"
        >
          管理告警
        </button>
      </div>
      {error && <p className="mb-2 text-xs text-red-600">最近检测失败：{error}</p>}
      <div className="space-y-2">
        {alerts.filter(a => a.enabled).slice(0, 3).map(alert => {
          const status = getStatus(alert.id);
          const statusView = alertStatusPresentation(status);
          const percentage = statusView.percentage;
          const isWarning = percentage >= 80 && percentage < 100;
          const isCritical = percentage >= 100;

          return (
            <div key={alert.id} className="p-2 bg-gray-50 dark:bg-gray-700/50 rounded">
              <div className="flex justify-between items-center mb-1">
                <span className="text-xs font-medium text-gray-700 dark:text-gray-200">{alert.name}</span>
                <span className={`text-xs ${isCritical ? 'text-red-600' : isWarning ? 'text-amber-600' : 'text-gray-500 dark:text-gray-400'}`}>
                  {statusView.percentText}
                </span>
              </div>
              <div className="w-full h-1.5 bg-gray-200 dark:bg-gray-600 rounded-full overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all ${isCritical ? 'bg-red-500' : isWarning ? 'bg-amber-500' : 'bg-green-500'}`}
                  style={{ width: `${Math.min(percentage, 100)}%` }}
                />
              </div>
              <div className="flex justify-between mt-1 text-xs text-gray-400 dark:text-gray-500">
                <span>{statusView.currentText}</span>
                <span>/ {formatBytes(alert.threshold_bytes)}</span>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};

// 3. 应用排序组件表头
const AppTableHeader = ({ field, order, onSort }: { field: SortField | null, order: SortOrder, onSort: (field: SortField) => void }) => {
  const headers: { key: SortField; label: string; width?: string }[] = [
    { key: "name", label: "应用名称" },
    { key: "download", label: "下载", width: "100px" },
    { key: "upload", label: "上传", width: "100px" },
    { key: "total", label: "总计", width: "100px" },
    { key: "percent", label: "占比", width: "70px" },
  ];

  return (
    <div className="grid grid-cols-[2fr,100px,100px,100px,70px,80px] gap-2 px-4 py-2 bg-gray-50 dark:bg-gray-700/50 rounded-t-lg">
      {headers.map((header, idx) => (
        <button
          key={`${header.key}-${idx}`}
          onClick={() => onSort(header.key)}
          className={`text-xs font-medium text-left flex items-center gap-1 ${
            field === header.key ? "text-blue-600 dark:text-blue-400" : "text-gray-600 dark:text-gray-300 hover:text-gray-800 dark:hover:text-gray-100"
          }`}
          style={{ width: header.width }}
        >
          {header.label}
          {field === header.key && (
            <span className="text-xs">{order === "asc" ? "↑" : "↓"}</span>
          )}
        </button>
      ))}
      <div className="w-20"></div>
    </div>
  );
};

// 4. 应用占比饼图组件
const AppPieChart = ({ apps }: { apps: AppTraffic[] }) => {
  const chartRef = useRef<HTMLDivElement>(null);
  const chartInstance = useRef<echarts.ECharts | null>(null);
  const { settings } = useSettingsStore();
  const isDark = settings.dark_mode;

  const topApps = useMemo(() => {
    return apps
      .map(app => ({
        name: app.name,
        value: app.current_download_bps + app.current_upload_bps,
      }))
      .filter(app => app.value > 0)
      .sort((a, b) => b.value - a.value)
      .slice(0, 10);
  }, [apps]);

  // Initialize / re-init the chart whenever the theme or the container
  // changes. The container div is ALWAYS rendered (the empty state is an
  // overlay), so echarts.init never binds to a node that later unmounts.
  useEffect(() => {
    if (!chartRef.current) return;
    if (chartInstance.current) {
      chartInstance.current.dispose();
      chartInstance.current = null;
    }
    chartInstance.current = echarts.init(chartRef.current, isDark ? "dark" : undefined);

    const handleResize = () => chartInstance.current?.resize();
    window.addEventListener("resize", handleResize);
    return () => {
      window.removeEventListener("resize", handleResize);
      chartInstance.current?.dispose();
      chartInstance.current = null;
    };
  }, [isDark]);

  useEffect(() => {
    if (!chartInstance.current) return;
    if (topApps.length === 0) {
      chartInstance.current.clear();
      return;
    }

    const option: echarts.EChartsOption = {
      tooltip: {
        trigger: "item",
        formatter: "{a} <br/>{b}: {c} B/s ({d}%)",
      },
      legend: {
        orient: "vertical",
        right: 10,
        top: "center",
        textStyle: { fontSize: 11, color: isDark ? "#9ca3af" : "#6b7280" },
      },
      series: [
        {
          name: "流量占比",
          type: "pie",
          radius: ["40%", "70%"],
          center: ["35%", "50%"],
          avoidLabelOverlap: false,
          itemStyle: {
            borderRadius: 6,
            borderColor: isDark ? "#1f2937" : "#fff",
            borderWidth: 2,
          },
          label: {
            show: false,
          },
          data: topApps,
        },
      ],
    };

    chartInstance.current.setOption(option);
  }, [topApps, isDark]);

  return (
    <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-4">
      <h3 className="text-sm font-medium text-gray-700 dark:text-gray-200 mb-3 flex items-center gap-2">
        <PieChart size={16} />
        应用流量占比 (Top 10)
      </h3>
      <div className="relative" style={{ width: "100%", height: "250px" }}>
        <div ref={chartRef} style={{ width: "100%", height: "100%" }} />
        {topApps.length === 0 && (
          <div className="absolute inset-0 flex items-center justify-center text-gray-500 dark:text-gray-400 text-sm">
            {apps.some(app => app.traffic_available !== false) ? "采样区间内未观察到应用流量" : "没有可用的应用流量测量"}
          </div>
        )}
      </div>
    </div>
  );
};

// ==================== Main Component ====================

export default function TrafficMonitorEnhanced() {
  // State
  const [apps, setApps] = useState<AppTraffic[]>([]);
  const [appsError, setAppsError] = useState<string | null>(null);
  const [cumulative, setCumulative] = useState<CumulativeTraffic | null>(null);
  const [cumulativeError, setCumulativeError] = useState<string | null>(null);
  const [alerts, setAlerts] = useState<TrafficAlert[]>([]);
  const [alertStatuses, setAlertStatuses] = useState<AlertStatus[]>([]);
  const [alertsError, setAlertsError] = useState<string | null>(null);

  const [searchTerm, setSearchTerm] = useState("");
  // Diagnostic filter criteria arrive through URL query parameters
  // (ip / domain / pid) from the Emergency Kit.
  const [searchParams, setSearchParams] = useSearchParams();
  const filters = useMemo(() => parseFilters(searchParams), [searchParams]);
  const filterKey = serializeFilters(filters);
  const hasDiagnosticFilter = !isFilterEmpty(filters);
  const needsConnectionLookup = filters.ips.length > 0 || filters.domains.length > 0;
  const [connectionLookup, setConnectionLookup] = useState<{
    key: string;
    pids: number[];
    connectionCount: number;
    domainErrors: Record<string, string>;
    error: string | null;
  } | null>(null);
  const [lookupLoading, setLookupLoading] = useState(false);
  const [historyHours, setHistoryHours] = useState<number>(1);
  const [period, setPeriod] = useState<Period>("day");
  const [exportPeriod, setExportPeriod] = useState<ExportPeriod>("day");
  const [sortField, setSortField] = useState<SortField>("total");
  const [sortOrder, setSortOrder] = useState<SortOrder>("desc");
  const [showManageAlerts, setShowManageAlerts] = useState(false);
  const [editingAlert, setEditingAlert] = useState<TrafficAlert | null>(null);
  const [showAddAlertForm, setShowAddAlertForm] = useState(false);
  const [newAlert, setNewAlert] = useState<Partial<TrafficAlert>>({
    name: "",
    alert_type: "total",
    threshold_bytes: 10 * 1024 * 1024 * 1024, // 10 GB default
    period: "day",
    enabled: true,
  });

  const [loading, setLoading] = useState({
    apps: false,
    cumulative: false,
    alerts: false,
  });

  // Toast notification state (replaces window.alert)
  const [toast, setToast] = useState<{ message: string; type: "error" | "success" | "warning" } | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
  }, []);

  const showToast = useCallback((message: string, type: "error" | "success" | "warning" = "error") => {
    setToast({ message, type });
    if (toastTimer.current) clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), 4000);
  }, []);

  // Details modal state
  const [selectedApp, setSelectedApp] = useState<AppTraffic | null>(null);
  const [showDetailsModal, setShowDetailsModal] = useState(false);

  // Use shared traffic hook — single global 1s poll
  const { stats, error: trafficError, recordingError } = useRealtimeTraffic(1000);

  // Toast component
  const ToastComponent = () => {
    if (!toast) return null;
    const bgMap = { error: "bg-red-50 border-red-200 text-red-700", success: "bg-green-50 border-green-200 text-green-700", warning: "bg-amber-50 border-amber-200 text-amber-700" };
    return (
      <div className={`fixed top-4 right-4 z-[100] px-4 py-3 rounded-lg border shadow-lg ${bgMap[toast.type]} flex items-center gap-2 animate-[fadeIn_0.2s]`}>
        <span className="text-sm">{toast.message}</span>
        <button onClick={() => setToast(null)} className="ml-2 text-current opacity-50 hover:opacity-100">&times;</button>
      </div>
    );
  };

  // Independent request lanes: period changes only restart cumulative reads.
  const [appsPoller] = useState(() => createPollingController({
    fetch: () => invoke<AppTraffic[]>("get_app_traffic_ranking"),
    onValue: data => { setApps(data); setAppsError(null); },
    onError: error => { setApps([]); setAppsError(String(error)); },
    onLoading: value => setLoading(prev => ({ ...prev, apps: value })),
  }));
  const fetchApps = appsPoller.refresh;

  const [cumulativePoller] = useState(() => createPollingController({
    fetch: (requestedPeriod: Period) => invoke<CumulativeTraffic>("get_cumulative_traffic", { period: requestedPeriod }),
    onValue: data => { setCumulative(data); setCumulativeError(null); },
    onError: error => { setCumulative(null); setCumulativeError(String(error)); },
    onLoading: value => setLoading(prev => ({ ...prev, cumulative: value })),
  }));

  // Display polling is independent of notification preferences. Only the App
  // monitor emits notifications; this lane can safely refresh after edits.
  const [alertsPoller] = useState(() => createPollingController({
    fetch: () => settlePair(
      invoke<TrafficAlert[]>("get_traffic_alerts"),
      invoke<AlertStatus[]>("check_traffic_alerts", {}),
    ),
    onValue: ({ first: list, second: statuses }) => {
      if (list.status === "fulfilled") setAlerts(list.value);
      setAlertStatuses(statuses.status === "fulfilled" ? statuses.value : []);
      const failures = [list.status === "rejected" ? `告警列表：${String(list.reason)}` : null,
        statuses.status === "rejected" ? `阈值检测：${String(statuses.reason)}` : null].filter(Boolean);
      setAlertsError(failures.length > 0 ? failures.join("；") : null);
    },
    onError: error => { setAlertStatuses([]); setAlertsError(String(error)); },
    onLoading: value => setLoading(prev => ({ ...prev, alerts: value })),
  }));
  const fetchAlerts = alertsPoller.refresh;

  useEffect(() => {
    appsPoller.configure(undefined, 3000);
    return () => appsPoller.stop();
  }, [appsPoller]);

  useEffect(() => {
    setCumulative(null);
    setCumulativeError(null);
    cumulativePoller.configure(period, 10000);
    return () => cumulativePoller.stop();
  }, [cumulativePoller, period]);

  useEffect(() => {
    alertsPoller.configure(undefined, 5000);
    return () => alertsPoller.stop();
  }, [alertsPoller]);

  // Traffic rows are per-process: map IP / domain criteria to PIDs through the
  // current connection snapshot once per filter change (and only when asked).
  useEffect(() => {
    if (!needsConnectionLookup) {
      setConnectionLookup(null);
      setLookupLoading(false);
      return;
    }
    let cancelled = false;
    setLookupLoading(true);
    setConnectionLookup(null);
    void (async () => {
      let domainIps: Record<string, string[]> = {};
      let domainErrors: Record<string, string> = {};
      let pids: number[] = [];
      let connectionCount = 0;
      let error: string | null = null;
      try {
        if (filters.domains.length > 0) {
          const resolved = await resolveDomainIps(filters.domains);
          domainIps = resolved.map;
          domainErrors = resolved.failed;
        }
        const conns = await invoke<ConnectionForFilter[]>("get_active_connections");
        if (cancelled) return;
        connectionCount = conns.length;
        pids = matchingConnectionPids(
          conns,
          { ips: filters.ips, domains: filters.domains, pids: [] },
          domainIps
        );
      } catch (err) {
        error = String(err ?? "获取活动连接失败");
      }
      if (cancelled) return;
      setConnectionLookup({
        key: filterKey,
        pids,
        connectionCount,
        domainErrors,
        error,
      });
      setLookupLoading(false);
    })();
    return () => {
      cancelled = true;
    };
    // filterKey captures every ip/domain change from the URL.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey, needsConnectionLookup]);

  const currentLookup = connectionLookup && connectionLookup.key === filterKey ? connectionLookup : null;
  const lookupPending = needsConnectionLookup && (lookupLoading || !currentLookup);
  const derivedPids = currentLookup ? currentLookup.pids : NO_PIDS;

  // Filter and sort apps
  const filteredAndSortedApps = useMemo(() => {
    let result = apps.filter(app =>
      app.name.toLowerCase().includes(searchTerm.toLowerCase()) &&
      !lookupPending &&
      matchesTrafficApp(app, filters, derivedPids)
    );

    result.sort((a, b) => {
      let compareA = 0, compareB = 0;
      switch (sortField) {
        case "name":
          return sortOrder === "asc"
            ? a.name.localeCompare(b.name)
            : b.name.localeCompare(a.name);
        case "download":
          compareA = a.current_download_bps;
          compareB = b.current_download_bps;
          break;
        case "upload":
          compareA = a.current_upload_bps;
          compareB = b.current_upload_bps;
          break;
        case "total":
          compareA = a.current_download_bps + a.current_upload_bps;
          compareB = b.current_download_bps + b.current_upload_bps;
          break;
        case "percent":
          // Share is proportional to the current rate total (same baseline
          // across rows), so sorting by the rate total is equivalent — but it
          // keeps the 占比 and 总计 headers as two distinct sortable keys.
          compareA = a.current_download_bps + a.current_upload_bps;
          compareB = b.current_download_bps + b.current_upload_bps;
          break;
      }
      return sortOrder === "asc" ? compareA - compareB : compareB - compareA;
    });

    return result;
  }, [apps, searchTerm, sortField, sortOrder, filters, lookupPending, derivedPids]);

  // Calculate totals
  const totals = useMemo(() => {
    return filteredAndSortedApps.reduce((acc, app) => ({
      download: acc.download + app.current_download_bps,
      upload: acc.upload + app.current_upload_bps,
      total: acc.total + app.current_download_bps + app.current_upload_bps,
      cumulativeDownload: acc.cumulativeDownload + app.download_bytes,
      cumulativeUpload: acc.cumulativeUpload + app.upload_bytes,
    }), {
      download: 0,
      upload: 0,
      total: 0,
      cumulativeDownload: 0,
      cumulativeUpload: 0,
    });
  }, [filteredAndSortedApps]);

  const hasAppMeasurements = filteredAndSortedApps.some(app => app.traffic_available !== false);

  // Get app percentage of total
  const getAppPercentage = useCallback((app: AppTraffic) => {
    if (totals.total === 0) return 0;
    return ((app.current_download_bps + app.current_upload_bps) / totals.total * 100);
  }, [totals.total]);

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortOrder(sortOrder === "asc" ? "desc" : "asc");
    } else {
      setSortField(field);
      setSortOrder("desc");
    }
  };

  const exportData = async (format: "csv" | "json") => {
    const timestamp = new Date().toISOString();
    const data = filteredAndSortedApps.map(app => ({
      name: app.name,
      pid: app.pid,
      traffic_available: app.traffic_available !== false,
      sample_seconds: app.sample_seconds ?? null,
      download_bps: Math.round(app.current_download_bps),
      upload_bps: Math.round(app.current_upload_bps),
      total_bps: Math.round(app.current_download_bps + app.current_upload_bps),
      cumulative_download_bytes: app.download_bytes,
      cumulative_upload_bytes: app.upload_bytes,
      cumulative_total_bytes: app.download_bytes + app.upload_bytes,
      download_speed: appSpeed(app, app.current_download_bps),
      upload_speed: appSpeed(app, app.current_upload_bps),
      total_speed: appSpeed(app, app.current_download_bps + app.current_upload_bps),
      cumulative_download: appBytes(app, app.download_bytes),
      cumulative_upload: appBytes(app, app.upload_bytes),
      cumulative_total: appBytes(app, app.download_bytes + app.upload_bytes),
      percentage: parseFloat(getAppPercentage(app).toFixed(2)),
    }));

    // Raw OS counters have a different baseline from the selected export
    // period. Missing counters must stay unavailable rather than become 0.
    let rxBytes: number | null = null;
    let txBytes: number | null = null;
    try {
      const counters = await invoke<[number, number]>("get_interface_counters");
      rxBytes = counters[0];
      txBytes = counters[1];
    } catch {
      // Preserve null: process samples cannot replace interface counters.
    }

    // Derive OS-level totals from interface counters.
    const osTotalDownload = rxBytes;
    const osTotalUpload = txBytes;
    const osTotalBytes = rxBytes !== null && txBytes !== null ? rxBytes + txBytes : null;

    // History samples for the user-selected export range. Optional: the
    // export still succeeds (snapshot-only) if the backend history is
    // unavailable.
    let history: TrafficHistory | null = null;
    try {
      history = await invoke<TrafficHistory>("get_export_traffic_history", {
        period: exportPeriod,
      });
    } catch (err) {
      console.warn("History samples unavailable for export:", err);
    }
    const rangeLabel = EXPORT_PERIOD_LABELS[exportPeriod];

    try {
      if (format === "json") {
        const exportPayload = {
          timestamp,
          period,
          metadata: trafficExportMetadata(hasAppMeasurements),
          exported_range: {
            period: exportPeriod,
            label: rangeLabel,
            start_timestamp: history?.start_timestamp ?? null,
            end_timestamp: history?.end_timestamp ?? null,
            point_count: history?.data.length ?? 0,
          },
          // Sampled series behind the selected range; every point carries
          // its own timestamp.
          history: history?.data ?? [],
          summary: {
            total_apps: filteredAndSortedApps.length,
            total_download_bps: Math.round(totals.download),
            total_upload_bps: Math.round(totals.upload),
            total_bps: Math.round(totals.total),
            total_download_bytes: totals.cumulativeDownload,
            total_upload_bytes: totals.cumulativeUpload,
            total_bytes: totals.cumulativeDownload + totals.cumulativeUpload,
            // OS-level interface counters — always populated when the
            // active interface is readable, even if nettop returns no
            // per-process data.
            os_download_bytes: osTotalDownload,
            os_upload_bytes: osTotalUpload,
            os_total_bytes: osTotalBytes,
          },
          apps: data,
        };
        const content = JSON.stringify(exportPayload, null, 2);
        const fileName = `traffic_export_${timestamp.replace(/[:.]/g, '-')}.json`;

        const filePath = await save({
          defaultPath: fileName,
          filters: [{ name: "JSON", extensions: ["json"] }],
        });
        if (filePath) {
          const encoder = new TextEncoder();
          await writeFile(filePath, encoder.encode(content));
          showToast("导出成功", "success");
        }
      } else {
        const header = [
          "应用名称", "PID", "实时下载(B/s)", "实时上传(B/s)", "实时总计(B/s)",
          "下载速度", "上传速度", "总速度", "采样区间下载(字节)", "采样区间上传(字节)",
          "采样区间总计(字节)", "采样区间下载", "采样区间上传", "采样区间总计", "占比(%)", "数据可用", "采样区间(秒)",
        ];

        const rows = data.map(row => [
          `"${row.name.replace(/"/g, '""')}"`,
          row.pid, row.traffic_available ? row.download_bps : "未提供", row.traffic_available ? row.upload_bps : "未提供", row.traffic_available ? row.total_bps : "未提供",
          `"${row.download_speed}"`, `"${row.upload_speed}"`, `"${row.total_speed}"`,
          row.traffic_available ? row.cumulative_download_bytes : "未提供", row.traffic_available ? row.cumulative_upload_bytes : "未提供", row.traffic_available ? row.cumulative_total_bytes : "未提供",
          `"${row.cumulative_download}"`, `"${row.cumulative_upload}"`, `"${row.cumulative_total}"`,
          row.traffic_available ? row.percentage : "未提供", row.traffic_available ? "是" : "否", row.sample_seconds ?? "未提供",
        ]);

        const csvContent = "﻿" +
          header.join(",") + "\n" +
          rows.map(row => row.join(",")).join("\n") +
          "\n\n# 汇总\n" +
          `导出时间,${timestamp}\n统计周期,${period}\n` +
          `应用数量,${filteredAndSortedApps.length}\n` +
          `总实时下载,${hasAppMeasurements ? formatSpeed(totals.download) : "未提供"}\n` +
          `总实时上传,${hasAppMeasurements ? formatSpeed(totals.upload) : "未提供"}\n` +
          `总实时速度,${hasAppMeasurements ? formatSpeed(totals.total) : "未提供"}\n` +
          `采样区间下载合计,${hasAppMeasurements ? formatBytes(totals.cumulativeDownload) : "未提供"}\n` +
          `采样区间上传合计,${hasAppMeasurements ? formatBytes(totals.cumulativeUpload) : "未提供"}\n` +
          `采样区间流量合计,${hasAppMeasurements ? formatBytes(totals.cumulativeDownload + totals.cumulativeUpload) : "未提供"}\n` +
          "应用统计说明,最近nettop采样区间约1秒的数据；不支持的平台或未成功采样的进程标未提供\n" +
          `路由接口原始下载计数器字节,${osTotalDownload ?? "未提供"}\n` +
          `路由接口原始上传计数器字节,${osTotalUpload ?? "未提供"}\n` +
          `路由接口原始计数器总字节,${osTotalBytes ?? "未提供"}\n` +
          "接口统计说明,原始计数器不代表所选导出周期累计\n" +
          `\n# 历史采样（${rangeLabel}，共 ${history?.data.length ?? 0} 点）\n` +
          "时间,下载(B/s),上传(B/s)\n" +
          (history?.data ?? [])
            .map(p => `${formatLocalTimestamp(p.timestamp)},${Math.round(p.download_bps)},${Math.round(p.upload_bps)}`)
            .join("\n") +
          (history && history.data.length > 0 ? "\n" : "");

        const fileName = `traffic_export_${timestamp.replace(/[:.]/g, '-')}.csv`;
        const filePath = await save({
          defaultPath: fileName,
          filters: [{ name: "CSV", extensions: ["csv"] }],
        });
        if (filePath) {
          const encoder = new TextEncoder();
          await writeFile(filePath, encoder.encode(csvContent));
          showToast("导出成功", "success");
        }
      }
    } catch (err) {
      console.error("Export failed:", err);
      showToast(`导出失败: ${err}`, "error");
    }
  };

  const handleManageAlerts = () => {
    setShowManageAlerts(!showManageAlerts);
  };

  // Alert management functions
  const handleAddAlert = async () => {
    if (!newAlert.name || newAlert.name.trim() === "") {
      showToast("请输入告警名称", "warning");
      return;
    }
    if (!newAlert.threshold_bytes || newAlert.threshold_bytes <= 0) {
      showToast("请输入有效的阈值", "warning");
      return;
    }

    const alertData: TrafficAlert = {
      id: `custom_${Date.now()}`,
      name: newAlert.name.trim(),
      alert_type: newAlert.alert_type || "total",
      threshold_bytes: newAlert.threshold_bytes,
      period: newAlert.period || "day",
      enabled: newAlert.enabled ?? true,
      triggered: false,
      last_triggered: null,
    };

    try {
      await invoke("add_traffic_alert", { alert: alertData });
      await fetchAlerts();
      setShowAddAlertForm(false);
      setNewAlert({
        name: "",
        alert_type: "total",
        threshold_bytes: 10 * 1024 * 1024 * 1024,
        period: "day",
        enabled: true,
      });
      showToast("告警添加成功", "success");
    } catch (error) {
      showToast(`添加告警失败: ${error}`, "error");
    }
  };

  const handleDeleteAlert = async (alertId: string) => {
    // Use a simple confirmation approach without window.confirm
    // In a production app this would be a modal dialog
    try {
      await invoke("delete_traffic_alert", { alertId });
      await fetchAlerts();
      showToast("告警已删除", "success");
    } catch (error) {
      showToast(`删除告警失败: ${error}`, "error");
    }
  };

  const handleEditAlert = (alert: TrafficAlert) => {
    setEditingAlert({ ...alert });
  };

  const handleSaveEdit = async () => {
    if (!editingAlert) return;

    try {
      await invoke("update_traffic_alert", { alert: editingAlert });
      await fetchAlerts();
      setEditingAlert(null);
      showToast("告警已更新", "success");
    } catch (error) {
      showToast(`保存告警失败: ${error}`, "error");
    }
  };

  const handleCancelEdit = () => {
    setEditingAlert(null);
  };

  const handleShowDetails = (app: AppTraffic) => {
    setSelectedApp(app);
    setShowDetailsModal(true);
  };

  const applyFilters = (next: DiagnosticFilterSet) => {
    const query = serializeFilters(next);
    setSearchParams(query ? new URLSearchParams(query) : {}, { replace: true });
  };

  const diagnosticFilterStatus = (() => {
    if (!needsConnectionLookup) return null;
    if (lookupPending) return <span>正在根据 IP / 域名匹配活动连接…</span>;
    if (currentLookup?.error) {
      return <span className="text-amber-600 dark:text-amber-400">获取活动连接失败：{currentLookup.error}</span>;
    }
    const parts: string[] = [
      `活动连接 ${currentLookup?.connectionCount ?? 0} 条，匹配进程 ${derivedPids.length} 个`,
    ];
    for (const [domain, failure] of Object.entries(currentLookup?.domainErrors ?? {})) {
      parts.push(`域名 ${domain} 解析失败：${failure}`);
    }
    if ((currentLookup?.connectionCount ?? 0) === 0) {
      parts.push("未读取到活动连接（可能权限不足）");
    } else if (derivedPids.length === 0) {
      parts.push("当前没有连接匹配该 IP / 域名");
    }
    return <span>{parts.join("；")}</span>;
  })();

  return (
    <div className="p-6 space-y-6">
      <ToastComponent />

      {/* Header */}
      <div className="flex justify-between items-center">
        <div>
          <h2 className="text-2xl font-bold text-gray-800 dark:text-gray-100">流量监控</h2>
          <p className="text-gray-500 dark:text-gray-400">实时流量统计与应用排行</p>
        </div>
        <div className="flex gap-2">
          <select
            value={exportPeriod}
            onChange={(e) => setExportPeriod(e.target.value as ExportPeriod)}
            title="导出的历史采样时间范围"
            className="px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 bg-white dark:bg-gray-800 rounded-lg transition-colors"
          >
            {(Object.keys(EXPORT_PERIOD_LABELS) as ExportPeriod[]).map((p) => (
              <option key={p} value={p}>
                范围：{EXPORT_PERIOD_LABELS[p]}
              </option>
            ))}
          </select>
          <button
            onClick={() => exportData("csv")}
            className="flex items-center gap-1 px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
          >
            <FileText size={16} />
            CSV
          </button>
          <button
            onClick={() => exportData("json")}
            className="flex items-center gap-1 px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 rounded-lg hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors"
          >
            <BarChart3 size={16} />
            JSON
          </button>
        </div>
      </div>

      {/* Real-time Stats */}
      <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700 p-4">
        <div className="flex items-center gap-2 mb-3">
          <Activity size={16} className="text-blue-500" />
          <h3 className="text-sm font-medium text-gray-700 dark:text-gray-200">实时流量（路由接口统计）</h3>
        </div>
        <div className="flex gap-8">
          <div className="flex items-center gap-3">
            <div className="w-3 h-3 bg-green-500 rounded-full animate-pulse"></div>
            <span className="text-gray-600 dark:text-gray-400">下载:</span>
            <span className="font-mono text-lg font-semibold text-gray-800 dark:text-gray-100">
              {stats ? formatSpeed(stats.download_bps) : "-"}
            </span>
          </div>
          <div className="flex items-center gap-3">
            <div className="w-3 h-3 bg-blue-500 rounded-full animate-pulse"></div>
            <span className="text-gray-600 dark:text-gray-400">上传:</span>
            <span className="font-mono text-lg font-semibold text-gray-800 dark:text-gray-100">
              {stats ? formatSpeed(stats.upload_bps) : "-"}
            </span>
          </div>
        </div>
      </div>

      {(trafficError || recordingError) && <p className="text-sm text-red-600">{trafficError ? `实时流量采集失败：${trafficError}` : ""}{recordingError ? ` 历史记录失败：${recordingError}` : ""}</p>}
      <p className="text-xs text-gray-500 dark:text-gray-400">累计流量仅包含应用成功采集的区间，不包含未采集或离线期间的流量。</p>

      {/* Cards Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <CumulativeStatsCard
          data={cumulative}
          loading={loading.cumulative}
          error={cumulativeError}
          period={period}
          onPeriodChange={setPeriod}
        />
        <TrafficAlertCard
          alerts={alerts}
          alertStatuses={alertStatuses}
          error={alertsError}
          onManageAlerts={handleManageAlerts}
        />
      </div>

      {/* Charts Row */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <AppPieChart apps={apps} />
        <HistoryTrendChart hours={historyHours} onHoursChange={setHistoryHours} />
      </div>

      <p className="text-xs text-gray-500 dark:text-gray-400">应用流量仅表示最近一次 nettop 采样区间（约 1 秒）；Windows/Linux 或未成功采样的进程不提供流量值，不能视为流量为零。</p>
      {appsError && <p className="text-sm text-red-600">应用流量获取失败：{appsError}</p>}

      {/* App Ranking Table */}
      <div className="bg-white dark:bg-gray-800 rounded-lg border border-gray-200 dark:border-gray-700">
        <div className="p-4 border-b border-gray-200 dark:border-gray-700">
          <div className="flex justify-between items-center">
            <h3 className="text-sm font-medium text-gray-700 dark:text-gray-200">应用进程列表 ({filteredAndSortedApps.length})</h3>
            <div className="flex gap-2">
              <input
                type="text"
                placeholder="搜索应用..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value.slice(0, 100))}
                className="px-3 py-1.5 text-sm border border-gray-300 dark:border-gray-600 dark:bg-gray-700 dark:text-gray-200 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
              <button
                onClick={fetchApps}
                className="px-3 py-1.5 text-sm bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors"
              >
                刷新
              </button>
            </div>
          </div>
        </div>

        {hasDiagnosticFilter && (
          <div className="px-4 pt-3">
            <DiagnosticFilterBar
              filters={filters}
              onChange={applyFilters}
              extra={diagnosticFilterStatus}
              hint="流量按进程统计：IP / 域名条件会通过当前活动连接映射到进程（PID），与 PID 条件共同筛选（满足任一即匹配）。"
            />
          </div>
        )}

        <AppTableHeader field={sortField} order={sortOrder} onSort={handleSort} />

        {/* Virtual Scrolled List (simplified) */}
        <div className="max-h-[500px] overflow-y-auto">
          {filteredAndSortedApps.length === 0 ? (
            <div className="text-center text-gray-500 dark:text-gray-400 py-10">
              {hasDiagnosticFilter
                ? lookupPending
                  ? "正在匹配活动连接…"
                  : "没有符合筛选条件的进程"
                : "未找到进程"}
            </div>
          ) : (
            <>
              {filteredAndSortedApps.map((app, index) => {
                const percentage = getAppPercentage(app);
                return (
                  <div key={`${app.pid}-${index}`} className="grid grid-cols-[2fr,100px,100px,100px,70px,80px] gap-2 px-4 py-3 border-b border-gray-100 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-700/50 transition-colors items-center">
                    <div className="flex items-center gap-3 overflow-hidden">
                      <span className="text-gray-500 dark:text-gray-400 font-medium w-6 text-sm flex-shrink-0">{index + 1}</span>
                      <div className="truncate">
                        <div className="font-medium text-gray-800 dark:text-gray-100 text-sm truncate">{app.name}</div>
                        <div className="text-xs text-gray-400 dark:text-gray-500">PID: {app.pid}</div>
                      </div>
                    </div>
                    <div className="text-sm">
                      <div className="font-mono text-green-600">{appSpeed(app, app.current_download_bps)}</div>
                    </div>
                    <div className="text-sm">
                      <div className="font-mono text-blue-600">{appSpeed(app, app.current_upload_bps)}</div>
                    </div>
                    <div className="text-sm">
                      <div className="font-mono text-gray-700 dark:text-gray-300">{appSpeed(app, app.current_download_bps + app.current_upload_bps)}</div>
                    </div>
                    <div className="text-sm">
                      <div className="font-mono text-gray-600 dark:text-gray-400">{app.traffic_available === false ? "未提供" : `${percentage.toFixed(1)}%`}</div>
                      <div className="w-full h-1 bg-gray-200 dark:bg-gray-600 rounded-full mt-1 overflow-hidden">
                        <div
                          className="h-full bg-blue-500 rounded-full"
                          style={{ width: `${Math.min(percentage, 100)}%` }}
                        />
                      </div>
                    </div>
                    <div>
                      <button
                        onClick={() => handleShowDetails(app)}
                        className="px-2 py-1 text-xs border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 rounded hover:bg-blue-50 dark:hover:bg-blue-900/30 hover:text-blue-600 hover:border-blue-300 transition-colors"
                      >
                        详情
                      </button>
                    </div>
                  </div>
                );
              })}

              {/* Summary Total Row */}
              <div className="grid grid-cols-[2fr,100px,100px,100px,70px,80px] gap-2 px-4 py-3 bg-gray-100 dark:bg-gray-700/50 border-t-2 border-gray-300 dark:border-gray-600 items-center font-medium">
                <div className="flex items-center gap-3">
                  <span className="text-gray-700 dark:text-gray-200 font-bold w-6 text-sm flex-shrink-0">Σ</span>
                  <div className="text-gray-800 dark:text-gray-100 text-sm">总计</div>
                </div>
                <div className="text-sm">
                  <div className="font-mono text-green-700">{hasAppMeasurements ? formatSpeed(totals.download) : "未提供"}</div>
                </div>
                <div className="text-sm">
                  <div className="font-mono text-blue-700">{hasAppMeasurements ? formatSpeed(totals.upload) : "未提供"}</div>
                </div>
                <div className="text-sm">
                  <div className="font-mono text-gray-900 dark:text-gray-100">{hasAppMeasurements ? formatSpeed(totals.total) : "未提供"}</div>
                </div>
                <div className="text-sm">
                  <div className="font-mono text-gray-700 dark:text-gray-300">{hasAppMeasurements && totals.total > 0 ? "100%" : "—"}</div>
                  <div className="w-full h-1 bg-gray-300 dark:bg-gray-600 rounded-full mt-1 overflow-hidden">
                    <div className="h-full bg-gray-600 dark:bg-gray-400 rounded-full" style={{ width: hasAppMeasurements && totals.total > 0 ? "100%" : "0%" }} />
                  </div>
                </div>
                <div></div>
              </div>
            </>
          )}
        </div>
      </div>

      {/* App Details Modal */}
      {showDetailsModal && selectedApp && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-3xl w-full mx-4 max-h-[90vh] overflow-y-auto">
            <div className="p-4 border-b border-gray-200 dark:border-gray-700 flex justify-between items-center sticky top-0 bg-white dark:bg-gray-800 z-10">
              <h3 className="text-lg font-semibold text-gray-800 dark:text-gray-100 flex items-center gap-2">
                <Activity size={20} className="text-blue-500" />
                应用流量详情
              </h3>
              <button
                onClick={() => setShowDetailsModal(false)}
                className="text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200"
              >
                <X size={24} />
              </button>
            </div>

            <div className="p-6 space-y-6">
              {/* App Info */}
              <div className="flex items-center gap-4 pb-4 border-b dark:border-gray-700">
                <div className="w-16 h-16 bg-gradient-to-br from-blue-500 to-purple-600 rounded-xl flex items-center justify-center text-white text-2xl font-bold">
                  {selectedApp.name.charAt(0).toUpperCase()}
                </div>
                <div className="flex-1">
                  <h4 className="text-xl font-bold text-gray-800 dark:text-gray-100">{selectedApp.name}</h4>
                  <p className="text-sm text-gray-500 dark:text-gray-400">PID: {selectedApp.pid} · 采样区间：{selectedApp.sample_seconds ? `${selectedApp.sample_seconds.toFixed(2)} 秒` : "未提供"}</p>
                </div>
                <div className="text-right">
                  <div className="text-sm text-gray-500 dark:text-gray-400">占比</div>
                  <div className="text-lg font-bold text-blue-600">{selectedApp.traffic_available === false ? "未提供" : `${getAppPercentage(selectedApp).toFixed(2)}%`}</div>
                </div>
              </div>

              {/* Real-time Stats */}
              <div className="grid grid-cols-2 gap-4">
                <div className="bg-green-50 dark:bg-green-900/30 rounded-lg p-4">
                  <div className="flex items-center gap-2 mb-2">
                    <Download size={16} className="text-green-600" />
                    <span className="text-sm font-medium text-gray-700 dark:text-gray-200">实时下载</span>
                  </div>
                  <div className="text-2xl font-bold text-green-600 font-mono">
                    {appSpeed(selectedApp, selectedApp.current_download_bps)}
                  </div>
                  <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                    采样区间: {appBytes(selectedApp, selectedApp.download_bytes)}
                  </div>
                </div>
                <div className="bg-blue-50 dark:bg-blue-900/30 rounded-lg p-4">
                  <div className="flex items-center gap-2 mb-2">
                    <Upload size={16} className="text-blue-600" />
                    <span className="text-sm font-medium text-gray-700 dark:text-gray-200">实时上传</span>
                  </div>
                  <div className="text-2xl font-bold text-blue-600 font-mono">
                    {appSpeed(selectedApp, selectedApp.current_upload_bps)}
                  </div>
                  <div className="text-xs text-gray-500 dark:text-gray-400 mt-1">
                    采样区间: {appBytes(selectedApp, selectedApp.upload_bytes)}
                  </div>
                </div>
              </div>

              {/* Total Stats */}
              <div className="bg-gray-50 dark:bg-gray-700/50 rounded-lg p-4">
                <div className="flex justify-between items-center mb-2">
                  <span className="text-sm font-medium text-gray-700 dark:text-gray-200">采样区间平均速率</span>
                  <span className="text-xl font-bold text-gray-800 dark:text-gray-100 font-mono">
                    {appSpeed(selectedApp, selectedApp.current_download_bps + selectedApp.current_upload_bps)}
                  </span>
                </div>
                <div className="flex justify-between text-sm text-gray-600 dark:text-gray-300">
                  <span>采样区间下载: {appBytes(selectedApp, selectedApp.download_bytes)}</span>
                  <span>采样区间上传: {appBytes(selectedApp, selectedApp.upload_bytes)}</span>
                </div>
                <div className="flex justify-between text-sm text-gray-600 dark:text-gray-300 mt-1">
                  <span>采样区间总计: {appBytes(selectedApp, selectedApp.download_bytes + selectedApp.upload_bytes)}</span>
                </div>
              </div>
            </div>

            <div className="p-4 border-t border-gray-200 dark:border-gray-700 bg-gray-50 dark:bg-gray-700/50 sticky bottom-0">
              <button
                onClick={() => setShowDetailsModal(false)}
                className="w-full py-2 bg-gray-600 text-white rounded-lg hover:bg-gray-700 transition-colors"
              >
                关闭
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Manage Alerts Modal */}
      {showManageAlerts && (
        <div className="fixed inset-0 bg-black/50 flex items-center justify-center z-50">
          <div className="bg-white dark:bg-gray-800 rounded-lg shadow-xl max-w-2xl w-full mx-4 max-h-[85vh] overflow-y-auto">
            <div className="p-4 border-b border-gray-200 dark:border-gray-700 flex justify-between items-center sticky top-0 bg-white dark:bg-gray-800 z-10">
              <h3 className="text-lg font-semibold text-gray-800 dark:text-gray-100 flex items-center gap-2">
                <AlertTriangle size={20} className="text-amber-500" />
                流量告警管理
              </h3>
              <button
                onClick={() => {
                  setShowManageAlerts(false);
                  setShowAddAlertForm(false);
                  setEditingAlert(null);
                }}
                className="text-gray-500 dark:text-gray-400 hover:text-gray-700 dark:hover:text-gray-200"
              >
                <X size={24} />
              </button>
            </div>

            {/* Add Alert Form */}
            {showAddAlertForm ? (
              <div className="p-4 border-b border-gray-200 bg-blue-50 dark:bg-blue-950/30">
                <h4 className="text-sm font-medium text-gray-700 dark:text-gray-200 mb-3">添加新告警</h4>
                <div className="space-y-3">
                  <div>
                    <label className="block text-xs text-gray-600 dark:text-gray-300 mb-1">告警名称</label>
                    <input
                      type="text"
                      value={newAlert.name || ""}
                      onChange={(e) => setNewAlert({ ...newAlert, name: e.target.value })}
                      placeholder="例如: 周末流量告警"
                      className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs text-gray-600 dark:text-gray-300 mb-1">告警类型</label>
                      <select
                        value={newAlert.alert_type}
                        onChange={(e) => setNewAlert({ ...newAlert, alert_type: e.target.value })}
                        className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                      >
                        <option value="download">下载流量</option>
                        <option value="upload">上传流量</option>
                        <option value="total">总流量</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs text-gray-600 dark:text-gray-300 mb-1">统计周期</label>
                      <select
                        value={newAlert.period}
                        onChange={(e) => setNewAlert({ ...newAlert, period: e.target.value })}
                        className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                      >
                        <option value="day">每日</option>
                        <option value="week">每周</option>
                        <option value="month">每月</option>
                      </select>
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs text-gray-600 dark:text-gray-300 mb-1">阈值 (GB)</label>
                    <ThresholdInput
                      valueBytes={newAlert.threshold_bytes || 0}
                      onChange={(bytes) => setNewAlert({ ...newAlert, threshold_bytes: bytes })}
                    />
                  </div>
                  <div className="flex gap-2">
                    <button
                      onClick={handleAddAlert}
                      disabled={!newAlert.name?.trim() || !newAlert.threshold_bytes}
                      className="flex-1 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors text-sm flex items-center justify-center gap-1 disabled:opacity-50"
                    >
                      <Plus size={16} />
                      添加告警
                    </button>
                    <button
                      onClick={() => setShowAddAlertForm(false)}
                      className="px-4 py-2 border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors text-sm"
                    >
                      取消
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="p-4 border-b border-gray-200 dark:border-gray-700">
                <button
                  onClick={() => setShowAddAlertForm(true)}
                  className="w-full py-2 border-2 border-dashed border-gray-300 rounded-lg hover:border-blue-500 hover:bg-blue-50 transition-colors text-gray-600 hover:text-blue-600 flex items-center justify-center gap-2"
                >
                  <Plus size={18} />
                  添加自定义告警
                </button>
              </div>
            )}

            {/* Alerts List */}
            <div className="p-4 space-y-3">
              {alerts.length === 0 ? (
                <div className="text-center text-gray-500 py-8">
                  <AlertTriangle size={32} className="mx-auto mb-2 text-gray-300" />
                  <p>暂无告警规则</p>
                  <p className="text-sm">点击上方按钮添加自定义告警</p>
                </div>
              ) : (
                alerts.map(alert => {
                  const status = alertStatuses.find(s => s.alert_id === alert.id);
                  const statusView = alertStatusPresentation(status);
                  const percentage = statusView.percentage;
                  const isEditing = editingAlert?.id === alert.id;

                  return (
                    <div key={alert.id} className={`p-4 border rounded-lg ${isEditing ? "border-blue-500 bg-blue-50 dark:bg-blue-950/30" : "border-gray-200 dark:border-gray-700"}`}>
                      {isEditing ? (
                        // Edit Mode
                        <div className="space-y-3">
                          <div>
                            <label className="block text-xs text-gray-600 dark:text-gray-300 mb-1">告警名称</label>
                            <input
                              type="text"
                              value={editingAlert.name}
                              onChange={(e) => setEditingAlert({ ...editingAlert, name: e.target.value })}
                              className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                            />
                          </div>
                          <div className="grid grid-cols-2 gap-3">
                            <div>
                              <label className="block text-xs text-gray-600 dark:text-gray-300 mb-1">告警类型</label>
                              <select
                                value={editingAlert.alert_type}
                                onChange={(e) => setEditingAlert({ ...editingAlert, alert_type: e.target.value })}
                                className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                              >
                                <option value="download">下载流量</option>
                                <option value="upload">上传流量</option>
                                <option value="total">总流量</option>
                              </select>
                            </div>
                            <div>
                              <label className="block text-xs text-gray-600 dark:text-gray-300 mb-1">统计周期</label>
                              <select
                                value={editingAlert.period}
                                onChange={(e) => setEditingAlert({ ...editingAlert, period: e.target.value })}
                                className="w-full px-3 py-2 text-sm border border-gray-300 dark:border-gray-600 dark:bg-gray-800 dark:text-gray-100 rounded-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
                              >
                                <option value="day">每日</option>
                                <option value="week">每周</option>
                                <option value="month">每月</option>
                              </select>
                            </div>
                          </div>
                          <div>
                            <label className="block text-xs text-gray-600 dark:text-gray-300 mb-1">阈值 (GB)</label>
                            <ThresholdInput
                              key={editingAlert.id}
                              valueBytes={editingAlert.threshold_bytes || 0}
                              onChange={(bytes) => setEditingAlert({ ...editingAlert, threshold_bytes: bytes })}
                            />
                          </div>
                          <div className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={editingAlert.enabled}
                              onChange={(e) => setEditingAlert({ ...editingAlert, enabled: e.target.checked })}
                              className="w-4 h-4 text-blue-600 rounded"
                            />
                            <span className="text-sm text-gray-600 dark:text-gray-300">启用此告警</span>
                          </div>
                          <div className="flex gap-2">
                            <button
                              onClick={handleSaveEdit}
                              className="flex-1 py-2 bg-blue-600 text-white rounded-lg hover:bg-blue-700 transition-colors text-sm flex items-center justify-center gap-1"
                            >
                              <Save size={16} />
                              保存
                            </button>
                            <button
                              onClick={handleCancelEdit}
                              className="px-4 py-2 border border-gray-300 rounded-lg hover:bg-gray-50 transition-colors text-sm"
                            >
                              取消
                            </button>
                          </div>
                        </div>
                      ) : (
                        // View Mode
                        <>
                          <div className="flex justify-between items-start mb-2">
                            <div className="flex-1">
                              <div className="flex items-center gap-2">
                                <span className="font-medium text-gray-800 dark:text-gray-100">{alert.name}</span>
                                {!alert.enabled && (
                                  <span className="px-2 py-0.5 text-xs bg-gray-200 text-gray-600 rounded">已禁用</span>
                                )}
                                {alert.id.startsWith("custom_") && (
                                  <span className="px-2 py-0.5 text-xs bg-blue-100 text-blue-600 rounded">自定义</span>
                                )}
                              </div>
                              <div className="text-xs text-gray-500 mt-1">
                                {alert.alert_type === "download" ? "下载" : alert.alert_type === "upload" ? "上传" : "总流量"} ·
                                {alert.period === "day" ? "每日" : alert.period === "week" ? "每周" : "每月"}
                              </div>
                            </div>
                            <div className="flex gap-1">
                              <button
                                onClick={() => handleEditAlert(alert)}
                                className="p-1.5 text-gray-500 hover:text-blue-600 hover:bg-blue-50 rounded transition-colors"
                                title="编辑"
                              >
                                <Edit size={16} />
                              </button>
                              {alert.id.startsWith("custom_") && (
                                <button
                                  onClick={() => handleDeleteAlert(alert.id)}
                                  className="p-1.5 text-gray-500 hover:text-red-600 hover:bg-red-50 rounded transition-colors"
                                  title="删除"
                                >
                                  <Trash2 size={16} />
                                </button>
                              )}
                              <label className="flex items-center gap-1.5 cursor-pointer p-1.5 hover:bg-gray-100 rounded transition-colors">
                                <input
                                  type="checkbox"
                                  checked={alert.enabled}
                                  onChange={(e) => {
                                    const updated = { ...alert, enabled: e.target.checked };
                                    invoke("update_traffic_alert", { alert: updated })
                                      .then(() => fetchAlerts())
                                      .catch(console.error);
                                  }}
                                  className="w-4 h-4 text-blue-600 rounded"
                                />
                                <span className="text-xs text-gray-600 dark:text-gray-300">启用</span>
                              </label>
                            </div>
                          </div>

                          {/* Progress Bar */}
                          <div className="mb-2">
                            <div className="flex justify-between text-xs text-gray-500 dark:text-gray-400 mb-1">
                              <span>当前: {statusView.currentText}</span>
                              <span>阈值: {formatBytes(alert.threshold_bytes)}</span>
                            </div>
                            <div className="flex items-center gap-2">
                              <div className="flex-1 h-2 bg-gray-200 rounded-full overflow-hidden">
                                <div
                                  className={`h-full rounded-full transition-all ${
                                    percentage >= 100 ? "bg-red-500" : percentage >= 80 ? "bg-amber-500" : "bg-green-500"
                                  }`}
                                  style={{ width: `${Math.min(percentage, 100)}%` }}
                                />
                              </div>
                              <span className={`text-sm font-medium min-w-[45px] text-right ${
                                !statusView.available ? "text-gray-500" : percentage >= 100 ? "text-red-600" : percentage >= 80 ? "text-amber-600" : "text-green-600"
                              }`}>
                                {statusView.percentText}
                              </span>
                            </div>
                          </div>

                          {/* Alert Status */}
                          {percentage >= 100 && alert.enabled && (
                            <div className="flex items-center gap-1 text-red-600 text-xs bg-red-50 px-2 py-1 rounded">
                              <AlertTriangle size={12} />
                              已触发告警
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  );
                })
              )}
            </div>

            {/* Footer */}
            <div className="p-4 border-t border-gray-200 bg-gray-50 sticky bottom-0">
              <button
                onClick={() => {
                  setShowManageAlerts(false);
                  setShowAddAlertForm(false);
                  setEditingAlert(null);
                }}
                className="w-full py-2 bg-gray-600 text-white rounded-lg hover:bg-gray-700 transition-colors"
              >
                完成
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
