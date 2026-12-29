import { percentValue } from "./progress-eta.js";

// The Agent Zero symbol on the first-run page. The base is the ground Agent Zero
// stands on: grey while it is being laid, lit once the runtime is ready. The mark
// fills from the base up only with measured progress. Everywhere else the logo
// stays a logo.
const PEAK = "m717.77,788.27c-78.78-135.38-157.9-271.35-238.62-410.05-79.86,138.37-158.57,274.73-237.16,410.9h-121.99C239.91,581.87,479.49,170.89,479.49,170.89h0s240.63,410.03,360.51,617.38h-122.23Z";
const BASE = "m633.08,788.85h-309.54c20.61-35.84,40.55-70.52,60.34-104.92h190.22c19.28,34.3,38.47,68.43,58.98,104.92Z";

let clipSeq = 0;

function createLiveSymbol(className = "") {
  const clipId = `dmSymbolClip${++clipSeq}`;
  const symbol = document.createElement("span");
  symbol.className = ["dm-symbol", className].filter(Boolean).join(" ");
  symbol.setAttribute("aria-hidden", "true");
  symbol.innerHTML = `<svg viewBox="119 170 722 620" focusable="false">
    <clipPath id="${clipId}"><rect class="dm-symbol-level" x="119" y="170" width="722" height="620"/></clipPath>
    <path class="dm-symbol-peak" d="${PEAK}"/><path class="dm-symbol-base" d="${BASE}"/>
    <g class="dm-symbol-fill" clip-path="url(#${clipId})"><path d="${PEAK}"/><path d="${BASE}"/></g>
  </svg>`;
  return symbol;
}

function updateLiveSymbol(symbol, { awake = false, working = false, progress = null } = {}) {
  if (!symbol) return;
  const percent = percentValue(progress);
  symbol.classList.toggle("is-awake", !!awake);
  symbol.classList.toggle("is-working", !!working);
  symbol.classList.toggle("is-filling", percent !== null);
  symbol.setAttribute("style", `--dm-symbol-level: ${(percent ?? 0) / 100}`);
}

export { createLiveSymbol, updateLiveSymbol };
