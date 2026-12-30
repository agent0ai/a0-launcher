const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { test } = require('node:test');
const tar = require('tar-stream');

const { download, parseSource, unpack } = require('./github');
const { PluginHost } = require('./host');

const MANIFEST = { title: 'Notes', description: 'Keeps notes.', version: '1.0' };
const SHELL = `
const { word } = require('./word');
module.exports = async (launcher) => {
  launcher.on('state', (state) => launcher.publish(word + state));
  return {
    actions: {
      save: async (text) => { await launcher.write({ text }); return launcher.read(); },
      fail: async () => { throw Object.assign(new Error('No room'), { code: 'FULL' }); }
    },
    stop: () => launcher.instances('stopped'),
    remove: () => launcher.instances('removed')
  };
};`;
const FILES = { 'plugin.json': JSON.stringify(MANIFEST), 'app/index.js': 'export default () => {};', 'shell/index.js': SHELL, 'shell/word.js': "exports.word = 'one ';" };

async function writeAll(folder, files) {
  for (const [name, text] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(folder, name)), { recursive: true });
    await fs.writeFile(path.join(folder, name), text);
  }
}

// `repository` is what GitHub has now: its files, and the commit they belong to.
async function withHost(run, options = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'a0-plugins-'));
  const repository = { files: { ...FILES }, revision: 'aaaaaaaaaa' };
  const seen = { calls: [], data: [], asked: [], lists: 0 };
  const host = new PluginHost({
    root,
    version: '1.12',
    services: { instances: (value) => seen.calls.push(value) },
    confirm: async (plugin) => { seen.asked.push(plugin); return options.accept !== false; },
    onList: () => { seen.lists += 1; },
    onData: (update) => seen.data.push(update),
    download: async (_source, folder) => { await writeAll(folder, repository.files); return repository.revision; },
    ...options.host
  });
  try {
    await host.start();
    await run({ host, root, repository, seen });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

const exists = (file) => fs.stat(file).then(() => true, () => false);

test('a plugin is named by its repository, however it is written', () => {
  for (const text of ['Owner/Repo', 'https://github.com/Owner/Repo', 'github.com/owner/repo.git', 'git@github.com:owner/repo.git', 'https://github.com/owner/repo/?tab=readme#top']) {
    assert.deepEqual(parseSource(text), { name: 'owner/repo', ref: '' }, text);
  }
  assert.deepEqual(parseSource('owner/repo@v1.2'), { name: 'owner/repo', ref: 'v1.2' });
  assert.deepEqual(parseSource('owner/repo@feature/x'), { name: 'owner/repo', ref: 'feature/x' });
  for (const text of ['', 'repo', '../repo', 'owner/..', 'owner/.data', 'owner/repo@../x', 'https://example.com/owner/repo', 'owner/repo/tree/main']) {
    assert.throws(() => parseSource(text), { code: 'PLUGIN_SOURCE_INVALID' }, text);
  }
});

async function archiveOf(entries) {
  const pack = tar.pack();
  for (const [header, text] of entries) pack.entry(header, text);
  pack.finalize();
  const chunks = [];
  for await (const chunk of pack) chunks.push(chunk);
  return zlib.gzipSync(Buffer.concat(chunks));
}

test('only plain files inside the plugin are unpacked', async () => {
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'a0-unpack-'));
  try {
    const top = 'Owner-my-repo-abc1234';
    const commit = await unpack(await archiveOf([
      [{ name: `${top}/plugin.json` }, '{}'],
      [{ name: `${top}/app/index.js` }, 'x'],
      [{ name: `${top}/keys`, type: 'symlink', linkname: '/etc/passwd' }]
    ]), folder);
    assert.equal(commit, 'abc1234');
    assert.deepEqual((await fs.readdir(folder)).sort(), ['app', 'plugin.json']);
    await assert.rejects(unpack(await archiveOf([[{ name: `${top}/../../out` }, 'x']]), folder), { code: 'PLUGIN_ARCHIVE_INVALID' });
    await assert.rejects(unpack(Buffer.from('not a tarball'), folder), { code: 'PLUGIN_ARCHIVE_INVALID' });
  } finally {
    await fs.rm(folder, { recursive: true, force: true });
  }
});

