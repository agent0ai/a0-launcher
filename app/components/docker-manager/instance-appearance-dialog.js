import {
  INSTANCE_COLOR_OPTIONS,
  INSTANCE_ICON_OPTIONS,
  createInstanceIcon,
  isInstanceImageIcon,
  instanceColorTone,
  normalizedInstanceColorId,
  normalizedInstanceIconId
} from "./card-visuals.js";
import { dialogCloseHtml } from "./component-utils.js";

function closeDialog(dialog) {
  dialog?.remove();
  window.dockerManagerActions?.syncInstanceTabBounds?.();
}

function setSelected(container, selector, value, attribute) {
  container.querySelectorAll(selector).forEach((button) => {
    const selected = button.dataset[attribute] === value;
    button.classList.toggle("is-selected", selected);
    if (button.tagName === "BUTTON") button.setAttribute("aria-pressed", String(selected));
  });
}

function openInstanceAppearanceDialog({ title, currentColor, currentIcon, favicon, onSave }) {
  closeDialog(document.getElementById("instanceAppearanceDialog"));

  let color = normalizedInstanceColorId(currentColor);
  let icon = normalizedInstanceIconId(currentIcon);
  let customIcon = isInstanceImageIcon(currentIcon) ? currentIcon : "";
  const dialog = document.createElement("div");
  dialog.id = "instanceAppearanceDialog";
  dialog.className = "dm-dialog-backdrop";
  dialog.setAttribute("role", "presentation");
  dialog.innerHTML = `
    <div class="dm-dialog" role="dialog" aria-modal="true" aria-labelledby="instanceAppearanceTitle">
      <div class="dm-dialog-header">
        <h2 id="instanceAppearanceTitle" class="dm-dialog-title"></h2>
        ${dialogCloseHtml("data-close")}
      </div>
      <div class="dm-dialog-body">
        <section class="dm-field" aria-labelledby="instanceColourLabel">
          <div id="instanceColourLabel" class="dm-field-label">Colour</div>
          <div class="dm-picker dm-color-swatches"></div>
        </section>
        <section class="dm-field" aria-labelledby="instanceIconLabel">
          <div class="dm-picker-head">
            <div id="instanceIconLabel" class="dm-field-label">Icon</div>
            <button class="dm-text-button" type="button" data-replace hidden>Replace image</button>
          </div>
          <div class="dm-picker dm-icon-options"></div>
          <div class="dm-icon-upload-error" role="alert" hidden></div>
        </section>
      </div>
      <div class="dm-dialog-footer">
        <button class="button" type="button" data-close>Cancel</button>
        <button class="button confirm" type="button" data-save>Save</button>
      </div>
    </div>`;

  dialog.querySelector("#instanceAppearanceTitle").textContent = title || "Colour and icon";
  const iconOptions = dialog.querySelector(".dm-icon-options");
  const replaceButton = dialog.querySelector("[data-replace]");
  function renderIcons() {
    replaceButton.hidden = !customIcon;
    const options = [{ id: "custom", label: customIcon ? "Uploaded image" : "Upload image" }, ...INSTANCE_ICON_OPTIONS];
    iconOptions.replaceChildren(...options.map((option) => {
      const button = document.createElement("button");
      button.className = `dm-picker-tile dm-icon-option${option.id === icon ? " is-selected" : ""}`;
      button.type = "button";
      button.dataset.icon = option.id;
      button.title = option.label;
      button.setAttribute("aria-label", option.label);
      button.setAttribute("aria-pressed", String(option.id === icon));
      if (option.id === "custom" && !customIcon) {
        button.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">upload</span>';
        button.addEventListener("click", () => uploadImage(button));
        return button;
      }
      button.append(createInstanceIcon({ icon: option.id === "custom" ? customIcon : option.id, favicon }));
      button.addEventListener("click", () => {
        icon = option.id;
        setSelected(iconOptions, ".dm-icon-option", icon, "icon");
      });
      return button;
    }));
  }
  async function uploadImage(button) {
    const save = dialog.querySelector("[data-save]");
    const error = dialog.querySelector(".dm-icon-upload-error");
    button.disabled = save.disabled = true;
    error.hidden = true;
    try {
      const result = await window.dockerManagerActions?.chooseInstanceIcon?.();
      if (!result || !dialog.isConnected) return;
      if (result.message) throw new Error(result.message);
      const image = new Image();
      image.src = result.dataUrl;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 96;
      const scale = Math.min(96 / image.naturalWidth, 96 / image.naturalHeight);
      const width = image.naturalWidth * scale;
      const height = image.naturalHeight * scale;
      canvas.getContext("2d").drawImage(image, (96 - width) / 2, (96 - height) / 2, width, height);
      customIcon = canvas.toDataURL("image/png");
      icon = "custom";
      renderIcons();
      iconOptions.querySelector('[data-icon="custom"]')?.focus();
    } catch (e) {
      error.textContent = e?.name === "EncodingError" ? "This image could not be opened." : e?.message || "Unable to upload image.";
      error.hidden = false;
    } finally {
      button.disabled = save.disabled = false;
    }
  }
  replaceButton.addEventListener("click", () => uploadImage(replaceButton));
  renderIcons();

  const colorOptions = dialog.querySelector(".dm-color-swatches");
  for (const option of INSTANCE_COLOR_OPTIONS) {
    const colorId = normalizedInstanceColorId(option.id);
    const button = document.createElement("button");
    button.className = `dm-picker-tile dm-color-swatch-option${colorId === color ? " is-selected" : ""}${colorId ? "" : " is-auto"}`;
    button.type = "button";
    button.dataset.color = colorId;
    button.title = option.label;
    button.setAttribute("aria-label", option.label);
    button.setAttribute("aria-pressed", String(colorId === color));
    button.style.setProperty("--dm-swatch", option.fg);
    if (!colorId) button.textContent = "Auto";
    button.addEventListener("click", () => {
      color = colorId;
      setSelected(colorOptions, ".dm-color-swatch-option", color, "color");
    });
    colorOptions.appendChild(button);
  }

  const customColor = document.createElement("label");
  customColor.className = `dm-picker-tile dm-color-swatch-option${color.startsWith("#") ? " is-selected" : ""}`;
  customColor.title = "Custom colour";
  const picker = document.createElement("input");
  picker.type = "color";
  picker.setAttribute("aria-label", "Custom colour");
  picker.value = color.startsWith("#") ? color : instanceColorTone(color)?.fg || "#7dd3fc";
  customColor.dataset.color = picker.value;
  customColor.innerHTML = '<span class="material-symbols-outlined" aria-hidden="true">colorize</span>';
  customColor.prepend(picker);
  const paintCustomColor = () => customColor.style.setProperty("--dm-swatch", color.startsWith("#") ? color : "transparent");
  const selectCustomColor = () => {
    color = normalizedInstanceColorId(picker.value);
    customColor.dataset.color = color;
    setSelected(colorOptions, ".dm-color-swatch-option", color, "color");
    paintCustomColor();
  };
  picker.addEventListener("click", selectCustomColor);
  picker.addEventListener("input", selectCustomColor);
  paintCustomColor();
  colorOptions.prepend(customColor);

  const close = () => closeDialog(dialog);
  dialog.querySelectorAll("[data-close]").forEach((button) => button.addEventListener("click", close));
  dialog.addEventListener("mousedown", (event) => {
    if (event.target === dialog) close();
  });
  dialog.querySelector("[data-save]").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    button.disabled = true;
    if (await onSave?.({ color, icon: icon === "custom" ? customIcon : icon }) !== false) close();
    else button.disabled = false;
  });

  window.dockerManagerActions?.hideInstanceTabView?.();
  document.body.appendChild(dialog);
  window.setTimeout(() => dialog.querySelector(".dm-color-swatch-option.is-selected")?.focus(), 0);
}

export { openInstanceAppearanceDialog };
