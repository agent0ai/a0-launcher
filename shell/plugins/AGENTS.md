# AGENTS

## Purpose

`shell/plugins/` installs, runs and serves Launcher plugins. The contract plugin authors rely on is `docs/plugins.md`; keep the two in step.

## Ownership

- `host.js`: the plugins folder, manifests, switches, loading and unloading, the `launcher` object of a plugin's shell part, events, actions, and which files a page may load.
- `github.js`: repository names, the download, and unpacking.
- `prompt.html`, `prompt.css`, `prompt.js`: the question asked before a plugin is added or updated.

`shell/main.js` wires the host to Docker Manager, IPC, the `a0app` protocol and the prompt window. `app/components/docker-manager/plugins/` owns the Plugins page and shows the plugins' own pages.

## Local Contracts

- A plugin is known by its repository, `owner/repo` in lowercase, and by nothing else. Its manifest has no name.
- Plugins run with the Launcher's full trust. The protection is the question before new code runs, at the first download and at every update. It is asked in a shell-owned window that no page can answer, and it is about the files that were downloaded, which are then moved into place unchanged.
- The prompt always shows the repository and that checking the plugin is the user's responsibility: Agent Zero does not review or scan plugins, and no text here or on the Plugins page may suggest otherwise. Only the plugin's own words and pictures may scroll, and words are set as text. Its `View code` opens the downloaded commit, for an update as `View changes` against the installed one.
- Pictures are found by place, not by manifest: `thumbnail.<ext>` up to 20 KB and five files in `screenshots/` up to 2 MB, PNG, JPEG or WebP. SVG is never shown.
- Nothing updates or installs by itself.
- Only plain files are unpacked, inside the plugin's folder, within the size and count limits.
- An update replaces a plugin only after the new version was downloaded and its manifest read. If moving it fails, the old one returns and runs again.
- A folder or link put there by hand is the user's: it is never updated or replaced by a download, and only a link is ever deleted. A folder counts as installed only with a record that names it.
- A failing plugin is reported on its row and in the log. It never stops the others or the Launcher: whatever is awaited has a time limit (`PATIENCE_MS`).
- The page address changes with every load, so no old module is reused. Only the `app` folder of a running plugin is served.
- Plugin IPC answers only the Launcher's own window. Logins stay in the shell: a plugin gets a signed-in session, not a password.
- A plugin whose `remove` fails stays, with its error shown, until the user removes it anyway.
- `A0_LAUNCHER_NO_PLUGINS=true` lists plugins without running them.
- `instance-cloned` is awaited before the clone starts, and an error ends the clone. The other events never hold up the action that caused them.

## Verification

```bash
node --test shell/plugins/plugins.test.js shell/instance_session.test.js
```
