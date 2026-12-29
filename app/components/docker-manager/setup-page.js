import { createLiveSymbol } from "./live-symbol.js";

// First run is one page from the first choice to the first Instance. Its steps
// live in separate dialogs, so each dresses itself with the same live symbol,
// wordmark, and path.
const SETUP_PATH = Object.freeze(["Runtime", "Agent Zero", "First Instance"]);

function syncSetupPath(root, current) {
  root.querySelectorAll(".dm-setup-path-step").forEach((item, index) => {
    item.className = `dm-setup-path-step${index < current ? " is-done" : index === current ? " is-current" : ""}`;
    item.textContent = index < current ? `${SETUP_PATH[index]} ready` : SETUP_PATH[index];
    if (index === current) item.setAttribute("aria-current", "step");
    else item.removeAttribute("aria-current");
  });
}

function mountSetupPage(backdrop, dialog, { path = true } = {}) {
  backdrop.classList.add("is-onboarding");
  const symbol = createLiveSymbol("dm-onboarding-symbol");
  backdrop.appendChild(symbol);

  const wordmark = document.createElement("span");
  wordmark.className = "dm-wordmark dm-onboarding-wordmark";
  wordmark.setAttribute("aria-hidden", "true");
  const content = dialog.firstChild || null;
  const prepend = (element) => (content ? dialog.insertBefore(element, content) : dialog.appendChild(element));
  prepend(wordmark);

  if (path) {
    const list = document.createElement("ol");
    list.className = "dm-setup-path";
    list.setAttribute("aria-label", "Setup progress");
    for (const label of SETUP_PATH) {
      const item = document.createElement("li");
      item.className = "dm-setup-path-step";
      item.textContent = label;
      list.appendChild(item);
    }
    prepend(list);
  }
  return symbol;
}

export { mountSetupPage, syncSetupPath };
