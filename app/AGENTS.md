# AGENTS

## Purpose

`app/` owns the renderer content loaded inside the Electron shell.

It is a static browser application built from local HTML, CSS, ES modules, the portable Agent Zero UI framework, and `<x-component>` includes. It presents the Docker Manager experience and asks the preload APIs to perform privileged work.

## Ownership

This scope owns:

- `app/index.html`: renderer entrypoint, CSP, shared styles/scripts, and tab layout.
- `app/docker_manager.js`: renderer state coordination, preload API calls, action facade, runtime setup action, toast helpers, and initial refresh flow.
- `app/docker_manager.css`: launcher-specific UI surface.
- `app/assets/`: renderer-visible images, symbols, and setup showcase media.
- `app/components/`: component HTML and ES modules loaded through `<x-component>`.
- `app/a0ui/`: portable Agent Zero UI primitives vendored into this app.

## Local Contracts

- Renderer code must not import Node or Electron modules directly.
- All privileged behavior goes through preload surfaces: `window.electronAPI` for shell metadata and `window.dockerManagerAPI` for Docker Manager operations.
- `app/docker_manager.js` owns the canonical renderer snapshot. Components read state from the `dm:state` event or `window.__dmLastState`; they should not each call the Docker APIs independently.
- Fast Settings and per-Instance metadata actions must apply their sanitized returned state delta to the canonical snapshot instead of forcing a Docker, GitHub, and registry refresh. Keep full refreshes for explicit refresh intent and operations that actually change Docker inventory. Full saved remote Instance records replace the cached certificate-trust boolean; an omitted flag means disabled, not an unchanged previous choice.
- User navigation to data-heavy tabs and post-operation reconciliation should request a non-forced refresh: rebuild live local Docker state while honoring normal release and registry caches. Initial loading uses the same fast path, then requests a non-blocking forced refresh when the cached catalog predates that launch so remote metadata becomes current without delaying first usable state. There is no Refresh button: when the window regains the focus, a quiet non-forced refresh with `recheckRuntime` replaces it, at most every ten seconds and never during an operation. A non-forced refresh that fails looks for the runtime once more before it reports anything. Only `Try again` on an empty Versions page and `Check again` in Runtime Setup force the remote catalog.
- Components invoke behavior through `window.dockerManagerActions`, not through raw IPC names.
- Host access UI renders only shell-sanitized configuration and transient status. The renderer may choose folders through the named native-picker action and send bounded settings or gateway commands; it never sees child process handles, decrypted credentials, or a generic execution primitive.
- Create/Add Instance is the single initial Host access choice; do not reopen a global Host access onboarding modal. New local forms inherit Settings defaults, which start enabled when no choice is saved. New remote forms always start Host access off, regardless of local defaults; users must explicitly enable it and choose a local folder or accept the saved folder default. Existing configured or disabled choices remain authoritative; existing unconfigured Instances remain off. Keep sign-in, the master switch, and the enabled host folder visible; only permission details are collapsed. Remote copy must distinguish this computer from the server. New local defaults select file read, file write, Code execution, and Computer Use; Browser stays opt-in. New remote opt-ins retain Computer Use off until explicitly chosen. Preserve saved scope choices, and never expand existing Instance permissions when a legacy scope is missing.
- A0 Tag renderer state is limited to its normalized enabled/Instance/profile settings plus bounded shortcut, status, message, profile labels, and running flag. Settings may request live profiles only through the named Docker Manager action. Invocation text, foreground context, screenshots, target tokens, command-palette queries, model output, credentials, and child state stay in the shell/gateway.
- Runtime setup and persisted `onboarding` (`new`, `local`, `complete`) belong to the canonical renderer snapshot. Unknown state must not trigger onboarding. New users first choose remote or local; the named `beginLocalSetup` intent saves local choice before opening its expanded runtime checklist. Later local steps must not repeat the remote offer. Completed onboarding must never reopen automatically, including on unavailable Docker or stale state/progress events. Keep explicit Runtime Setup recovery in Instances. State refreshes must not recreate the runtime modal above Create/Add Instance dialogs or after the local flow hands off to creation/download. Docker mechanics stay in the shell.
- When first launch finds multiple distinct reachable local Docker daemons and no saved preference, show the existing compact runtime selector once before continuing. Multiple endpoint aliases for one daemon must remain one choice.
- The selector may also include an installed stopped Docker Desktop beside a reachable daemon. Selecting it starts Docker Desktop through the named runtime action before the normal Run or Download step continues.
- The setup capability slideshow is for the long Agent Zero image pull/extract wait, not for Docker runtime setup or short install preflight checks.
- When runtime setup completes, the same modal shell owns the next step without implying Agent Zero is still missing: download an image if none is installed, run Agent Zero if an image is installed but no local Instance exists, or continue if an Instance already exists.
- First Instance launch settings belong in the normal Create local Instance dialog, including model, storage, port, environment, and credential options. Its image picker lists only Agent Zero releases and local Agent Zero builds. Arbitrary Docker images remain available only through Advanced developer controls. The first Agent Zero image pull operation modal should stay focused on progress and setup showcase content instead of adding a second launch form.
- Long-running non-runtime Docker operations should use the same centered modal affordance rather than a top-of-page status strip. Keep the launcher chrome quiet once the modal flow exists. All image downloads and extraction, including the first pull, may move into the existing background progress toast by explicit user action. Hiding progress must preserve failure recovery and run-after-pull.
- Image-download modals and background toasts use the same phase percentage and phase timing metadata for their progress and ETA.
- Indeterminate runtime setup has no ETA. Checklist position is not measured work; only actual numeric progress may produce a remaining-time estimate.
- Once a long-running operation returns an operation ID, let progress and state events drive its visible lifecycle; accepting the operation must not wait for an immediate full inventory refresh.
- Local instance card `Start`, `Stop`, `Restart`, and `Delete` are background queued actions. They must not open the global operation modal or make the page inert; show queue/running state on the affected card and surface failures with toast feedback. If the Instance was deleted but its workspace folder remains, label the toast as a folder cleanup failure rather than a failed Instance deletion.
- Running an installed Version from Versions must keep the operation modal until the Docker Manager reports the new Instance UI ready, then hand off to the Instances tab so the created Instance is visible.
- A0 CLI launch, rename, Colour/Icon selection, and log inspection controls belong to each relevant instance card. Clone belongs to local containers and may appear on a saved remote card only when that card points at a loopback URL backed by a discovered local container. Pass a local card's UI URL or a saved remote Instance ID through the shell-owned terminal action; the shell prompts for the CLI working folder before opening the terminal. Show `Install A0 CLI` while the system CLI is missing and replace it with `Open A0 CLI` once installed; disable Open while CLI maintenance is running. Create/Add Instance and Host access settings must not present CLI installation as an extra step, permission, or dependency. Do not add a global footer or ambiguous active-instance CLI button.
- Local Instance Backup and Restore belong with the other card-local actions. They must call named renderer actions that delegate host path selection and container archive work to the shell and Docker Manager.
- Per-Instance Colour/Icon selection is launcher identity metadata for local and saved remote Instances. It should use validated preset/custom colours and icons from Docker Manager state, tint only launcher identity visuals, and never imply Docker or Agent Zero runtime state. An empty icon ID selects the page favicon, falling back to the bundled Agent Zero symbol; `language` explicitly selects Globe. Attached tabs, detached headers, and the appearance picker share the same icon rendering. Keep native views hidden while either Host access or Colour/Icon dialogs are open. Upload image calls the named shell chooser, decodes images/SVG only as images, and prepares a 96-pixel PNG preview. Cancel leaves the saved choice unchanged; Save uses the existing appearance action. Never accept or persist host paths. Custom is the first colour choice and uses a native colour input. Keep custom RGB hex colours consistent across card accents and attached/detached tab icons.
- Local and saved remote Instance cards should render the same health-derived runtime identity, including branch and commits since the nearest release; image tags remain fallback provenance when no runtime identity has been seen.
- Removing a Version is a named renderer action from the Versions view. The renderer should present it as image cleanup and let Docker Manager report Docker's in-use refusal rather than trying to infer container/image bindings in component code.
- Versions remains browsable without Docker and routes image actions to the existing Runtime Setup recovery until Docker is ready. Otherwise it offers image install, run, and removal actions only. Updating belongs to the specific Instance card, where it opens Agent Zero's self-update flow, so neither the Versions page nor its sidebar entry announces updates.
- The launcher shell mirrors the Agent Zero WebUI: a full-height `--color-panel` side panel, 250px wide with a 1px `--color-border` right edge exactly like the WebUI left panel. Everything in it runs from 20px to 230px, as there: 8px of panel, then 12px inside each row. Top to bottom it holds the lockup (the symbol with its two lines of lettering beside it, a CSS mask of `assets/a0-fullDark.svg` painted a quiet, static `--dm-brand-grey`; it is drawn 1:1 at 209 by 34 pixels, the size at which its edges land on whole pixels, inside a box as tall as the page header, so logo and title, then navigation and content, share a line), navigation, the Running and Stopped lists, and a footer with one line of resource links and the launcher Update affordance. It carries no runtime status: a missing or stopped runtime is named where it matters, on the Instances page and on Version cards, with the button that fixes it. The page title sits at the top of the main area. The wordmark shows no visible launcher version text. Shell app/content metadata may remain in renderer state for diagnostics and update decisions, but it should not reintroduce version or `Content:` clutter into the chrome.
- The logo never changes with state, except on the first-run page. There `live-symbol.js` lights the base once the runtime is ready and fills the mark from the base up only with measured progress; image pulls span download and extraction so the level never drains between them, and runtime setup never fills it. The words beside it always carry the same state.
- In the side panel colour means awake. A running row carries its icon, or the Agent Zero symbol, in its card colour; a stopped one is grey, like its card, until it starts. Every row does what it says: a click opens a running Instance and starts a stopped one, whose icon turns into a play sign while pointed at or focused. Do not fill the space below with charts, tips, or decoration.
- First run is one full-window page from the first choice to the first Instance, following the Agent Zero welcome screen: content on the left, the live symbol at page scale on the right (beside the wordmark below 1080px). `setup-page.js` dresses the welcome, Runtime Setup, Create local or Add remote Instance, and first-download dialogs with the same symbol, wordmark, and Runtime / Agent Zero / First Instance path. Only the body scrolls, so progress and actions stay visible. Returning users get the same steps as ordinary dialogs.
- Visual language follows the live Agent Zero WebUI tokens: `#131313` page, `#1a1a1a` panel, `#181818` cards with a 1px `rgba(68, 68, 68, 0.44)` border and 8px container radius, solid `--color-highlight` primary buttons, and `#2f6bff` accent icons. Do not add gradients, glows or coloured shadows, glass blur, decorative grids or dot fields, gradient text, hover lifts, or looping decorative motion. Status always shows its word; colour only repeats it. Stopped or offline Instance artwork may desaturate because it reflects real state.
- Sizes come from the scale tokens at the top of `docker_manager.css`, never raw values: text `--dm-text-xs/sm/base/md/title` (12, 13, 14, 16, 22px), icons `--dm-icon-sm/md/lg/xl` (16, 18, 20, 24px), controls `--dm-control-h` (34px buttons and inputs) and `--dm-control-h-sm` (28px compact toggles), radii `--dm-radius-sm/max/card` (4, 6, 8px). Neutral borders use `--dm-card-border`, with `--dm-border-hover` on hover; only the side panel edge keeps `--color-border` to match the WebUI. Card artwork type is the one exception to the text scale.
- Section titles, field labels, and buttons use sentence case (`Port defaults`, `UI port`, `Storage volumes`); only product nouns and named features keep capitals (`Instance`, `Agent Zero`, `A0 Tag`, `Host access`, `Runtime Setup`).
- Every view shares one page frame: the title sits at the same position with its count or description on the line below (counts separated by commas), and content ends on the same right edge. Clipping ancestors and scroll regions (on Instances, the section itself) extend through the right page gutter so a fixed `--dm-scrollbar-w` scrollbar sits in the gutter instead of pushing content inward; a new scroll region must join those rules.
- Surfaces stay on the neutral palette: the Developer editor shell and its bundled Ace theme sit on `--dm-card-bg`, and segmented toggles mark selection with the same `rgba(255, 255, 255, 0.07)` fill as navigation. Settings labels use the text colour with muted hints beneath, and fields are capped to their values (10rem numbers, 28rem text and selects, 36rem model rows) on one shared label column. Destructive actions repeated per card or row stay muted until hovered or focused; a single page-level or dialog destructive action keeps the accent colour.
- Selection speaks one language across side navigation, tabs, and menus: transparent rest, `--dm-fill-hover`, `--dm-fill-active` with a `#2f6bff` icon, no change of weight, and no outlines except the 2px focus ring. The Instance tab strip shares the `--color-panel` surface. Settings and Advanced sub-tabs are words only, start on the page edge, and mark the active one with a 2px accent underline. Below 840px the side panel becomes one top row: the symbol alone, icon-only navigation with titles, and resource links; the Running and Stopped lists are hidden.
- Keep external navigation intentional. The sidebar resource links may request approved Docs, API Dashboard, and Support resource IDs through `window.dockerManagerActions.openResourceLink`; the shell maps those IDs to fixed public URLs. Direct `window.open` should stay limited to safe public links such as Docker install help.
- Use `Instances`, not `Sessions`, in visible copy.
- Use `Storage volumes` when referring to Docker volumes.
- Keep developer-only Docker controls in the Advanced tab. They may compose and run custom images or edit and operate shell-authorized Docker project files through named Docker Manager actions, but renderer code must not receive host paths or expose generic command execution.
- Keep install, activation, rollback, and destructive-storage flows explicit about risk without adding Docker jargon where a user decision is enough.
- Toast feedback for modal actions must remain visible above blocking modal backdrops, especially recoverable failures such as Docker Hub sign-in.
- Keep `Open UI` colocated with the Instance or Version it opens.
- Show bounded opening feedback while an `Open UI` request waits for the shell, and clear it when the request finishes or fails.
- Keep compact controls stable in width and avoid text overflow on small windows.
- Keep the launcher workspace responsive across large displays. Do not reintroduce fixed-width page or tab wrappers around the main renderer shell; prefer viewport-aware gutters, grids, and scroll regions.
- Keep the outer document and `.dm-page` fixed-height and non-scrolling. Views that can exceed the viewport must own an internal tab, panel, or list scroll region so the launcher side panel stays in place.
- Do not use circular launcher buttons. The maximum launcher control radius is `--dm-radius-max`, 6px.
- Prefer local Material Symbols icons through the bundled font instead of remote icon/font assets.
- Do not add marketing-page structure to the app entrypoint. The first screen is the usable launcher.
- Instance tab chrome, including the Launcher tab that returns to the launcher, is renderer-owned, including attached-tab drag ordering and drag-out detach intent, but embedded Agent Zero pages are not. The renderer reports unrounded CSS tab viewport bounds through preload; the shell converts their origin using Launcher-page zoom and fills the native content area to the right and bottom edges. Attached tabs and detached windows call named shell actions for Back, Reload, and Return to Instance start, in that order. Detach or Reattach comes last, with extra spacing from navigation. Register window resize handling independently of the asynchronously loaded tab component so native Instance views keep their bounds when the Launcher is maximized or restored. Host access controls remain in attached or detached Launcher chrome: a per-Instance grey/green computer button opens the shared modal, and Agent Zero page content receives no duplicate menu or control bridge.

## Work Guidance

- Add shared renderer state to `docker-manager-store.js` first, then expose it through the snapshot in `app/docker_manager.js`.
- If a new component needs actions, add a named action to `window.dockerManagerActions` and document the behavior in the component owning doc.
- Keep component scripts idempotent: a component may render from the last state immediately and then subscribe to future `dm:state` events.
- Keep launcher-specific styles in `app/docker_manager.css`; do not place one-off feature styling in portable `app/a0ui` files.

## Verification

After renderer changes, run at least:

```bash
node --check app/docker_manager.js
git diff --check
```

For visible UI changes, start the launcher with local content and inspect the affected tabs:

```bash
A0_LAUNCHER_LOCAL_REPO=/home/eclypso/a0/a0-launcher npm start
```

## Child DOX Index

- `/app/a0ui/AGENTS.md`: portable Agent Zero UI framework assets and vendored browser dependencies.
- `/app/components/docker-manager/AGENTS.md`: Docker Manager renderer components and component store.
