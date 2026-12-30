const path = require('node:path');
const fs = require('node:fs/promises');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const tar = require('tar-stream');

const MAX_ARCHIVE_BYTES = 32 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 128 * 1024 * 1024;
const MAX_FILES = 5000;
const TIMEOUT_MS = 60000;

function pluginError(message, code = 'PLUGIN_ERROR') {
  return Object.assign(new Error(message), { code });
}

// `owner/repo`, optionally `@ref`, or the address of the repository. GitHub ignores
// case, so the name a plugin is known by is lowercase.
function parseSource(value) {
  const text = String(value || '').trim()
    .replace(/^(?:github:|git@github\.com:|(?:https?:\/\/)?(?:www\.)?github\.com\/)/iu, '')
    .replace(/[?#].*$/u, '');
  const [, repo, ref = ''] = /^([^/@]+\/[^/@]+)(?:\/?|@(.+))$/u.exec(text) || [];
  const name = pluginName(String(repo || '').replace(/\.git$/iu, ''));
  if (!name || (ref && !/^(?!.*\.\.)[\w][\w./-]{0,199}$/u.test(ref))) {
    throw pluginError('Enter a GitHub repository, such as owner/repository.', 'PLUGIN_SOURCE_INVALID');
  }
  return { name, ref };
}

function pluginName(value) {
  const text = String(value || '').toLowerCase();
  return /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?\/(?!\.)[a-z0-9_.-]{1,100}$/u.test(text) ? text : '';
}

// The repository as GitHub packs it, unpacked into `folder`. Returns its commit.
async function download({ name, ref }, folder, { fetch = globalThis.fetch } = {}) {
  let response;
  try {
    response = await fetch(`https://api.github.com/repos/${name}/tarball/${ref ? encodeURIComponent(ref) : ''}`, {
      headers: { 'User-Agent': 'a0-launcher', Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch {
    throw pluginError('GitHub cannot be reached.', 'PLUGIN_DOWNLOAD_FAILED');
  }
  if (response.status === 404) {
    throw pluginError(`There is no public repository ${name}${ref ? ` with ${ref}` : ''} on GitHub.`, 'PLUGIN_NOT_FOUND');
  }
  if (response.status === 403 || response.status === 429) {
    throw pluginError('GitHub has had too many requests from here. Try again in an hour.', 'PLUGIN_DOWNLOAD_FAILED');
  }
  if (!response.ok) throw pluginError(`GitHub answered ${response.status} for ${name}.`, 'PLUGIN_DOWNLOAD_FAILED');
  const chunks = [];
  try {
    for await (const chunk of limited(response.body, MAX_ARCHIVE_BYTES)) chunks.push(chunk);
  } catch {
    throw pluginError('The download broke off, or the repository is too large for a plugin.', 'PLUGIN_DOWNLOAD_FAILED');
  }
  return unpack(Buffer.concat(chunks), folder);
}

// GitHub puts everything in one folder named after owner, repository and commit. Only
// plain files are taken: a link could point out of the plugin.
async function unpack(archive, folder) {
  const invalid = () => pluginError('This repository cannot be unpacked as a plugin.', 'PLUGIN_ARCHIVE_INVALID');
  const root = path.resolve(folder);
  const files = [];
  let commit = '';
  const extract = tar.extract();
  extract.on('entry', (header, stream, next) => {
    const [top, ...rest] = header.name.split('/');
    const target = path.resolve(root, ...rest);
    const chunks = [];
    stream.on('data', (chunk) => chunks.push(chunk));
    stream.on('end', () => {
      if (header.type !== 'file') return next();
      if (!target.startsWith(root + path.sep) || files.length >= MAX_FILES) return next(invalid());
      commit = top.split('-').pop();
      files.push([target, Buffer.concat(chunks)]);
      return next();
    });
  });
  try {
    await pipeline(Readable.from([archive]), zlib.createGunzip(), (source) => limited(source, MAX_UNPACKED_BYTES), extract);
  } catch {
    throw invalid();
  }
  for (const [target, content] of files) {
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content);
  }
  return commit;
}

async function* limited(source, limit) {
  for await (const chunk of source) {
    limit -= chunk.length;
    if (limit < 0) throw new Error('Too large');
    yield chunk;
  }
}

module.exports = { download, parseSource, pluginError, pluginName, unpack };
