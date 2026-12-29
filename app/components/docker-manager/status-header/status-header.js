import { byId } from "../component-utils.js";

function hasLauncherUpdate(state) {
  const meta = state?.meta || {};
  return meta.launcherUpdateAvailable === true ||
    meta.contentUpdateAvailable === true ||
    meta.updateAvailable === true;
}

function isDockerHubRateLimit(progress) {
  const errorCode = typeof progress?.errorCode === "string" ? progress.errorCode : "";
  const message = `${progress?.error || ""} ${progress?.detail || ""} ${progress?.message || ""}`.trim();
  return errorCode === "DOCKER_PULL_RATE_LIMIT" || /docker hub pull limit reached/i.test(message);
}

function progressActionsForState(state) {
  const progress = state?.progress || null;
  if (progress?.status !== "failed") return [];
  if (isDockerHubRateLimit(progress)) {
    return [
      { id: "docker-login", label: "Docker Login", emphasis: "primary" },
      { id: "retry-install", label: "Retry", emphasis: "secondary", disabled: !progress?.targetTag }
    ];
  }
  return [];
}

function render(state) {
  const updateBtn = byId("launcherUpdateBtn");
  const showUpdate = hasLauncherUpdate(state);

  if (updateBtn) {
    updateBtn.classList.toggle("is-hidden", !showUpdate);
    updateBtn.setAttribute("aria-hidden", showUpdate ? "false" : "true");
    updateBtn.tabIndex = showUpdate ? 0 : -1;
  }
}

function bindResourceLinks() {
  document.querySelectorAll("[data-resource-link]").forEach((button) => {
    if (button.dataset.boundResourceLink) return;
    button.dataset.boundResourceLink = "1";
    button.addEventListener("click", () => {
      window.dockerManagerActions?.openResourceLink?.(button.dataset.resourceLink || "");
    });
  });
}

function bindActions() {
  const updateBtn = byId("launcherUpdateBtn");

  if (updateBtn && !updateBtn.dataset.bound) {
    updateBtn.dataset.bound = "1";
    updateBtn.addEventListener("click", () => window.dockerManagerActions?.refresh?.());
  }
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  window.addEventListener("dm:state", (e) => {
    bindActions();
    render(e.detail || {});
  });

  bindActions();
  bindResourceLinks();
  if (window.__dmLastState) render(window.__dmLastState);
}

export {
  hasLauncherUpdate,
  isDockerHubRateLimit,
  progressActionsForState
};
