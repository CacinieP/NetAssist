import type { ReactNode } from "react";
import { X } from "lucide-react";
import type { DiagnosticFilterSet, FilterKind } from "../utils/diagnosticFilters";
import { removeFilterValue } from "../utils/diagnosticFilters";

interface DiagnosticFilterBarProps {
  filters: DiagnosticFilterSet;
  onChange: (next: DiagnosticFilterSet) => void;
  /** Page-specific resolution status, e.g. "域名解析失败：…". */
  extra?: ReactNode;
  /** Short explanation of how IP/domain conditions are applied on this page. */
  hint?: ReactNode;
}

const KIND_LABELS: Record<FilterKind, string> = {
  ip: "IP",
  domain: "域名",
  pid: "PID",
};

export default function DiagnosticFilterBar({ filters, onChange, extra, hint }: DiagnosticFilterBarProps) {
  const chips: Array<{ kind: FilterKind; value: string | number }> = [
    ...filters.ips.map((value) => ({ kind: "ip" as const, value })),
    ...filters.domains.map((value) => ({ kind: "domain" as const, value })),
    ...filters.pids.map((value) => ({ kind: "pid" as const, value })),
  ];

  return (
    <div className="p-2.5 bg-blue-50 dark:bg-blue-900/20 border border-blue-200 dark:border-blue-800 rounded-lg text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-blue-700 dark:text-blue-300 font-medium">筛选条件</span>
        {chips.map(({ kind, value }) => (
          <span
            key={`${kind}-${value}`}
            className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-full bg-white dark:bg-gray-800 border border-blue-200 dark:border-blue-700 text-xs text-gray-700 dark:text-gray-200 font-mono"
          >
            <span className="font-sans text-blue-600 dark:text-blue-300">{KIND_LABELS[kind]}</span>
            <span className="max-w-[220px] truncate" title={String(value)}>
              {String(value)}
            </span>
            <button
              type="button"
              aria-label={`移除筛选条件 ${KIND_LABELS[kind]} ${value}`}
              title="移除该条件"
              onClick={() => onChange(removeFilterValue(filters, kind, value))}
              className="p-0.5 rounded-full hover:bg-blue-100 dark:hover:bg-gray-700 text-gray-500 dark:text-gray-400"
            >
              <X className="w-3 h-3" />
            </button>
          </span>
        ))}
        <button
          type="button"
          onClick={() => onChange({ ips: [], domains: [], pids: [] })}
          className="ml-auto text-xs text-blue-600 dark:text-blue-300 hover:underline"
        >
          清除筛选
        </button>
      </div>
      {extra && <div className="mt-1.5 text-xs text-gray-600 dark:text-gray-300">{extra}</div>}
      {hint && <div className="mt-1 text-xs text-gray-500 dark:text-gray-400">{hint}</div>}
    </div>
  );
}
