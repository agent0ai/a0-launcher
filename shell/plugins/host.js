const path = require('node:path');
const fs = require('node:fs/promises');
const semver = require('semver');
const github = require('./github');

const { parseSource, pluginError, pluginName } = github;

const MANIFEST = 'plugin.json';
const RECORD = '.install.json'; // where an installed plugin came from, and its commit there
const PAGE = 'app/index.js';
const SHELL = 'shell/index.js';
const MAX_MANIFEST_BYTES = 32 * 1024;
const PICTURE = /\.(?:png|jpe?g|webp)$/iu;
const MAX_THUMBNAIL_BYTES = 20 * 1024;
const MAX_SCREENSHOT_BYTES = 2 * 1024 * 1024;
const MAX_SCREENSHOTS = 5;
const PATIENCE_MS = { start: 30000, stop: 30000, event: 60000, remove: 5 * 60000 };

async function readJson(file, fallback = {}) {
  try {
    const value = JSON.parse(await fs.readFile(file, 'utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(`${file}.new`, JSON.stringify(value, null, 2));
  await fs.rename(`${file}.new`, file);
}

// Windows refuses to move a folder while a scanner or an editor still has a file of it open.
async function move(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fs.rename(from, to);
    } catch (error) {
      if (attempt >= 10 || !['EACCES', 'EBUSY', 'EPERM'].includes(error.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

function deleteFolder(folder) {
  return fs.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

// A plugin that never answers must not hold up the others.
async function within(ms, run) {
  let timer;
  const late = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(pluginError(`No answer within ${Math.ceil(ms / 1000)} seconds.`, 'PLUGIN_TIMEOUT')), ms);
  });
  try {
    return await Promise.race([Promise.resolve().then(run), late]);
  } finally {
    clearTimeout(timer);
  }
}

// Where an installed plugin came from. A folder without a fitting record is the user's own.
async function readRecord(name, folder) {
  const { source, revision } = await readJson(path.join(folder, RECORD));
  try {
    return parseSource(source).name === name && typeof revision === 'string' ? { source, revision } : {};
  } catch {
    return {};
  }
}

async function isFile(file) {
  return fs.stat(file).then((stat) => stat.isFile(), () => false);
}

function oneLine(value, limit) {
  return typeof value === 'string' ? value.replace(/[\p{Cc}\s]+/gu, ' ').trim().slice(0, limit) : '';
}

// The files of a folder that can be shown as they are, by name.
async function picturesIn(folder, limit) {
  const names = (await fs.readdir(folder).catch(() => [])).filter((name) => PICTURE.test(name));
  names.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  const files = names.map((name) => path.join(folder, name));
  const sizes = await Promise.all(files.map((file) => fs.stat(file).then((stat) => (stat.isFile() ? stat.size : 0), () => 0)));
  return files.filter((_file, index) => sizes[index] > 0 && sizes[index] <= limit);
}

async function pictureData(file) {
  if (!file) return '';
  const type = path.extname(file).slice(1).toLowerCase().replace('jpg', 'jpeg');
  return `data:image/${type};base64,${await fs.readFile(file, 'base64')}`;
}

async function readManifest(folder) {
  const file = path.join(folder, MANIFEST);
  const size = await fs.stat(file).then((stat) => stat.size, () => 0);
  const raw = size && size <= MAX_MANIFEST_BYTES ? await readJson(file, null) : null;
  if (!size) throw pluginError(`This is not a Launcher plugin: it has no ${MANIFEST}.`, 'PLUGIN_MANIFEST_INVALID');
  const title = oneLine(raw?.title, 80);
  const description = oneLine(raw?.description, 300);
  if (!title || !description) {
    throw pluginError('This is not a Launcher plugin: its plugin.json needs a title and a description.', 'PLUGIN_MANIFEST_INVALID');
  }
  const hasPage = await isFile(path.join(folder, PAGE));
  const hasShell = await isFile(path.join(folder, SHELL));
  if (!hasPage && !hasShell) {
    throw pluginError(`This is not a Launcher plugin: it has neither ${PAGE} nor ${SHELL}.`, 'PLUGIN_MANIFEST_INVALID');
  }
  return {
    title,
    description,
    version: oneLine(raw.version, 40),
    launcher: oneLine(raw.launcher, 80),
    icon: /^[a-z0-9_]{1,40}$/u.test(raw.icon) ? raw.icon : 'extension',
    disabled: raw.disabled === true,
    thumbnail: (await picturesIn(folder, MAX_THUMBNAIL_BYTES)).find((file) => /^thumbnail\./iu.test(path.basename(file))) || '',
    screenshots: (await picturesIn(path.join(folder, 'screenshots'), MAX_SCREENSHOT_BYTES)).slice(0, MAX_SCREENSHOTS),
    hasPage,
    hasShell
  };
}

// Plugins run in the Launcher's own process with everything it may do, so nothing gets
// in without `confirm`, and one that fails is reported instead of taking the others along.
class PluginHost {
  constructor({ root, version, services, confirm, onList = () => {}, onData = () => {}, download = github.download, paused = false, patience = PATIENCE_MS }) {
    this.root = root;
    this.version = version;
    this.services = services;
    this.confirm = confirm;
    this.onList = onList;
    this.onData = onData;
    this.download = download;
    this.paused = paused; // plugins are listed, so one can be switched off or removed, but none runs
    this.patience = patience;
    this.plugins = new Map();
    this.changes = Promise.resolve();
  }

  // Installing, switching and removing never overlap.
  change(run) {
    const result = this.changes.then(run);
    this.changes = result.catch(() => {});
    return result.finally(() => this.onList(this.list()));
  }

  start() {
    return this.change(async () => {
      await deleteFolder(path.join(this.root, '.staging'));
      await Promise.all((await this.found()).map(([name, folder]) => this.add(name, folder)));
    });
  }

  async found() {
    const folders = async (folder) => (await fs.readdir(folder).catch(() => [])).filter((entry) => !entry.startsWith('.'));
    const found = [];
    for (const owner of await folders(this.root)) {
      for (const repo of await folders(path.join(this.root, owner))) {
        found.push([pluginName(`${owner}/${repo}`), path.join(this.root, owner, repo)]);
      }
    }
    return found.filter(([name]) => name).sort();
  }

  folder(name) {
    return path.join(this.root, ...name.split('/'));
  }

  dataFile(name) {
    return path.join(this.root, '.data', ...name.split('/'), 'data.json');
  }

  switches() {
    return readJson(path.join(this.root, '.switches.json'));
  }

  async setSwitch(name, value) {
    const switches = await this.switches();
    if (value === undefined) delete switches[name];
    else switches[name] = value;
    await writeJson(path.join(this.root, '.switches.json'), switches);
  }

  async add(name, folder = this.folder(name)) {
    const plugin = { name, folder, enabled: false, error: '', listeners: [], actions: {}, data: null };
    this.plugins.set(name, plugin);
    try {
      Object.assign(plugin, await readRecord(name, plugin.folder));
      plugin.own = !plugin.source && !(await fs.lstat(plugin.folder)).isSymbolicLink();
      plugin.manifest = await readManifest(plugin.folder);
      plugin.thumbnail = await pictureData(plugin.manifest.thumbnail);
      plugin.enabled = (await this.switches())[name] ?? !plugin.manifest.disabled;
      if (plugin.enabled) await this.load(plugin);
    } catch (error) {
      plugin.error = error?.message || 'This plugin could not be read.';
    }
    return plugin;
  }

  // The page is served under a new address each time, so no old module is reused.
  async load(plugin) {
    plugin.error = '';
    if (this.paused) return;
    plugin.loadId = `${plugin.revision?.slice(0, 7) || 'local'}-${Date.now().toString(36)}`;
    if (!plugin.manifest.hasShell) return;
    try {
      const activate = require(await this.freshEntry(plugin));
      if (typeof activate !== 'function') throw new Error(`${SHELL} has to export a function.`);
      const { actions = {}, stop, remove } = await within(this.patience.start, () => activate(this.launcherFor(plugin))) || {};
      Object.assign(plugin, { actions, stop, remove });
    } catch (error) {
      console.error(`[plugins] ${plugin.name} could not start`, error);
      await this.unload(plugin);
      plugin.error = `It could not start: ${error?.message || error}`;
    }
  }

  async unload(plugin) {
    try {
      if (plugin.stop) await within(this.patience.stop, plugin.stop);
    } catch (error) {
      console.error(`[plugins] ${plugin.name} did not stop cleanly`, error);
    }
    Object.assign(plugin, { listeners: [], actions: {}, stop: null, remove: null, data: null, loadId: '' });
  }

  async freshEntry(plugin) {
    const folder = await fs.realpath(plugin.folder);
    for (const file of Object.keys(require.cache)) {
      if (file.startsWith(folder + path.sep)) delete require.cache[file];
    }
    return path.join(folder, SHELL);
  }

  // What a plugin's shell half gets to work with. One that was unloaded is no longer heard.
  launcherFor(plugin) {
    const { loadId } = plugin;
    const file = this.dataFile(plugin.name);
    return Object.freeze({
      ...this.services,
      name: plugin.name,
      read: () => readJson(file),
      write: (value) => writeJson(file, value),
      on: (event, handler) => { if (plugin.loadId === loadId) plugin.listeners.push([event, handler]); },
      publish: (data) => {
        if (plugin.loadId !== loadId) return;
        plugin.data = data;
        this.onData({ name: plugin.name, data });
      },
      log: (...values) => console.log(`[plugins] ${plugin.name}`, ...values)
    });
  }

  // Tells every plugin about an event and waits until all are done with it. A plugin that
  // could not prepare a clone stops it: the clone would act on what belongs to its source.
  async emit(event, payload) {
    let failure = null;
    for (const plugin of this.plugins.values()) {
      for (const [wanted, handler] of plugin.listeners) {
        if (wanted !== event) continue;
        try {
          await within(this.patience.event, () => handler(payload));
        } catch (error) {
          console.error(`[plugins] ${plugin.name} failed on ${event}`, error);
          failure ||= pluginError(`${plugin.manifest.title} could not prepare the clone: ${error?.message || error}`, 'PLUGIN_EVENT_FAILED');
        }
      }
    }
    if (failure && event === 'instance-cloned') throw failure;
  }

  get(name) {
    const plugin = this.plugins.get(pluginName(name));
    if (!plugin) throw pluginError('This plugin is not installed.', 'PLUGIN_NOT_FOUND');
    return plugin;
  }

  async call(name, action, payload) {
    const plugin = this.get(name);
    if (!Object.hasOwn(plugin.actions, action)) throw pluginError(`${plugin.manifest?.title || plugin.name} cannot do that now.`, 'PLUGIN_ACTION_UNKNOWN');
    return await plugin.actions[action](payload);
  }

  // Downloads next to the plugins, so putting it in place is a single rename.
  async staged(source, use) {
    await fs.mkdir(path.join(this.root, '.staging'), { recursive: true });
    const work = await fs.mkdtemp(path.join(this.root, '.staging', 'plugin-'));
    const folder = path.join(work, 'new');
    try {
      await fs.mkdir(folder);
      const revision = await this.download(source, folder);
      return await use({ folder, revision, replaced: path.join(work, 'old'), manifest: await readManifest(folder) });
    } finally {
      await deleteFolder(work);
    }
  }

  async place(source, { folder, revision, replaced }) {
    const target = this.folder(source.name);
    await writeJson(path.join(folder, RECORD), { source: `${source.name}${source.ref ? `@${source.ref}` : ''}`, revision });
    await fs.mkdir(path.dirname(target), { recursive: true });
    let moved = false;
    try {
      moved = await move(target, replaced).then(() => true, (error) => {
        if (error.code === 'ENOENT') return false;
        throw error;
      });
      await move(folder, target);
    } catch (error) {
      console.error(`[plugins] ${source.name} could not be put in place`, error);
      if (moved) await move(replaced, target);
      throw pluginError('The files of this plugin could not be moved into place. They may be open in another program.', 'PLUGIN_MOVE_FAILED');
    }
  }

  // Asks the user about the files that were just downloaded.
  approved({ name }, { manifest, revision }, owner, replaces = null) {
    return this.confirm({ name, revision, replaces, warning: this.warning(manifest), ...manifest }, owner);
  }

  install(text, owner) {
    return this.change(async () => {
      const source = parseSource(text);
      if (this.plugins.has(source.name)) throw pluginError(`${source.name} is already installed.`, 'PLUGIN_INSTALLED');
      if (await fs.lstat(this.folder(source.name)).catch(() => null)) {
        throw pluginError(`There is already a folder for ${source.name} among the plugins. Restart the Launcher to use it, or move it away.`, 'PLUGIN_FOLDER_EXISTS');
      }
      return this.staged(source, async (staged) => {
        if (!await this.approved(source, staged, owner)) return { installed: false };
        await this.place(source, staged);
        await this.setSwitch(source.name, undefined);
        const { error } = await this.add(source.name);
        return { installed: true, title: staged.manifest.title, error };
      });
    });
  }

  update(name, owner) {
    return this.change(async () => {
      const plugin = this.get(name);
      if (!plugin.source) throw pluginError('This plugin is a folder of yours. Change its files instead.', 'PLUGIN_LOCAL');
      const source = parseSource(plugin.source);
      return this.staged(source, async (staged) => {
        if (staged.revision === plugin.revision) return { updated: false, newest: true };
        if (!await this.approved(source, staged, owner, plugin.revision)) return { updated: false };
        await this.unload(plugin);
        try {
          await this.place(source, staged);
        } catch (error) {
          if (plugin.enabled) await this.load(plugin);
          throw error;
        }
        const { error, manifest } = await this.add(plugin.name);
        return { updated: true, version: manifest?.version || '', error };
      });
    });
  }

  setEnabled(name, enabled) {
    return this.change(async () => {
      const plugin = this.get(name);
      if (!plugin.manifest) throw pluginError(plugin.error, 'PLUGIN_MANIFEST_INVALID');
      await this.setSwitch(plugin.name, enabled);
      if (plugin.enabled) await this.unload(plugin);
      plugin.enabled = enabled;
      plugin.error = '';
      if (enabled) await this.load(plugin);
      return { enabled, error: plugin.error };
    });
  }

  // A plugin first takes back what it set up in Instances. If it cannot, it stays, so the
  // user can try again later, or remove it with `anyway`.
  remove(name, anyway = false) {
    return this.change(async () => {
      const plugin = this.get(name);
      if (plugin.own) {
        throw pluginError('This folder is yours, so the Launcher does not delete it. Move it out of the plugins folder instead.', 'PLUGIN_LOCAL');
      }
      try {
        if (plugin.remove) await within(this.patience.remove, plugin.remove);
      } catch (error) {
        console.error(`[plugins] ${plugin.name} could not clean up`, error);
        if (!anyway) return { removed: false, problem: error?.message || 'It could not clean up.' };
      }
      await this.unload(plugin);
      await deleteFolder(plugin.folder); // of your own folder, only the link to it
      await deleteFolder(path.dirname(this.dataFile(plugin.name)));
      await this.setSwitch(plugin.name, undefined);
      this.plugins.delete(plugin.name);
      return { removed: true };
    });
  }

  warning({ launcher }) {
    const range = launcher.replace(/\s*,\s*/gu, ' ');
    const version = semver.coerce(this.version);
    return !range || !version || !semver.validRange(range) || semver.satisfies(version, range)
      ? ''
      : `It asks for Launcher ${launcher}. This is ${this.version}.`;
  }

  list() {
    return [...this.plugins.values()].map(({ name, manifest, thumbnail, enabled, error, source, own, revision, loadId, data }) => ({
      name,
      title: manifest?.title || name,
      description: manifest?.description || '',
      version: manifest?.version || '',
      icon: manifest?.icon || 'extension',
      thumbnail: thumbnail || '',
      enabled,
      error,
      warning: !manifest || !enabled ? '' : this.paused ? 'Not running: the Launcher was started without plugins.' : this.warning(manifest),
      local: !source,
      own: own === true,
      running: !!loadId,
      revision: revision?.slice(0, 7) || '',
      page: manifest?.hasPage && loadId && !error ? `/plugins/${name}/${loadId}/${PAGE}` : '',
      data
    }));
  }

  // The file behind `/plugins/<owner>/<repo>/<load>/app/...`. Only a running plugin's
  // `app` folder is served.
  asset(pathname) {
    const [, folder, owner, repo, loadId, ...rest] = pathname.split('/');
    const plugin = folder === 'plugins' ? this.plugins.get(`${owner}/${repo}`) : null;
    if (!plugin?.loadId || plugin.loadId !== loadId || rest[0] !== 'app') return '';
    const root = path.join(plugin.folder, 'app');
    const file = path.resolve(plugin.folder, ...rest);
    return file.startsWith(root + path.sep) ? file : '';
  }
}

module.exports = { PluginHost, readManifest };