test('GitHub problems are told apart', async () => {
  const answer = (status) => download({ name: 'a/b', ref: '' }, '/nowhere', { fetch: async () => new Response('', { status }) });
  await assert.rejects(answer(404), /no public repository a\/b/);
  await assert.rejects(answer(403), /too many requests/);
  await assert.rejects(download({ name: 'a/b', ref: '' }, '/nowhere', { fetch: async () => { throw new Error('offline'); } }), /cannot be reached/);
});

test('a plugin runs only after a yes to exactly what was downloaded', async () => {
  await withHost(async ({ host, root, seen }) => {
    assert.deepEqual(await host.install('owner/repo'), { installed: false });
    assert.deepEqual([seen.asked[0].name, seen.asked[0].title, seen.asked[0].revision], ['owner/repo', 'Notes', 'aaaaaaaaaa']);
    assert.deepEqual([host.list(), await exists(path.join(root, 'owner/repo'))], [[], false]);
    assert.deepEqual(await fs.readdir(path.join(root, '.staging')), []);
  }, { accept: false });

  await withHost(async ({ host, seen }) => {
    assert.equal((await host.install('Owner/Repo')).installed, true);
    const [plugin] = host.list();
    assert.deepEqual([plugin.name, plugin.enabled, plugin.error, plugin.local, plugin.revision], ['owner/repo', true, '', false, 'aaaaaaa']);
    await host.emit('state', 1);
    assert.deepEqual(seen.data, [{ name: 'owner/repo', data: 'one 1' }]);
    assert.deepEqual(await host.call('owner/repo', 'save', 'hi'), { text: 'hi' });
    await assert.rejects(host.call('owner/repo', 'fail'), { code: 'FULL' });
    for (const action of ['toString', 'constructor', 'nothing']) await assert.rejects(host.call('owner/repo', action), { code: 'PLUGIN_ACTION_UNKNOWN' });
    await assert.rejects(host.install('owner/repo'), { code: 'PLUGIN_INSTALLED' });
  });
});

test('an update brings new code, keeps the data and moves the page', async () => {
  await withHost(async ({ host, repository, seen }) => {
    await host.install('owner/repo');
    await host.call('owner/repo', 'save', 'kept');
    const before = host.list()[0].page;
    assert.deepEqual(await host.update('owner/repo'), { updated: false, newest: true });
    assert.equal(seen.asked.length, 1);

    Object.assign(repository, { revision: 'bbbbbbbbbb', files: { ...FILES, 'shell/word.js': "exports.word = 'two ';" } });
    assert.equal((await host.update('owner/repo')).updated, true);
    assert.deepEqual([seen.asked[1].replaces, seen.asked[1].revision], ['aaaaaaaaaa', 'bbbbbbbbbb'], 'new code is asked about too');
    await host.emit('state', 2);
    assert.equal(seen.data.at(-1).data, 'two 2');
    assert.notEqual(host.list()[0].page, before);
    assert.deepEqual(await host.get('owner/repo').actions.save('new'), { text: 'new' });

    Object.assign(repository, { revision: 'cccccccccc', files: { 'README.md': 'no plugin any more' } });
    await assert.rejects(host.update('owner/repo'), { code: 'PLUGIN_MANIFEST_INVALID' });
    await host.emit('state', 3);
    assert.equal(seen.data.at(-1).data, 'two 3', 'the old version goes on');
  });
});

test('off means not running, and it is remembered', async () => {
  await withHost(async ({ host, root, seen }) => {
    await host.install('owner/repo');
    await host.setEnabled('owner/repo', false);
    assert.deepEqual([seen.calls, host.list()[0].page], [['stopped'], '']);
    await host.emit('state', 1);
    assert.deepEqual(seen.data, []);
    await assert.rejects(host.call('owner/repo', 'save'), { code: 'PLUGIN_ACTION_UNKNOWN' });

    const next = new PluginHost({ root, version: '1.12', services: {}, confirm: null });
    await next.start();
    assert.equal(next.list()[0].enabled, false);
  });
});

test('removing lets the plugin clean up and leaves nothing behind', async () => {
  await withHost(async ({ host, root, seen }) => {
    await host.install('owner/repo');
    await host.call('owner/repo', 'save', 'x');
    await host.remove('owner/repo');
    assert.deepEqual(seen.calls, ['removed', 'stopped']);
    assert.deepEqual([host.list(), await exists(path.join(root, 'owner/repo')), await exists(host.dataFile('owner/repo'))], [[], false, false]);
  });
});

