# Plugins

A plugin adds a page or an ability to the Launcher. Every plugin is a GitHub repository of its own.

> **Checking a plugin is your responsibility.** Agent Zero does not review or scan plugins, and being listed in the community index says nothing about safety. A plugin is someone else's code and can do everything the Launcher can: use Docker, reach your files, and sign in to your Instances. Read its code, or have it scanned, before you add it and before each update.

## Add, update, remove

Open **Plugins** in the side panel, enter `owner/repository` and choose **Add**. Use `owner/repository@v1.2` for a certain tag, branch or commit. The Launcher downloads the plugin, shows what it is with its screenshots, and runs it only after your yes. **View code** opens exactly the commit that was downloaded. The switch turns it off without losing what it saved, the arrows look for a newer commit, and the bin removes it. Nothing updates by itself: an update is shown and asked about like the first download, and **View changes** opens what is different.

**Browse plugins** opens the [community index](https://www.agent-zero.ai/p/launcher/plugins/).

When a plugin is removed, it first takes back what it set up in your Instances. It can do that only while it is on. If it cannot, it stays and says why; you can try again later or remove it anyway.

If a plugin keeps the Launcher from working, start it with `A0_LAUNCHER_NO_PLUGINS=true`. Plugins are then listed but do not run, so you can turn the plugin off or remove it.

## Write one

```text
plugin.json       what it is
app/index.js      its page, if it has one
shell/index.js    its part in the Launcher's own process, if it needs one
thumbnail.png     its picture
screenshots/      pictures of it at work
```

`plugin.json` needs a title and a description:

```json
{
  "title": "Counter",
  "description": "Counts the Instances running on this computer.",
  "version": "1.0",
  "icon": "tag",
  "categories": ["monitoring"],
  "launcher": ">=1.12"
}
```

| Field | Meaning |
| --- | --- |
| `icon` | A [Material Symbols](https://fonts.google.com/icons) name for the side panel. |
| `categories` | Up to three, for the community index. |
| `launcher` | The Launcher versions it was made for. Others get a notice, not a refusal. |
| `disabled` | `true` leaves it off until it is switched on. |

The pictures are optional, and PNG, JPEG or WebP:

- `thumbnail.<ext>` is square, best at 256 x 256 pixels, and at most 20 KB. Without one, the Launcher shows the `icon`.
- `screenshots/` holds up to five, each at most 2 MB. They are shown in the order of their names, before the plugin is added and in the community index. Wide ones, about 16:9, fit best. Leave private data out of them.

Larger files are not shown. There is no build step and no `npm install`: put everything the plugin needs into the repository.

### The page

`app/index.js` is an ES module. Its default export fills the page, and may return a function that ends what it started. It loads when the page is first opened.

```js
export default function mount(root, launcher) {
  const show = () => { root.textContent = `${launcher.data ?? 0} running`; };
  launcher.onChange(show);
  show();
}
```

| `launcher` | |
| --- | --- |
| `name` | `owner/repository`, in lowercase. |
| `data` | What the shell part published last, or `null`. |
| `instances()` | Every Instance: `{ id, kind, name, icon, color, running, busy, url }`. `kind` is `local` or `remote`; `busy` says what is happening to it, or is empty. |
| `onChange(handler)` | Runs when `data` or the Instances may have changed. |
| `onShow(handler)` | Runs each time the page is opened. |
| `call(action, payload)` | Asks the shell part. Rejects with its error, including `code`. |
| `startInstance(id)`, `openInstance(id)` | As the buttons on an Instance do. |
| `createInstance()`, `cloneInstance({ id, name })`, `addRemoteInstance()` | Open the Launcher's own dialogs. |
| `openDialog({ title, html })` | A dialog of your own. Returns `{ element, close }`. |
| `instanceIcon({ icon, busy, color })` | The icon an Instance has everywhere else, as an element. |
| `notify(message, type)` | A short notice; `type` is `info` or `error`. |

Load styles and other files relative to the module: `new URL("./page.css", import.meta.url)`. The Launcher's own classes, such as `section`, `button` and `dm-text-input`, work in a page. Give your own a prefix. Text that did not come from you belongs in `textContent`, or has to be escaped.

### The shell part

`shell/index.js` is a CommonJS module that runs in the Launcher's main process, with Node.js.

```js
module.exports = (launcher) => {
  const count = async () => (await launcher.instances()).filter((instance) => instance.state === 'running').length;
  launcher.on('state', async () => launcher.publish(await count()));
  return { actions: { count } };
};
```

It may return `actions`, which the page can call; `stop`, which runs when the plugin is turned off, updated or removed; and `remove`, which takes back what it changed elsewhere. `remove` runs before `stop`, and only if the plugin is on. If it fails, the plugin stays and the user sees the error message, so say what to do.

Starting and stopping may take 30 seconds each, an event handler one minute, and `remove` five. Then the Launcher goes on without the answer.

| `launcher` | |
| --- | --- |
| `read()`, `write(value)` | Its saved JSON, an object. `{}` until something is saved. Survives updates, goes with the plugin. |
| `publish(data)` | Hands data to its page. |
| `on(event, handler)` | Follows what happens, see below. |
| `state()` | The Launcher's last known state, as the interface has it. |
| `refresh()` | Looks at Docker again now. |
| `instances()` | Every Instance as it is now: `{ id, kind, name, state, url }`. `state` is Docker's, such as `running`, and empty for a remote Instance. |
| `connect(id)` | Signs in to an Instance with its saved login. Returns `{ label, post(path, payload, timeoutMs) }` for its Web UI API. |
| `docker()` | The Launcher's Docker connection. Its `docker` is a [Dockerode](https://github.com/apocas/dockerode) client. |
| `log(...values)` | Writes to the Launcher's log. |

| Event | |
| --- | --- |
| `state` | Something changed. Comes often: keep it quick. |
| `instance-renamed` | `{ id }` |
| `instance-removed` | `{ id, connect }`. `connect()` still reaches a remote Instance that was removed here. |
| `instance-moved` | `{ id, connect }`. A remote Instance has a new address; `connect()` reaches the old one. |
| `instance-cloned` | `{ id, sourceId }`. The clone starts after your handler is done. If it fails, the clone is dropped. |

An Instance's `id` is `local:<container>` or `remote:<id>`, the same in both parts.

### Try it

Link your folder into the plugins folder, under your GitHub name, and restart the Launcher once:

```bash
mkdir -p ~/.config/a0-launcher/plugins/you
ln -s "$PWD" ~/.config/a0-launcher/plugins/you/your-plugin
```

After a change, turn the plugin off and on. On macOS the folder is `~/Library/Application Support/a0-launcher/plugins`, on Windows `%APPDATA%\a0-launcher\plugins`.

### Publish it

Push it to a public GitHub repository and add this badge to its README, with your owner and repository in both places. The badge is what puts it into the community index.

```markdown
[![A0 Launcher Plugin](https://api.agent-zero.ai/launcher/plugins/badge.svg?repo=OWNER/REPO)](https://www.agent-zero.ai/p/launcher/plugins/?repo=OWNER/REPO)
```

[Topology](https://github.com/agent0ai/a0-launcher-topology) is a complete example.
