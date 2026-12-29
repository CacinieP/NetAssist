import type { TFunction } from "i18next";

export interface InvokeErrorPayload {
  code: string;
  detail: string;
  params?: Record<string, unknown>;
}

const payloadFromObject = (value: unknown): InvokeErrorPayload | null => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.code !== "string" || !record.code.trim()) return null;
  const detail = typeof record.detail === "string"
    ? record.detail
    : typeof record.message === "string" ? record.message : "";
  const params = record.params && typeof record.params === "object" && !Array.isArray(record.params)
    ? record.params as Record<string, unknown>
    : undefined;
  return { code: record.code, detail, params };
};

const payloadFromJson = (value: string): InvokeErrorPayload | null => {
  try {
    return payloadFromObject(JSON.parse(value));
  } catch {
    return null;
  }
};

/** Read the structured rejection emitted by newer Tauri commands. */
export const invokeErrorPayload = (err: unknown): InvokeErrorPayload | null => {
  const direct = payloadFromObject(err);
  if (direct) return direct;
  if (typeof err === "string") return payloadFromJson(err);
  if (err instanceof Error) return payloadFromJson(err.message);
  return null;
};

// Tauri v2 rejects `Result<T, String>` commands with the plain string, not an
// Error object, so `err instanceof Error` alone loses the backend message.
// Structured command errors use the same helper to expose their raw detail.
export const invokeErrorMessage = (err: unknown, fallback: string): string => {
  const structured = invokeErrorPayload(err);
  if (structured) return structured.detail.trim() || fallback;
  if (typeof err === "string") return err.trim() || fallback;
  if (err instanceof Error) return err.message || fallback;
  if (err === null || err === undefined) return fallback;
  return String(err) || fallback;
};

/**
 * Translate a known repair error code without translating the raw OS detail.
 * Unknown codes and legacy string errors retain the old display behavior.
 */
export const localizedRepairError = (
  err: unknown,
  t: TFunction,
  fallback: string,
): string => {
  const structured = invokeErrorPayload(err);
  if (!structured) return invokeErrorMessage(err, fallback);
  const detail = structured.detail.trim() || fallback;
  return t(`emergency.repair_errors.${structured.code}`, {
    ...(structured.params ?? {}),
    detail,
    defaultValue: detail,
  });
};