test('a no to an update, or files that cannot be moved, leave the old version running', async () => {
  const options = {};
  await withHost(async ({ host, root, repository, seen }) => {
    await host.install('owner/repo');
    repository.revision = 'bbbbbbbbbb';
    options.accept = false;
    assert.deepEqual(await host.update('owner/repo'), { updated: false });
    assert.deepEqual(seen.calls, [], 'it was not even stopped');

    options.accept = true;
    host.place = async () => { throw new Error('busy'); };
    await assert.rejects(host.update('owner/repo'), /busy/);
    await host.emit('state', 1);
    assert.equal(seen.data.at(-1).data, 'one 1');
    assert.deepEqual([host.list()[0].revision, await exists(path.join(root, 'owner/repo'))], ['aaaaaaa', true]);
  }, options);
});

test('a folder that is already there is never replaced by a download', async () => {
  await withHost(async ({ host, root }) => {
    await writeAll(path.join(root, 'owner', 'repo'), { 'mine.txt': 'unsaved work' });
    await assert.rejects(host.install('owner/repo'), { code: 'PLUGIN_FOLDER_EXISTS' });
    assert.equal(await exists(path.join(root, 'owner/repo/mine.txt')), true);
  });
});

test('a plugin that cannot clean up stays until it is removed anyway', async () => {
  await withHost(async ({ host, repository }) => {
    repository.files['shell/index.js'] = "module.exports = () => ({ remove: () => { throw new Error('Docker is off.'); } });";
    await host.install('owner/repo');
    assert.deepEqual(await host.remove('owner/repo'), { removed: false, problem: 'Docker is off.' });
    assert.equal(host.list()[0].running, true);
    assert.deepEqual(await host.remove('owner/repo', true), { removed: true });
    assert.deepEqual(host.list(), []);
  });
});

test('a clone does not start when a plugin could not prepare it', async () => {
  await withHost(async ({ host, repository }) => {
    repository.files['shell/index.js'] = "module.exports = (launcher) => { for (const event of ['instance-cloned', 'state']) launcher.on(event, () => { throw new Error('no'); }); };";
    await host.install('owner/repo');
    await host.emit('state', 1);
    await assert.rejects(host.emit('instance-cloned', {}), /Notes could not prepare the clone: no/);
  });
});

test('a plugin that never answers holds up nobody', async () => {
  const patience = { start: 20, stop: 20, event: 20, remove: 20 };
  await withHost(async ({ host, root, seen }) => {
    const never = 'new Promise(() => {})';
    await writeAll(path.join(root, 'a', 'hangs'), { ...FILES, 'shell/index.js': `module.exports = (launcher) => ${never}.then(launcher);` });
    await writeAll(path.join(root, 'b', 'stuck'), { ...FILES, 'shell/index.js': `module.exports = () => ({ stop: () => ${never} });` });
    await writeAll(path.join(root, 'c', 'good'), FILES);
    await host.start();
    const [hangs, stuck, good] = host.list();
    assert.match(hangs.error, /could not start: No answer within/);
    assert.deepEqual([stuck.error, good.error], ['', '']);
    await host.setEnabled('b/stuck', false);
    await host.emit('state', 1);
    assert.equal(seen.data.length, 1);
  }, { host: { patience } });
});

test('without plugins they are listed but do not run, so one can be switched off', async () => {
  await withHost(async ({ host, root, seen }) => {
    await writeAll(path.join(root, 'a', 'plugin'), FILES);
    await host.start();
    const [plugin] = host.list();
    assert.deepEqual([plugin.enabled, plugin.running, plugin.page], [true, false, '']);
    assert.match(plugin.warning, /started without plugins/);
    await host.setEnabled('a/plugin', false);
    assert.equal(host.list()[0].enabled, false);
    await host.emit('state', 1);
    assert.deepEqual(seen.data, []);
  }, { host: { paused: true } });
});

test('an install record counts only for the folder it was written for', async () => {
  await withHost(async ({ host, root }) => {
    const record = (source, revision) => ({ ...FILES, '.install.json': JSON.stringify({ source, revision, enabled: 'x' }) });
    await writeAll(path.join(root, 'a', 'copied'), record('b/original', 'aaaaaaaaaa'));
    await writeAll(path.join(root, 'a', 'odd'), record('a/odd', 5));
    await host.start();
    assert.deepEqual(host.list().map((plugin) => [plugin.local, plugin.own, plugin.enabled]), [[true, true, true], [true, true, true]]);
  });
});

