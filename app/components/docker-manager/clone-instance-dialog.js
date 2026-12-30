import { closeDialog, dialogCloseHtml, escapeHtml } from "./component-utils.js";

const CLONE_WORKSPACE_OPTIONS = Object.freeze([
  {
    id: "auth",
    label: "Logins",
    detail: "Web login, root and RFC passwords."
  },
  {
    id: "secrets",
    label: "Secrets and API keys",
    detail: "Provider keys, secrets, and connected accounts."
  },
  {
    id: "providers",
    label: "Models",
    detail: "Model presets and provider settings."
  },
  {
    id: "mcp",
    label: "MCP and A2A",
    detail: "Client and server settings."
  },
  {
    id: "settings",
    label: "Settings and preferences",
    detail: "Timezone, workdir, and variables."
  },
  {
    id: "agents",
    label: "Agent profiles",
    detail: "Your own agents."
  },
  {
    id: "chats",
    label: "Chats",
    detail: "Conversations and their files."
  },
  {
    id: "skills",
    label: "Skills",
    detail: "Your global skills."
  },
  {
    id: "plugins",
    label: "Plugins",
    detail: "Custom plugin files."
  },
  {
    id: "projects",
    label: "Projects",
    detail: "Folders and repositories."
  },
  {
    id: "memory",
    label: "Memory and knowledge",
    detail: "Also schedules and time travel data."
  },
  {
    id: "files",
    label: "Workspace files",
    detail: "Workdir, uploads, and downloads."
  }
]);

function openCloneInstanceDialog(instance) {
  const existing = document.getElementById("cloneInstanceDialog");
  if (existing) existing.remove();

  const containerId = instance?.containerId || "";
  const displayName = instance?.instanceName || instance?.containerName || "this instance";
  const dialog = document.createElement("div");
  dialog.id = "cloneInstanceDialog";
  dialog.className = "dm-dialog-backdrop";
  dialog.setAttribute("role", "presentation");

  const optionRows = CLONE_WORKSPACE_OPTIONS.map((option) => `
    <label class="dm-clone-option">
      <input type="checkbox" name="cloneWorkspaceCategory" value="${escapeHtml(option.id)}" checked>
      <span class="dm-clone-option-copy">
        <span class="dm-clone-option-label">${escapeHtml(option.label)}</span>
        <span class="dm-clone-option-detail">${escapeHtml(option.detail)}</span>
      </span>
    </label>
  `).join("");

  dialog.innerHTML = `
    <form class="dm-dialog is-wide" role="dialog" aria-modal="true" aria-labelledby="cloneInstanceTitle">
      <div class="dm-dialog-header">
        <h2 id="cloneInstanceTitle" class="dm-dialog-title">Clone ${escapeHtml(displayName)}</h2>
        ${dialogCloseHtml()}
      </div>
      <div class="dm-dialog-body">
        <p class="dm-dialog-copy">The clone runs the same version, with its own copy of the workspace.</p>
        <details class="dm-advanced">
          <summary>Workspace copy <span data-clone-selection-summary>Everything</span></summary>
          <div class="dm-advanced-body">
            <div class="dm-clone-toolbar">
              <button class="dm-text-button" type="button" data-clone-select-all>Select all</button>
              <button class="dm-text-button" type="button" data-clone-clear>Clear all</button>
            </div>
            <div class="dm-clone-options">
              ${optionRows}
            </div>
          </div>
        </details>
      </div>
      <div class="dm-dialog-footer">
        <button class="button" type="button" data-dialog-close>Cancel</button>
        <button class="button confirm" type="submit" data-clone-submit>Clone</button>
      </div>
    </form>
  `;

  const form = dialog.querySelector("form");
  const boxes = () => [...dialog.querySelectorAll('input[name="cloneWorkspaceCategory"]')];
  const selectionSummary = dialog.querySelector("[data-clone-selection-summary]");
  const updateSelectionSummary = () => {
    if (!selectionSummary) return;
    const categoryBoxes = boxes();
    const selectedCount = categoryBoxes.filter((box) => box.checked).length;
    if (selectedCount === categoryBoxes.length) {
      selectionSummary.textContent = "Everything";
    } else if (selectedCount === 0) {
      selectionSummary.textContent = "Nothing, starts empty";
    } else {
      selectionSummary.textContent = `${selectedCount} of ${categoryBoxes.length}`;
    }
  };

  dialog.querySelectorAll("[data-dialog-close]").forEach((btn) => {
    btn.addEventListener("click", () => closeDialog(dialog));
  });
  dialog.querySelector("[data-clone-select-all]")?.addEventListener("click", () => {
    boxes().forEach((box) => { box.checked = true; });
    updateSelectionSummary();
  });
  dialog.querySelector("[data-clone-clear]")?.addEventListener("click", () => {
    boxes().forEach((box) => { box.checked = false; });
    updateSelectionSummary();
  });
  boxes().forEach((box) => {
    box.addEventListener("change", updateSelectionSummary);
  });
  dialog.addEventListener("mousedown", (event) => {
    if (event.target === dialog) closeDialog(dialog);
  });
  form?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const selected = boxes()
      .filter((box) => box.checked)
      .map((box) => box.value);
    closeDialog(dialog);
    await window.dockerManagerActions?.cloneLocalInstance?.(containerId, {
      workspaceCategories: selected
    });
  });

  document.body.appendChild(dialog);
  updateSelectionSummary();
  window.setTimeout(() => {
    dialog.querySelector("[data-clone-submit]")?.focus();
  }, 0);
}

export { openCloneInstanceDialog };
