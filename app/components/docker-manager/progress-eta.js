import { asText } from "./component-utils.js";

function percentValue(progress) {
  if (progress === null || progress === undefined || progress === "") return null;
  const value = Number(progress);
  if (!Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, value));
}

function timestampMs(value) {
  const text = asText(value);
  if (!text) return null;
  const parsed = Date.parse(text);
  return Number.isFinite(parsed) ? parsed : null;
}

function estimateEtaText({
  startedAt = "",
  status = "",
  progress = null,
  progressStartValue = 0,
  fallbackProgress = null,
  nowMs = Date.now(),
  minElapsedMs = 15_000
} = {}) {
  if (asText(status) !== "running") return "";
  const startedMs = timestampMs(startedAt);
  if (startedMs === null) return "";

  const elapsedMs = Math.max(0, Number(nowMs) - startedMs);
  if (!Number.isFinite(elapsedMs) || elapsedMs < minElapsedMs) return "";

  const primary = percentValue(progress);
  const fallback = percentValue(fallbackProgress);
  const effectiveProgress = primary !== null && primary > 0 ? primary : fallback;
  if (effectiveProgress === null || effectiveProgress <= 2 || effectiveProgress >= 99.5) return "";

  const completedProgress = effectiveProgress - (percentValue(progressStartValue) || 0);
  if (completedProgress <= 0) return "";
  const remainingMs = (elapsedMs / completedProgress) * (100 - effectiveProgress);
  if (!Number.isFinite(remainingMs) || remainingMs <= 0 || remainingMs > 24 * 60 * 60 * 1000) return "";
  if (remainingMs < 60_000) return "less than a minute left";

  const minutes = Math.max(1, Math.ceil(remainingMs / 60_000));
  return `about ${minutes} min left`;
}

function progressMetaText({
  progress = null,
  progressStartValue = 0,
  indeterminate = false,
  startedAt = "",
  status = "",
  fallbackProgress = null,
  nowMs = Date.now()
} = {}) {
  const numericProgress = percentValue(progress);
  const percentText = !indeterminate && numericProgress !== null ? `${Math.round(numericProgress)}%` : "";
  const etaText = indeterminate ? "" : estimateEtaText({ startedAt, status, progress: numericProgress, progressStartValue, fallbackProgress, nowMs });
  return [percentText, etaText].filter(Boolean).join(", ");
}

// Image pulls report download and extraction as separate 0-100 phases; the
// level spans both, so nothing that shows it runs back between them.
function progressLevel(progress = null) {
  if (progress?.status !== "running" || progress.type === "runtime_setup") return null;
  const phases = [percentValue(progress.downloadProgress), percentValue(progress.extractProgress)];
  if (phases.every((phase) => phase === null)) return progress.indeterminate === true ? null : percentValue(progress.progress);
  return (phases[0] ?? 0) / 2 + (phases[1] ?? 0) / 2;
}

function progressPresentedAsToast(progress = null) {
  return typeof progress?.presentation === "string" && progress.presentation.trim() === "toast";
}

function backgroundOperationForContainer(state, containerId) {
  const id = String(containerId || "").trim();
  if (!id) return null;
  const operations = Array.isArray(state?.backgroundOperations) ? state.backgroundOperations : [];
  return operations.find((operation) => {
    if (!operation || operation.containerId !== id) return false;
    return operation.status === "queued" || operation.status === "running";
  }) || null;
}

function backgroundOperationLabel(operation) {
  if (!operation) return "";
  const queued = operation.status === "queued";
  const message = !queued && typeof operation.message === "string" ? operation.message.trim() : "";
  if (message) return message;
  if (operation.type === "start") return queued ? "Queued start" : "Starting";
  if (operation.type === "stop") return queued ? "Queued stop" : "Stopping";
  if (operation.type === "restart") return queued ? "Queued restart" : "Restarting";
  if (operation.type === "delete_instance") return queued ? "Queued delete" : "Deleting";
  return queued ? "Queued" : "Working";
}

export {
  backgroundOperationForContainer,
  backgroundOperationLabel,
  estimateEtaText,
  percentValue,
  progressLevel,
  progressMetaText,
  progressPresentedAsToast
};