test('your own folder can be linked in, and removing it only takes the link', async () => {
  await withHost(async ({ host, root }) => {
    const mine = path.join(root, '.mine');
    await writeAll(mine, FILES);
    await fs.mkdir(path.join(root, 'me'), { recursive: true });
    await fs.symlink(mine, path.join(root, 'me', 'notes'));
    await host.start();
    assert.deepEqual([host.list()[0].name, host.list()[0].local, host.list()[0].error], ['me/notes', true, '']);
    await assert.rejects(host.update('me/notes'), { code: 'PLUGIN_LOCAL' });
    await host.remove('me/notes');
    assert.equal(await exists(path.join(mine, 'plugin.json')), true);

    await writeAll(path.join(root, 'me', 'draft'), FILES);
    await host.start();
    await assert.rejects(host.remove('me/draft'), /This folder is yours/);
    assert.equal(await exists(path.join(root, 'me', 'draft', 'plugin.json')), true);
  });
});

test('a broken plugin says so and the others run', async () => {
  await withHost(async ({ host, root, seen }) => {
    await writeAll(path.join(root, 'a', 'broken'), { ...FILES, 'shell/index.js': "throw new Error('oh no');" });
    await writeAll(path.join(root, 'a', 'empty'), { 'plugin.json': '{}' });
    await writeAll(path.join(root, 'b', 'good'), FILES);
    await host.start();
    const [broken, empty, good] = host.list();
    assert.match(broken.error, /could not start: oh no/);
    assert.match(empty.error, /needs a title and a description/);
    await assert.rejects(host.remove('a/empty'), /This folder is yours/);
    assert.deepEqual([broken.page, empty.page, good.error], ['', '', '']);
    await host.emit('state', 1);
    assert.equal(seen.data.length, 1);
  });
});

test('a thumbnail and up to five screenshots are found by their place and size', async () => {
  await withHost(async ({ host, repository, seen }) => {
    const numbered = Object.fromEntries([10, 2, 1, 3, 4, 5].map((number) => [`screenshots/${number}.png`, 'x']));
    Object.assign(repository.files, numbered, {
      'thumbnail.webp': 'picture',
      'screenshots/0-huge.png': 'x'.repeat(2 * 1024 * 1024 + 1),
      'screenshots/0-script.svg': '<svg/>',
      'screenshots/notes.md': 'x'
    });
    await host.install('owner/repo');
    assert.deepEqual(seen.asked[0].screenshots.map((file) => path.basename(file)), ['1.png', '2.png', '3.png', '4.png', '5.png']);
    assert.equal(host.list()[0].thumbnail, `data:image/webp;base64,${Buffer.from('picture').toString('base64')}`);

    Object.assign(repository, { revision: 'bbbbbbbbbb', files: { ...FILES, 'thumbnail.png': 'x'.repeat(20 * 1024 + 1) } });
    await host.update('owner/repo');
    assert.equal(host.list()[0].thumbnail, '', 'too large');
  });
});

test('a version wish only warns', async () => {
  await withHost(async ({ host }) => {
    assert.equal(host.warning({ launcher: '>=1.12' }), '');
    assert.equal(host.warning({ launcher: '>=1.10, <2' }), '');
    assert.equal(host.warning({ launcher: '' }), '');
    assert.equal(host.warning({ launcher: '>=2' }), 'It asks for Launcher >=2. This is 1.12.');
  });
});

test('only the app folder of a running plugin is served', async () => {
  await withHost(async ({ host, root }) => {
    await host.install('owner/repo');
    const { page } = host.list()[0];
    const base = page.slice(0, -'app/index.js'.length);
    assert.equal(host.asset(page), path.join(root, 'owner/repo/app/index.js'));
    for (const wrong of [`${base}shell/index.js`, `${base}plugin.json`, `${base}app/../shell/index.js`, `${base}app`, '/plugins/owner/repo/old/app/index.js', '/plugins']) {
      assert.equal(host.asset(wrong), '', wrong);
    }
    await host.setEnabled('owner/repo', false);
    assert.equal(host.asset(page), '');
  });
});
