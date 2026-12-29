function byId(id) { return document.getElementById(id); }

function asText(value) {
  return typeof value === "string" ? value.trim() : "";
}

function compactText(value, fallback = "") {
  const text = String(value || "").trim();
  return text || fallback;
}

function clearChildren(element) {
  if (!element) return;
  while (element.firstChild) element.removeChild(element.firstChild);
  while (element.children && element.children.length) element.removeChild(element.children[0]);
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function makeButton(label, className, disabled = false) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = className;
  button.textContent = label;
  button.disabled = !!disabled;
  return button;
}

function focusableWithin(root) {
  return Array.from(root.querySelectorAll("button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex='-1'])"))
    .filter((el) => !el.hidden);
}

function setPageBlocked(blocked) {
  const page = document.querySelector(".dm-page");
  if (!page) return;
  if ("inert" in page) page.inert = !!blocked;
  if (blocked) page.setAttribute("aria-hidden", "true");
  else page.removeAttribute("aria-hidden");
}

function fmtBytes(bytes) {
  if (bytes === null || bytes === undefined || bytes === "" || !Number.isFinite(Number(bytes))) return "Unknown";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = Number(bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit > 1 ? 1 : 0)} ${units[unit]}`;
}

// Free space reads as a rounded-down whole number: "113 GB free".
function freeSpaceText(bytes) {
  return Number(bytes) > 0 ? `${fmtBytes(bytes).replace(/\.\d+/, "")} free` : "";
}

function formatDockerFlavor(value) {
  const flavor = String(value || "").trim();
  const labels = {
    docker_desktop: "Docker Desktop",
    docker_engine: "Docker Engine",
    colima: "Colima",
    orbstack: "OrbStack",
    rancher_desktop: "Rancher Desktop",
    podman: "Podman",
    wsl_engine: "Agent Zero local runtime",
    unknown: "Docker runtime"
  };
  return labels[flavor] || flavor || "Docker runtime";
}

// Every dialog closes with the same button.
function dialogCloseHtml(attribute = "data-dialog-close") {
  return `<button class="button dm-dialog-close" type="button" ${attribute} aria-label="Close"><span class="material-symbols-outlined" aria-hidden="true">close</span></button>`;
}

// Escape closes the front dialog through that button, so it does what a click does.
// Dialogs that must not close (setup, a running operation) show none.
function bindDialogEscape() {
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
    Array.from(document.querySelectorAll(".dm-dialog-close:not([hidden])")).pop()?.click();
  });
}

function closeDialog(dialog) {
  if (dialog && dialog.parentNode) dialog.parentNode.removeChild(dialog);
}

export {
  byId,
  asText,
  compactText,
  clearChildren,
  escapeHtml,
  makeButton,
  focusableWithin,
  setPageBlocked,
  fmtBytes,
  formatDockerFlavor,
  freeSpaceText,
  bindDialogEscape,
  dialogCloseHtml,
  closeDialog
};
