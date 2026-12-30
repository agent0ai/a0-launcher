const { EventEmitter } = require('node:events');
const fsSync = require('node:fs');
const fs = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const zlib = require('node:zlib');
const { app } = require('electron');
const tarStream = require('tar-stream');
const yauzl = require('yauzl');

const { getDocker, resetDocker } = require('../docker_adapter/getDocker');
const releasesClient = require('./releases_client');
const stateStore = require('./state_store');
const { tlsSocketAcceptable } = require('../remote_certificate_trust');
const retention = require('./retention');
const { toErrorResponse, mapDockerInterfaceErrorToUiMessage } = require('./errors');
const { isSemverReleaseTag, compareReleaseTagsDescending } = require('./release_tags');
const { runtimeSetupProgressPatch, imagePullProgressPatch } = require('./progress');
const { normalizeHostAccessInstance } = require('../host_access');
const { isAllowedLocalInstanceUrl, webUiLoginRequestForTarget } = require('../instance_tabs');
const teamBrief = require('./team_brief');

const DEFAULT_IMAGE_REPO = 'agent0ai/agent-zero';
const DEFAULT_GITHUB_REPO = 'agent0ai/agent-zero';
const CLONE_IMAGE_REPO = 'a0-launcher-clone';

const IMAGE_REPO_ENV_VAR = 'A0_BACKEND_IMAGE_REPO';
const GITHUB_REPO_ENV_VAR = 'A0_BACKEND_GITHUB_REPO';
const UI_READY_TIMEOUT_MS = 5 * 60_000;
const UI_READY_ATTEMPT_TIMEOUT_MS = 2_000;
const REMOTE_HEALTH_PATH = '/api/health';
const REMOTE_HEALTH_TIMEOUT_MS = 1_500;
const REMOTE_HEALTH_CACHE_TTL_MS = 30_000;
const INSTANCE_HEALTH_BODY_MAX_BYTES = 32 * 1024;
const RUNTIME_IDENTITY_CACHE_MAX_ENTRIES = 512;
const CONTAINER_LOG_DEFAULT_LINES = 400;
const CONTAINER_LOG_MAX_LINES = 1500;
const CONTAINER_LOG_MAX_CHARS = 12_000;
const DEVELOPER_PROJECT_OUTPUT_MAX_CHARS = 12_000;
const DEVELOPER_PROJECT_ACTIONS = Object.freeze(['validate', 'build', 'up', 'stop', 'down', 'logs']);
const RUNTIME_SETUP_RESUME_ARG = '--a0-resume-runtime-setup';
const RUNTIME_SETUP_RUNONCE_VALUE = 'AgentZeroLauncherResumeRuntimeSetup';
const execFileAsync = promisify(execFile);
const AGENT_ZERO_CONTAINER_ROOT = '/a0';
const WORKSPACE_MOUNT_TARGET = '/a0/usr';
const STORAGE_MODE_HOST_DIRECTORY = 'host_directory';
const STORAGE_MODE_NAMED_VOLUME = 'named_volume';
const STORAGE_MODE_EPHEMERAL = 'ephemeral';
const HOST_PATH_MODE_PER_INSTANCE = 'per_instance';
const HOST_PATH_MODE_EXACT = 'exact';
const TOPOLOGY_NETWORK_NAME = 'a0-launcher-topology';
const TOPOLOGY_NETWORK_LABELS = Object.freeze({
  'a0.launcher.managed': 'true',
  'a0.launcher.role': 'topology-network'
});
const ZIP_UINT16_MAX = 0xffff;
const ZIP_UINT32_MAX = 0xffffffff;
const CLONE_WORKSPACE_CATEGORY_IDS = Object.freeze([
  'auth',
  'secrets',
  'providers',
  'mcp',
  'settings',
  'agents',
  'chats',
  'skills',
  'plugins',
  'projects',
  'memory',
  'files'
]);

const WORKSPACE_STORAGE_LABELS = Object.freeze({
  mode: 'a0.launcher.storage.mode',
  target: 'a0.launcher.storage.target',
  hostPath: 'a0.launcher.storage.hostPath',
  volumeName: 'a0.launcher.storage.volumeName',
  persistent: 'a0.launcher.storage.persistent',
  legacy: 'a0.launcher.storage.legacy'
});

const CLONE_RESERVED_PLUGIN_ENTRIES = Object.freeze(['_model_config', '_oauth']);
const CLONE_ENV_AUTH_KEYS = Object.freeze([
  'AUTH_LOGIN',
  'AUTH_PASSWORD',
  'ROOT_PASSWORD',
  'RFC_PASSWORD'
]);

const INSTANCE_NAME_ADJECTIVES = Object.freeze([
  'brave',
  'bright',
  'curious',
  'elegant',
  'gentle',
  'luminous',
  'nimble',
  'patient',
  'quiet',
  'radiant',
  'steady',
  'vivid'
]);

const INSTANCE_NAME_NAMES = Object.freeze([
  'ada',
  'bohr',
  'curie',
  'darwin',
  'euclid',
  'faraday',
  'gauss',
  'hopper',
  'hypatia',
  'lovelace',
  'newton',
  'noether',
  'pagani',
  'sagan',
  'tesla',
  'turing'
]);
const CLONE_ENV_SETTINGS_KEYS = Object.freeze([
  'DEFAULT_USER_TIMEZONE',
  'DEFAULT_USER_UTC_OFFSET_MINUTES'
]);
const CLONE_SETTINGS_FIELDS = Object.freeze({
  auth: Object.freeze([
    'auth_login',
    'auth_password',
    'root_password',
    'rfc_password'
  ]),
  secrets: Object.freeze([
    'api_keys',
    'secrets',
    'mcp_server_token'
  ]),
  providers: Object.freeze([
    'litellm_global_kwargs'
  ]),
  mcp: Object.freeze([
    'mcp_servers',
    'mcp_client_init_timeout',
    'mcp_client_tool_timeout',
    'mcp_server_enabled',
    'a2a_server_enabled'
  ]),
  settings: Object.freeze([
    'agent_profile',
    'agent_knowledge_subdir',
    'timezone',
    'time_format',
    'workdir_path',
    'workdir_show',
    'workdir_max_depth',
    'workdir_max_files',
    'workdir_max_folders',
    'workdir_max_lines',
    'workdir_gitignore',
    'file_browser_remember_last_directory',
    'rfc_auto_docker',
    'rfc_url',
    'rfc_port_http',
    'websocket_server_restart_enabled',
    'uvicorn_access_logs_enabled',
    'update_check_enabled',
    'chat_inherit_project',
    'variables'
  ])
});

const CHANNEL_TAGS = Object.freeze(['latest', 'ready', 'v3', 'testing']);
const CANONICAL_LOCAL_TAGS = Object.freeze(['local', 'development', 'main']);
const instanceHealthCache = new Map();
const instanceHealthPending = new Map();
let runtimeIdentityCacheLoadPromise = null;
let runtimeIdentityCacheWritePromise = Promise.resolve();
let lastInstanceInventoryDiagnosticsKey = '';

function logDockerManagerError(op, error, details = {}) {
  const payload = { ...details };
  if (error && typeof error === 'object') {
    if (error.code) payload.code = String(error.code);
    if (typeof error.message === 'string') payload.message = error.message;
    if (error.details && typeof error.details === 'object') payload.details = error.details;
    if (error.cause && typeof error.cause === 'object') payload.cause = error.cause;
  }
  try {
    console.error(`[docker-manager] ${op} failed`, payload);
  } catch {
    try {
      console.error(`[docker-manager] ${op} failed`);
    } catch {
      // ignore
    }
  }
}

function shortLogId(value) {
  return String(value || '').replace(/^sha256:/, '').slice(0, 12);
}

function localTagsForImageId(imageId, localByTag) {
  const id = String(imageId || '').trim();
  if (!id || !(localByTag instanceof Map)) return [];
  return [...localByTag.entries()]
    .filter(([, image]) => String(image?.imageId || '').trim() === id)
    .map(([tag]) => tag)
    .sort();
}

function logInstanceInventoryDiagnostics(containers, localByTag) {
  const rows = (Array.isArray(containers) ? containers : []).map((container) => ({
    id: shortLogId(container?.containerId),
    name: container?.instanceName || container?.containerName || '',
    state: container?.state || '',
    imageRef: container?.imageRef || '',
    imageId: shortLogId(container?.imageId),
    localTags: localTagsForImageId(container?.imageId, localByTag),
    versionTag: imageTagForContainer(container),
    matchedReleaseTag: container?.matchedReleaseTag || '',
    runtimeTag: container?.runtimeTag || container?.runtimeSource?.tag || '',
    runtimeVersion: container?.runtimeVersion || container?.runtimeSource?.version || '',
    runtimeBranch: container?.runtimeBranch || container?.runtimeSource?.branch || '',
    runtimeCommit: container?.runtimeShortCommit || container?.runtimeSource?.shortCommit || '',
    uiUrl: container?.uiUrl || '',
    launcherManaged: container?.labels?.['a0.launcher.managed'] === 'true',
    legacyManaged: container?.labels?.['ai.agent0.managed'] === 'true'
  }));
  const key = JSON.stringify(rows);
  if (key === lastInstanceInventoryDiagnosticsKey) return;
  lastInstanceInventoryDiagnosticsKey = key;
  console.info('[docker-manager] instance inventory', rows);
}

function quoteWindowsCommandArg(value) {
  return `"${String(value || '').replace(/"/g, '\\"')}"`;
}

function runtimeResumeDefaultAppArg(argv = []) {
  if (!Array.isArray(argv)) return '';
  for (const arg of argv.slice(1)) {
    const value = String(arg || '').trim();
    if (!value || value.startsWith('-')) continue;
    return value;
  }
  return '';
}

function runtimeResumeLaunchCommand() {
  const parts = [quoteWindowsCommandArg(process.execPath)];
  const defaultAppArg = process.defaultApp ? runtimeResumeDefaultAppArg(process.argv) : '';
  if (defaultAppArg) {
    parts.push(quoteWindowsCommandArg(defaultAppArg));
  }
  parts.push(RUNTIME_SETUP_RESUME_ARG);
  return parts.join(' ');
}

async function registerRuntimeSetupRunOnce() {
  if (process.platform !== 'win32') return;
  await execFileAsync('reg.exe', [
    'add',
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce',
    '/v',
    RUNTIME_SETUP_RUNONCE_VALUE,
    '/t',
    'REG_SZ',
    '/d',
    runtimeResumeLaunchCommand(),
    '/f'
  ]).catch((error) => {
    logDockerManagerError('runtimeSetup.registerRunOnce', error);
  });
}

async function clearRuntimeSetupRunOnce() {
  if (process.platform !== 'win32') return;
  await execFileAsync('reg.exe', [
    'delete',
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\RunOnce',
    '/v',
    RUNTIME_SETUP_RUNONCE_VALUE,
    '/f'
  ]).catch(() => {});
}

async function markRuntimeSetupResume(assessment = null) {
  await stateStore.writeRuntimeSetupResume({
    reason: typeof assessment?.mode === 'string' ? assessment.mode : ''
  });
  if (assessment?.requiresRestart === true) {
    await registerRuntimeSetupRunOnce();
  }
}

async function clearRuntimeSetupResume() {
  await stateStore.clearRuntimeSetupResume().catch(() => false);
  await clearRuntimeSetupRunOnce();
}

function normalizeRepo(value) {
  const v = (value || '').trim();
  if (!v) return '';
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v)) return v;
  return '';
}

function getBackendImageRepo() {
  const fromEnv = normalizeRepo(process.env[IMAGE_REPO_ENV_VAR]);
  if (fromEnv) return fromEnv;
  return DEFAULT_IMAGE_REPO;
}

function getBackendGithubRepo() {
  const fromEnv = normalizeRepo(process.env[GITHUB_REPO_ENV_VAR]);
  if (fromEnv) return fromEnv;
  return DEFAULT_GITHUB_REPO;
}

async function getRuntimeEndpointPreference() {
  return await stateStore.readRuntimeEndpointPreference().catch(() => null);
}

async function getManagedDocker(imageRepo, options = {}) {
  return await getDocker({
    imageRepo,
    forceRefresh: !!options.forceRefresh,
    runtimePreference: await getRuntimeEndpointPreference()
  });
}

async function prepareStartupRuntime() {
  if (process.platform !== 'win32') return;
  const runtimePreference = await getRuntimeEndpointPreference();
  if (runtimePreference?.provider !== 'wsl_engine') return;
  await getDocker({ imageRepo: getBackendImageRepo(), runtimePreference });
}

function isSafeTag(tag) {
  const t = (tag || '').trim();
  if (!t) return false;
  if (t.length > 128) return false;
  // Avoid separators that could form repo refs or paths.
  if (t.includes(':') || t.includes('/') || /\s/.test(t)) return false;
  return /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(t);
}

function isTestingTag(tag) {
  return (tag || '').trim() === 'testing';
}

function isLatestTag(tag) {
  return (tag || '').trim() === 'latest';
}

function isChannelTag(tag) {
  return CHANNEL_TAGS.includes((tag || '').trim());
}

function isVisibleChannelTag(tag) {
  return isChannelTag(tag) && !isTestingTag(tag);
}

function isCanonicalLocalTag(tag) {
  const t = (tag || '').trim();
  return CANONICAL_LOCAL_TAGS.includes(t);
}

function assertTagAllowedForInstall(tag) {
  const t = (tag || '').trim();
  if (!isSafeTag(t)) {
    const err = new Error('Invalid tag');
    err.code = 'INVALID_TAG';
    throw err;
  }
  if (!isChannelTag(t) && !isSemverReleaseTag(t) && !isCanonicalLocalTag(t)) {
    const err = new Error('Tag not allowed for install');
    err.code = 'TAG_NOT_ALLOWED';
    throw err;
  }
  return t;
}

function assertTagAllowedForActivate(tag) {
  const t = (tag || '').trim();
  if (!isSafeTag(t)) {
    const err = new Error('Invalid tag');
    err.code = 'INVALID_TAG';
    throw err;
  }
  // Activate may target installed local builds; keep validation lightweight here.
  return t;
}

function imageRefForTag(imageRepo, tag) {
  return `${imageRepo}:${tag}`;
}

function splitImageAndTag(imageValue, tagValue) {
  let image = String(imageValue || '').trim();
  let tag = String(tagValue || '').trim();
  const lastSlash = image.lastIndexOf('/');
  const lastColon = image.lastIndexOf(':');
  let embeddedTag = '';
  if (lastColon > lastSlash) {
    embeddedTag = image.slice(lastColon + 1).trim();
    image = image.slice(0, lastColon).trim();
  }
  return { image, tag: tag || embeddedTag || 'latest' };
}

function sanitizeGitBranchName(value) {
  const branch = String(value || '').trim();
  if (!branch || branch === 'HEAD' || branch.length > 120) return '';
  if (/[\0-\x20\x7F]/.test(branch)) return '';
  if (branch.startsWith('/') || branch.endsWith('/') || branch.includes('//')) return '';
  if (branch.includes('..') || branch.includes('@{') || branch.includes('\\')) return '';
  return branch;
}

function sanitizeGitCommit(value) {
  const commit = String(value || '').trim().toLowerCase();
  return /^[0-9a-f]{7,64}$/.test(commit) ? commit : '';
}

function sanitizeRuntimeText(value, maxLength = 120) {
  return String(value || '').trim().replace(/[\0-\x1F\x7F]/g, '').slice(0, maxLength);
}

function normalizeRuntimeSource(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const branch = sanitizeGitBranchName(value.branch);
  const commit = sanitizeGitCommit(value.commit);
  const tag = isSemverReleaseTag(value.tag) ? String(value.tag).trim() : '';
  const describe = sanitizeRuntimeText(value.describe, 160);
  const version = sanitizeRuntimeText(value.version, 80);
  if (!branch && !commit && !tag && !version) return null;
  return {
    type: 'health',
    tag: tag || null,
    branch: branch || null,
    commit: commit || null,
    shortCommit: commit ? commit.slice(0, 12) : null,
    describe: describe || null,
    version: version || null
  };
}

function runtimeSourceFromHealth(value) {
  const gitinfo = value && typeof value === 'object' && !Array.isArray(value) ? value.gitinfo : null;
  if (!gitinfo || typeof gitinfo !== 'object' || Array.isArray(gitinfo)) return null;
  return normalizeRuntimeSource({
    branch: gitinfo.branch,
    commit: gitinfo.commit_hash,
    tag: gitinfo.short_tag,
    describe: gitinfo.tag,
    version: sanitizeRuntimeText(gitinfo.version, 80).replace(/^[A-Z]\s+/u, '')
  });
}

function gitBranchFromHead(value) {
  const match = String(value || '').trim().match(/^ref:\s+refs\/heads\/([^\r\n]+)$/u);
  return sanitizeGitBranchName(match?.[1]);
}

async function enrichContainersWithGitBranch(docker, containers = []) {
  const list = Array.isArray(containers) ? containers : [];
  if (!docker || typeof docker.readContainerTextFile !== 'function') return list;
  return Promise.all(list.map(async (container) => {
    if (container?.runtimeBranch || container?.runtimeSource?.branch || !container?.containerId) return container;
    try {
      const head = await docker.readContainerTextFile(container.containerId, '/a0/.git/HEAD', { maxBytes: 256 });
      const branch = gitBranchFromHead(head);
      return branch ? { ...container, runtimeBranch: branch } : container;
    } catch {
      return container;
    }
  }));
}

function applyRuntimeSource(instance, source) {
  if (!source) return instance;
  return {
    ...instance,
    runtimeSource: source,
    runtimeTag: source.tag || null,
    runtimeVersion: source.version || null,
    runtimeBranch: source.branch || null,
    runtimeCommit: source.commit || null,
    runtimeShortCommit: source.shortCommit || null
  };
}

function sortedReleaseTags(tags) {
  return [...new Set((Array.isArray(tags) ? tags : []).filter(isSemverReleaseTag))]
    .sort(compareReleaseTagsDescending);
}

function assertCustomImageRepo(value) {
  const repo = String(value || '').trim().toLowerCase();
  const invalid = () => {
    const err = new Error('Invalid image name');
    err.code = 'INVALID_IMAGE';
    throw err;
  };

  if (!repo || repo.length > 255) invalid();
  if (/[\s@]/.test(repo) || /^[a-z][a-z0-9+.-]*:\/\//i.test(repo)) invalid();
  if (repo.startsWith('/') || repo.endsWith('/') || repo.includes('//')) invalid();

  const parts = repo.split('/');
  if (!parts.length || parts.length > 8) invalid();
  const componentPattern = /^[a-z0-9]+(?:(?:[._-]+)[a-z0-9]+)*$/;
  const firstPattern = /^[a-z0-9]+(?:(?:[._-]+)[a-z0-9]+)*(?::[0-9]{1,5})?$/;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part) invalid();
    if (i === 0 && part.includes(':')) {
      if (!firstPattern.test(part)) invalid();
      const port = Number(part.slice(part.lastIndexOf(':') + 1));
      if (!Number.isInteger(port) || port <= 0 || port > 65535) invalid();
      continue;
    }
    if (!componentPattern.test(part)) invalid();
  }

  return repo;
}

function assertCustomImageTag(value) {
  const tag = String(value || 'latest').trim();
  if (!isSafeTag(tag)) {
    const err = new Error('Invalid image tag');
    err.code = 'INVALID_TAG';
    throw err;
  }
  return tag;
}

function assertCustomImageSpec(options = {}) {
  const raw = options && typeof options === 'object' ? options : {};
  const split = splitImageAndTag(raw.image, raw.tag);
  const imageRepo = assertCustomImageRepo(split.image);
  const tag = normalizeCustomImageTag(imageRepo, assertCustomImageTag(split.tag));
  return {
    imageRepo,
    tag,
    imageRef: imageRefForTag(imageRepo, tag)
  };
}

function activationImageSpec(tag, imageRef = '') {
  const selected = String(imageRef || '').trim();
  if (!selected) {
    const imageRepo = getBackendImageRepo();
    const safeTag = assertTagAllowedForActivate(tag);
    return { imageRepo, tag: safeTag, imageRef: imageRefForTag(imageRepo, safeTag) };
  }
  const parts = splitImageAndTag(selected, '');
  const imageRepo = assertCustomImageRepo(parts.image);
  const safeTag = assertTagAllowedForActivate(assertCustomImageTag(parts.tag));
  return { imageRepo, tag: safeTag, imageRef: imageRefForTag(imageRepo, safeTag) };
}

function normalizeCustomImageTag(imageRepo, tag) {
  const t = String(tag || '').trim();
  if ((imageRepo === DEFAULT_IMAGE_REPO || imageRepo === getBackendImageRepo()) && /^\d+\.\d+(?:\.\d+)?$/.test(t)) return `v${t}`;
  return t;
}

function nowIso() {
  return new Date().toISOString();
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function cloneWorkspaceDefaultSelection() {
  return Object.fromEntries(CLONE_WORKSPACE_CATEGORY_IDS.map((id) => [id, true]));
}

function normalizeCloneWorkspaceSelection(raw = null) {
  const defaults = cloneWorkspaceDefaultSelection();
  if (raw === null || raw === undefined || raw === true) return defaults;
  if (raw === false) {
    return Object.fromEntries(CLONE_WORKSPACE_CATEGORY_IDS.map((id) => [id, false]));
  }

  let source = null;
  if (Array.isArray(raw)) {
    source = Object.fromEntries(raw.map((id) => [id, true]));
  } else if (isPlainObject(raw?.workspaceCategories)) {
    source = raw.workspaceCategories;
  } else if (Array.isArray(raw?.workspaceCategories)) {
    source = Object.fromEntries(raw.workspaceCategories.map((id) => [id, true]));
  } else if (isPlainObject(raw)) {
    source = raw;
  }

  if (!source) return defaults;
  const out = {};
  for (const id of CLONE_WORKSPACE_CATEGORY_IDS) {
    out[id] = source[id] === true || source[id] === 'true' || source[id] === 1;
  }
  return out;
}

function selectedCloneWorkspaceCategoryIds(selection) {
  const normalized = normalizeCloneWorkspaceSelection(selection);
  return CLONE_WORKSPACE_CATEGORY_IDS.filter((id) => normalized[id] === true);
}

function cloneWorkspaceSelectionIsAll(selection) {
  const normalized = normalizeCloneWorkspaceSelection(selection);
  return CLONE_WORKSPACE_CATEGORY_IDS.every((id) => normalized[id] === true);
}

function cloneWorkspaceSelectionIsEmpty(selection) {
  const normalized = normalizeCloneWorkspaceSelection(selection);
  return CLONE_WORKSPACE_CATEGORY_IDS.every((id) => normalized[id] !== true);
}

function cloneWorkspaceSelectionLabel(selection) {
  return selectedCloneWorkspaceCategoryIds(selection).join(',');
}

function cloneSettingsFieldsForSelection(selection) {
  const normalized = normalizeCloneWorkspaceSelection(selection);
  const fields = new Set();
  for (const [category, categoryFields] of Object.entries(CLONE_SETTINGS_FIELDS)) {
    if (!normalized[category]) continue;
    for (const field of categoryFields) fields.add(field);
  }
  return fields;
}

function envLineKey(line) {
  const match = String(line || '').match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/);
  return match ? match[1] : '';
}

function cloneEnvKeyAllowed(key, selection) {
  const normalized = normalizeCloneWorkspaceSelection(selection);
  if (normalized.auth && CLONE_ENV_AUTH_KEYS.includes(key)) return true;
  if (normalized.settings && (CLONE_ENV_SETTINGS_KEYS.includes(key) || key.startsWith('A0_SET_'))) return true;
  if (normalized.secrets) {
    if (key.startsWith('API_KEY_')) return true;
    if (/_?(?:TOKEN|SECRET|KEY|PAT)$/i.test(key)) return true;
    if (/(?:TOKEN|SECRET|API_KEY|PAT)/i.test(key)) return true;
  }
  return false;
}

function filterEnvTextForClone(text, selection) {
  const lines = String(text || '').split(/\r?\n/u);
  const out = [];
  for (const line of lines) {
    const key = envLineKey(line);
    if (!key) continue;
    if (cloneEnvKeyAllowed(key, selection)) out.push(line);
  }
  return out.length ? `${out.join('\n')}\n` : '';
}

function filterSettingsJsonForClone(text, selection) {
  const fields = cloneSettingsFieldsForSelection(selection);
  if (!fields.size) return '';
  let parsed = null;
  try {
    parsed = JSON.parse(String(text || '{}'));
  } catch {
    return '';
  }
  if (!isPlainObject(parsed)) return '';
  const out = {};
  if (Object.prototype.hasOwnProperty.call(parsed, 'version')) out.version = parsed.version;
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(parsed, field)) out[field] = parsed[field];
  }
  return Object.keys(out).length ? `${JSON.stringify(out, null, 4)}\n` : '';
}

function isoToMs(value) {
  const ms = Date.parse(value || '');
  return Number.isFinite(ms) ? ms : NaN;
}

function normalizeIsoString(value) {
  const ms = isoToMs(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function extractLocalDigest(repoDigests) {
  for (const d of Array.isArray(repoDigests) ? repoDigests : []) {
    if (typeof d !== 'string') continue;
    const idx = d.indexOf('@');
    if (idx === -1) continue;
    const digest = d.slice(idx + 1).trim();
    if (digest.startsWith('sha256:') && digest.length > 15) return digest;
  }
  return null;
}

function shortDigest(digest) {
  const d = (digest || '').trim();
  if (!d) return '';
  if (d.startsWith('sha256:') && d.length > 15) return d.slice('sha256:'.length, 'sha256:'.length + 12);
  return d.length > 12 ? d.slice(0, 12) : d;
}

function buildDigestHint(publishedDigest, localDigest) {
  const pub = shortDigest(publishedDigest);
  const loc = shortDigest(localDigest);
  if (!pub || !loc) return null;
  return `Published: ${pub} / Local: ${loc}`;
}

function releaseTagLabel(tag) {
  const t = String(tag || '').trim();
  return t.startsWith('v') ? t.slice(1) : t;
}

function matchedSemverReleaseTagForDigest(localDigest, knownRemoteDigests) {
  const digest = String(localDigest || '').trim();
  if (!digest) return '';
  const match = (Array.isArray(knownRemoteDigests) ? knownRemoteDigests : [])
    .find((d) => d?.digest === digest && isSemverReleaseTag(d?.tag));
  return match?.tag || '';
}

function matchedReleaseTagForLocalTag(tag, localByTag, knownRemoteDigests, latestReleaseTag) {
  const channelTag = String(tag || '').trim();
  if (!isChannelTag(channelTag)) return '';
  const img = localByTag instanceof Map ? localByTag.get(channelTag) : null;
  const localDigest = extractLocalDigest(img?.repoDigests);
  const matchedReleaseTag = matchedSemverReleaseTagForDigest(localDigest, knownRemoteDigests);
  if (matchedReleaseTag) return matchedReleaseTag;
  if (channelTag === 'latest' && latestReleaseTag) {
    if (img && !localDigest) return latestReleaseTag;
    if (!img && localByTag instanceof Map && localByTag.has(latestReleaseTag)) return latestReleaseTag;
  }
  return '';
}

async function bestEffortRemoteTagMetadata(docker, imageRepo, tag) {
  if (!isVisibleChannelTag(tag)) {
    return null;
  }
  if (!docker || typeof docker.getRemoteTagMetadata !== 'function') {
    return { tagUpdatedAt: null, tagMetadataCheckedAt: nowIso() };
  }
  try {
    const metadata = await docker.getRemoteTagMetadata(imageRepo, tag);
    if (!metadata?.exists) return null;
    return {
      tagUpdatedAt: normalizeIsoString(metadata.updatedAt || metadata.pushedAt),
      tagMetadataCheckedAt: nowIso()
    };
  } catch (error) {
    logDockerManagerError('inventory.getRemoteTagMetadata', error, { tag });
    return { tagUpdatedAt: null, tagMetadataCheckedAt: nowIso() };
  }
}

function tagFromImageRef(imageRef) {
  const raw = String(imageRef || '').trim();
  if (!raw) return '';
  const lastSlash = raw.lastIndexOf('/');
  const lastColon = raw.lastIndexOf(':');
  return lastColon > lastSlash ? raw.slice(lastColon + 1).trim() : '';
}

function imageTagForContainer(container) {
  const labels = isPlainObject(container?.labels) ? container.labels : {};
  return String(
    container?.versionTag ||
    labels['a0.launcher.versionTag'] ||
    container?.tag ||
    tagFromImageRef(container?.imageRef) ||
    ''
  ).trim();
}

function localSemverTagForImageId(imageId, localByTag) {
  const id = String(imageId || '').trim();
  if (!id || !(localByTag instanceof Map)) return '';
  const tags = [];
  for (const [tag, image] of localByTag.entries()) {
    if (!isSemverReleaseTag(tag)) continue;
    if (String(image?.imageId || '').trim() === id) tags.push(tag);
  }
  return sortedReleaseTags(tags)[0] || '';
}

function applyContainerMatchedReleaseTags(containers, matchedReleaseTagByTag, localByTag = null) {
  const matches = matchedReleaseTagByTag instanceof Map ? matchedReleaseTagByTag : new Map();
  const localImages = localByTag instanceof Map ? localByTag : new Map();
  return (Array.isArray(containers) ? containers : []).map((container) => {
    const imageTag = imageTagForContainer(container);
    if (!isChannelTag(imageTag)) return container;

    const matchedImageTag = localSemverTagForImageId(container?.imageId, localImages);
    if (matchedImageTag) return { ...container, matchedReleaseTag: matchedImageTag };

    const matchedReleaseTag = imageTag ? matches.get(imageTag) : '';
    if (!matchedReleaseTag) return container;

    const localImageId = String(localImages.get(imageTag)?.imageId || '').trim();
    const containerImageId = String(container?.imageId || '').trim();
    if (localImageId && containerImageId && localImageId !== containerImageId) return container;

    return { ...container, matchedReleaseTag };
  });
}

function normalizeStorageMode(value, fallback = STORAGE_MODE_HOST_DIRECTORY) {
  const mode = String(value || '').trim();
  if (
    mode === STORAGE_MODE_HOST_DIRECTORY ||
    mode === STORAGE_MODE_NAMED_VOLUME ||
    mode === STORAGE_MODE_EPHEMERAL
  ) return mode;
  if (fallback === '') return '';
  return fallback === STORAGE_MODE_NAMED_VOLUME ? STORAGE_MODE_NAMED_VOLUME : STORAGE_MODE_HOST_DIRECTORY;
}

function expandHomePath(value) {
  const raw = String(value || '').trim() || stateStore.DEFAULT_STORAGE_PREFERENCES.hostRoot;
  if (raw === '~') return os.homedir() || raw;
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    const home = os.homedir();
    if (home) return path.join(home, raw.slice(2));
  }
  return raw;
}

function normalizeHostRootForUse(value) {
  const expanded = expandHomePath(value);
  return path.resolve(expanded);
}

function windowsPathToWslMountSource(value) {
  const input = String(value || '').trim();
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(input);
  if (!match) return '';
  const drive = match[1].toLowerCase();
  const rest = match[2].replace(/[\\/]+/g, '/').replace(/^\/+/, '');
  return `/mnt/${drive}/${rest}`;
}

function dockerUsesWindowsWslEngine(docker) {
  const env = docker?.env && typeof docker.env === 'object' ? docker.env : null;
  if (env?.dockerFlavor === 'wsl_engine') return true;
  const host = env?.dockerHost;
  return host?.kind === 'tcp' && host.host === '127.0.0.1' && Number(host.port) === 23750;
}

function dockerMountSourceForHostPath(hostPath, docker) {
  const source = String(hostPath || '').trim();
  if (!source) return source;
  if (!dockerUsesWindowsWslEngine(docker)) return source;
  return windowsPathToWslMountSource(source) || source;
}

function dockerVolumeName(value, fallback = 'a0-launcher-workspace') {
  const cleaned = String(value || '')
    .trim()
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
    .slice(0, 128);
  if (/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(cleaned)) return cleaned;
  return fallback;
}

function normalizeHostPathMode(value, fallback = HOST_PATH_MODE_PER_INSTANCE) {
  const mode = String(value || '').trim();
  if (mode === HOST_PATH_MODE_EXACT) return HOST_PATH_MODE_EXACT;
  return fallback === HOST_PATH_MODE_EXACT ? HOST_PATH_MODE_EXACT : HOST_PATH_MODE_PER_INSTANCE;
}

function workspaceSlug(instanceName, containerName) {
  const candidate = containerName || instanceName || 'agent-zero';
  return sanitizeInstanceName(candidate, 'agent-zero-workspace').slice(0, 96);
}

function workspaceHostSlug(instanceName, containerName) {
  const fallback = workspaceSlug('', containerName);
  return sanitizeInstanceName(instanceName, fallback).slice(0, 96);
}

async function createPerInstanceWorkspaceHostPath(root, slug) {
  await fs.mkdir(root, { recursive: true });
  for (let index = 0; index < 1000; index += 1) {
    const name = index === 0 ? slug : `${slug}-${index + 1}`;
    const workspaceRoot = path.join(root, name);
    try {
      await fs.mkdir(workspaceRoot);
      const hostPath = path.join(workspaceRoot, 'usr');
      await fs.mkdir(hostPath);
      return hostPath;
    } catch (error) {
      if (error?.code === 'EEXIST') continue;
      throw error;
    }
  }
  const err = new Error('No available workspace folder name');
  err.code = 'WORKSPACE_FOLDER_UNAVAILABLE';
  throw err;
}

function normalizeStorageOverride(raw) {
  const input = raw && typeof raw === 'object' ? raw : {};
  const rawMode = typeof input.storageMode === 'string' && input.storageMode.trim()
    ? input.storageMode
    : typeof input.mode === 'string' && input.mode.trim()
      ? input.mode
      : '';
  const mode = rawMode ? normalizeStorageMode(rawMode) : '';
  const hostRoot = typeof input.hostRoot === 'string' && input.hostRoot.trim() ? input.hostRoot.trim().slice(0, 512) : '';
  const hostPathMode = typeof input.hostPathMode === 'string' && input.hostPathMode.trim()
    ? normalizeHostPathMode(input.hostPathMode)
    : '';
  const volumeName = typeof input.volumeName === 'string' && input.volumeName.trim()
    ? dockerVolumeName(input.volumeName.trim())
    : '';
  if (!mode && !hostRoot && !hostPathMode && !volumeName) return null;
  return { mode, hostRoot, hostPathMode, volumeName };
}

async function resolveWorkspaceStorage(options = {}) {
  const preferences = stateStore.normalizeStoragePreferences(options.preferences);
  const override = normalizeStorageOverride(options.override);
  const mode = normalizeStorageMode(override?.mode, preferences.mode);
  const slug = workspaceSlug(options.instanceName, options.containerName);
  const storage = {
    mode,
    target: WORKSPACE_MOUNT_TARGET,
    persistent: true,
    legacy: false
  };

  if (mode === STORAGE_MODE_EPHEMERAL) {
    return {
      ...storage,
      persistent: false
    };
  }

  if (mode === STORAGE_MODE_NAMED_VOLUME) {
    storage.volumeName = dockerVolumeName(
      override?.volumeName || `${preferences.volumePrefix || 'a0-launcher'}-${slug}-usr`,
      `a0-launcher-${slug}-usr`
    );
    storage.mount = {
      Type: 'volume',
      Source: storage.volumeName,
      Target: WORKSPACE_MOUNT_TARGET
    };
    return storage;
  }

  const root = normalizeHostRootForUse(override?.hostRoot || preferences.hostRoot);
  const hostPathMode = normalizeHostPathMode(override?.hostPathMode, preferences.hostPathMode);
  storage.hostRoot = root;
  storage.hostPathMode = hostPathMode;
  storage.hostPath = hostPathMode === HOST_PATH_MODE_EXACT
    ? root
    : await createPerInstanceWorkspaceHostPath(root, workspaceHostSlug(options.instanceName, options.containerName));
  storage.mount = {
    Type: 'bind',
    Source: storage.hostPath,
    Target: WORKSPACE_MOUNT_TARGET
  };
  if (hostPathMode === HOST_PATH_MODE_EXACT) await fs.mkdir(storage.hostPath, { recursive: true });
  return storage;
}

function workspaceStorageLabels(storage) {
  const labels = {
    [WORKSPACE_STORAGE_LABELS.mode]: storage?.mode || '',
    [WORKSPACE_STORAGE_LABELS.target]: WORKSPACE_MOUNT_TARGET,
    [WORKSPACE_STORAGE_LABELS.persistent]: storage?.persistent === true ? 'true' : 'false',
    [WORKSPACE_STORAGE_LABELS.legacy]: storage?.legacy === true ? 'true' : 'false'
  };
  if (storage?.hostPath) labels[WORKSPACE_STORAGE_LABELS.hostPath] = storage.hostPath;
  if (storage?.volumeName) labels[WORKSPACE_STORAGE_LABELS.volumeName] = storage.volumeName;
  return labels;
}

function mountTargetsWorkspace(mount) {
  return String(mount?.Target || mount?.Destination || '').trim() === WORKSPACE_MOUNT_TARGET;
}

function bindTargetsWorkspace(bind) {
  const parts = String(bind || '').split(':');
  if (parts.length < 2) return false;
  return parts[1] === WORKSPACE_MOUNT_TARGET;
}

function stripWorkspaceMounts(hostConfig) {
  const next = { ...(hostConfig && typeof hostConfig === 'object' ? hostConfig : {}) };
  if (Array.isArray(next.Mounts)) next.Mounts = next.Mounts.filter((mount) => !mountTargetsWorkspace(mount));
  if (Array.isArray(next.Binds)) next.Binds = next.Binds.filter((bind) => !bindTargetsWorkspace(bind));
  return next;
}

function applyWorkspaceStorage(createOptions, storage, { skipIfCustom = false, docker = null } = {}) {
  if (!createOptions || !storage) return createOptions;
  const hostConfig = stripWorkspaceMounts(createOptions.HostConfig || {});
  if (skipIfCustom) {
    const sourceHostConfig = createOptions.HostConfig || {};
    const hasCustomWorkspaceMount =
      (Array.isArray(sourceHostConfig.Mounts) && sourceHostConfig.Mounts.some(mountTargetsWorkspace)) ||
      (Array.isArray(sourceHostConfig.Binds) && sourceHostConfig.Binds.some(bindTargetsWorkspace));
    if (hasCustomWorkspaceMount) {
      createOptions.Labels = {
        ...(createOptions.Labels || {}),
        [WORKSPACE_STORAGE_LABELS.target]: WORKSPACE_MOUNT_TARGET,
        [WORKSPACE_STORAGE_LABELS.persistent]: 'true',
        [WORKSPACE_STORAGE_LABELS.mode]: 'custom_mount'
      };
      return createOptions;
    }
  }

  if (storage.mount) {
    const mount = { ...storage.mount };
    if (String(mount.Type || '').toLowerCase() === 'bind') {
      mount.Source = dockerMountSourceForHostPath(mount.Source || storage.hostPath, docker);
    }
    hostConfig.Mounts = [
      ...(Array.isArray(hostConfig.Mounts) ? hostConfig.Mounts : []),
      mount
    ];
  }
  createOptions.HostConfig = hostConfig;
  createOptions.Labels = {
    ...(createOptions.Labels || {}),
    ...workspaceStorageLabels(storage)
  };
  return createOptions;
}

function workspaceStorageFromLabels(labels) {
  const source = labels && typeof labels === 'object' ? labels : {};
  const target = source[WORKSPACE_STORAGE_LABELS.target] || WORKSPACE_MOUNT_TARGET;
  const mode = normalizeStorageMode(source[WORKSPACE_STORAGE_LABELS.mode], '');
  const persistent = source[WORKSPACE_STORAGE_LABELS.persistent] === 'true';
  if (!persistent && source[WORKSPACE_STORAGE_LABELS.legacy] === 'true') {
    return {
      mode: 'legacy_ephemeral',
      target,
      persistent: false,
      legacy: true,
      migrationAvailable: true
    };
  }
  if (!persistent && !mode) return null;
  if (!persistent && mode === STORAGE_MODE_EPHEMERAL) {
    return {
      mode,
      target,
      persistent: false,
      legacy: false,
      hostPath: '',
      volumeName: '',
      migrationAvailable: true
    };
  }
  return {
    mode: mode || 'custom_mount',
    target,
    persistent,
    legacy: false,
    hostPath: source[WORKSPACE_STORAGE_LABELS.hostPath] || '',
    volumeName: source[WORKSPACE_STORAGE_LABELS.volumeName] || '',
    migrationAvailable: persistent === false
  };
}

function workspaceStorageFromInspect(inspect) {
  const labels = normalizeDockerLabels(inspect?.Config?.Labels);
  const fromLabels = workspaceStorageFromLabels(labels);
  const mounts = Array.isArray(inspect?.Mounts) ? inspect.Mounts : [];
  const mount = mounts.find((item) => String(item?.Destination || '').trim().replace(/\/+$/, '') === WORKSPACE_MOUNT_TARGET) || null;
  if (mount) {
    const type = String(mount.Type || '').toLowerCase();
    const mode = type === 'volume' ? STORAGE_MODE_NAMED_VOLUME : type === 'bind' ? STORAGE_MODE_HOST_DIRECTORY : fromLabels?.mode || 'custom_mount';
    return {
      mode,
      target: WORKSPACE_MOUNT_TARGET,
      persistent: true,
      legacy: false,
      hostPath: mode === STORAGE_MODE_HOST_DIRECTORY ? String(mount.Source || fromLabels?.hostPath || '') : '',
      volumeName: mode === STORAGE_MODE_NAMED_VOLUME ? String(mount.Name || mount.Source || fromLabels?.volumeName || '') : '',
      migrationAvailable: false
    };
  }
  const runtimeMount = mounts.find((item) =>
    String(item?.Type || '').toLowerCase() === 'bind' &&
    String(item?.Destination || '').trim().replace(/\/+$/, '') === '/a0'
  ) || null;
  const runtimePath = String(runtimeMount?.Source || '').trim();
  if (runtimePath) {
    return {
      mode: 'custom_mount',
      target: WORKSPACE_MOUNT_TARGET,
      persistent: true,
      legacy: false,
      hostPath: path.resolve(runtimePath, 'usr'),
      volumeName: '',
      migrationAvailable: false
    };
  }
  if (fromLabels?.persistent) return fromLabels;
  if (fromLabels && fromLabels.mode === STORAGE_MODE_EPHEMERAL) return fromLabels;
  return {
    mode: 'legacy_ephemeral',
    target: WORKSPACE_MOUNT_TARGET,
    persistent: false,
    legacy: true,
    migrationAvailable: true
  };
}

function workspaceHostPathFromInspect(inspect) {
  const storage = workspaceStorageFromInspect({ Mounts: inspect?.Mounts });
  const hostPath = typeof storage?.hostPath === 'string' ? storage.hostPath.trim() : '';
  return storage?.persistent && hostPath ? path.resolve(hostPath) : '';
}

function isWindowsAbsolutePath(value) {
  return /^[A-Za-z]:[\\/]/.test(String(value || '')) || /^\\\\[^\\]+\\[^\\]+/.test(String(value || ''));
}

function removableHostWorkspacePath(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (!path.isAbsolute(raw)) {
    if (process.platform !== 'win32' || !isWindowsAbsolutePath(raw)) return '';
  }
  const resolved = path.resolve(raw);
  const root = path.parse(resolved).root;
  if (!resolved || resolved === root) return '';
  if (resolved === path.resolve(os.homedir())) return '';
  return resolved;
}

function workspaceStorageRemovalPlanFromInspect(inspect) {
  const storage = workspaceStorageFromInspect(inspect);
  if (!storage?.persistent) return null;
  if (storage.mode === STORAGE_MODE_HOST_DIRECTORY) {
    const hostPath = removableHostWorkspacePath(storage.hostPath);
    return hostPath ? { type: STORAGE_MODE_HOST_DIRECTORY, hostPath } : null;
  }
  if (storage.mode === STORAGE_MODE_NAMED_VOLUME) {
    const volumeName = dockerVolumeName(storage.volumeName || '', '');
    return volumeName ? { type: STORAGE_MODE_NAMED_VOLUME, volumeName } : null;
  }
  return null;
}

async function removeWorkspaceStorageAfterContainerDelete(docker, inspect) {
  const plan = workspaceStorageRemovalPlanFromInspect(inspect);
  if (!plan) return null;
  if (plan.type === STORAGE_MODE_HOST_DIRECTORY) {
    const imageRef = String(inspect?.Image || inspect?.Config?.Image || '').trim();
    await docker.removeBindMountContents(imageRef, plan.hostPath);
    await fs.rm(plan.hostPath, { recursive: true, force: true });
    return plan;
  }
  if (plan.type === STORAGE_MODE_NAMED_VOLUME) {
    await docker.removeVolume(plan.volumeName);
    return plan;
  }
  return null;
}

async function enrichContainersWithWorkspaceStorage(docker, containers) {
  const out = [];
  for (const container of Array.isArray(containers) ? containers : []) {
    if (!container?.containerId) {
      out.push(container);
      continue;
    }
    try {
      const inspect = await docker.inspectContainer(container.containerId);
      out.push({ ...container, workspaceStorage: workspaceStorageFromInspect(inspect) });
    } catch {
      const labels = normalizeDockerLabels(container?.labels);
      const fromLabels = workspaceStorageFromLabels(labels);
      out.push({ ...container, workspaceStorage: fromLabels || null });
    }
  }
  return out;
}

function normalizeRuntimeAssessment(assessment, env = null) {
  let state = typeof assessment?.state === 'string' ? assessment.state : 'unsupported';
  const detail = typeof assessment?.detail === 'string' ? assessment.detail : 'Automatic Runtime Setup is not available.';
  if (state === 'unsupported' && /user needs Docker access|not in the docker group/i.test(detail)) {
    state = 'needs_group_membership';
  }
  const actionByState = {
    not_provisioned: 'install',
    needs_group_membership: 'install',
    engine_stopped: 'start',
    manual_install: 'manual',
    unsupported: 'manual',
    needs_relogin: 'refresh',
    ready: ''
  };

  const runtime = {
    platform: process.platform,
    state,
    detail,
    dockerFlavor: typeof env?.dockerFlavor === 'string' ? env.dockerFlavor : null,
    dockerHost: typeof env?.dockerHost?.raw === 'string' ? env.dockerHost.raw : null,
    selectedRuntimeEndpointId: typeof env?.selectedRuntimeEndpointId === 'string' ? env.selectedRuntimeEndpointId : null,
    runtimeCandidates: Array.isArray(env?.runtimeCandidates) ? env.runtimeCandidates : [],
    canProvision: assessment?.canProvision === true || state === 'not_provisioned' || state === 'needs_group_membership' || state === 'engine_stopped',
    action: actionByState[state] || ''
  };

  if (typeof assessment?.mode === 'string') runtime.mode = assessment.mode;
  if (typeof assessment?.distro === 'string') runtime.distro = assessment.distro;
  if (typeof assessment?.requiresAdmin === 'boolean') runtime.requiresAdmin = assessment.requiresAdmin;
  if (typeof assessment?.requiresRestart === 'boolean') runtime.requiresRestart = assessment.requiresRestart;
  if (typeof assessment?.setupActionLabel === 'string') runtime.setupActionLabel = assessment.setupActionLabel;
  if (typeof assessment?.packageManager === 'string') runtime.packageManager = assessment.packageManager;
  if (Array.isArray(assessment?.manualPackages)) {
    runtime.manualPackages = assessment.manualPackages.filter((item) => typeof item === 'string');
  }
  if (typeof assessment?.manualCommand === 'string') runtime.manualCommand = assessment.manualCommand;
  if (typeof assessment?.manualUrl === 'string') runtime.manualUrl = assessment.manualUrl;

  return runtime;
}

function runtimeReadyAssessment(env = null) {
  return normalizeRuntimeAssessment({ state: 'ready', detail: 'Runtime is ready.' }, env);
}

async function getRuntimeProvisioner() {
  const { RuntimeProvisioner } = await import('../docker_adapter/RuntimeProvisioner.mjs');
  return await RuntimeProvisioner.forPlatform({
    managedDir: path.join(app.getPath('userData'), 'runtime')
  });
}

async function assessRuntime(env = null) {
  if (env?.dockerAvailable) {
    const runtime = runtimeReadyAssessment(env);
    const candidates = runtime.runtimeCandidates;
    const hasRunningDesktop = candidates.some((candidate) => candidate?.provider === 'docker_desktop' && candidate.available === true);
    const hasRunningAlternative = candidates.some((candidate) => candidate?.provider !== 'docker_desktop' && candidate.available === true);
    if (!hasRunningDesktop && hasRunningAlternative) {
      try {
        const provisioner = await getRuntimeProvisioner();
        const assessment = provisioner ? await provisioner.assessDockerDesktop() : null;
        if (assessment?.state === 'engine_stopped' && assessment?.mode === 'docker_desktop') {
          const stopped = candidates.find((candidate) => (
            candidate?.provider === 'docker_desktop' &&
            candidate.available !== true &&
            candidate.source === 'known_socket'
          )) || candidates.find((candidate) => candidate?.provider === 'docker_desktop' && candidate.available !== true);
          if (stopped) {
            runtime.runtimeCandidates = candidates.map((candidate) => candidate === stopped
              ? { ...candidate, startable: true, state: 'engine_stopped' }
              : candidate);
          }
        }
      } catch {
        // Optional Docker Desktop discovery must not hide a ready fallback runtime.
      }
    }
    return runtime;
  }

  const provisioner = await getRuntimeProvisioner();
  if (!provisioner) {
    return normalizeRuntimeAssessment({
      state: 'unsupported',
      detail: 'Automatic Runtime Setup is not available on this system. Install Docker Desktop or Docker Engine, then refresh.'
    }, env);
  }

  try {
    const assessment = await provisioner.assess();
    return normalizeRuntimeAssessment(assessment, env);
  } catch (error) {
    return normalizeRuntimeAssessment({
      state: 'unsupported',
      detail: error?.message || 'Automatic Runtime Setup is not available on this system.'
    }, env);
  }
}

function runtimeDiagnosticsFromError(error, env = null) {
  return {
    checkedAt: new Date().toISOString(),
    reachable: false,
    dockerHost: typeof env?.dockerHost?.raw === 'string' ? env.dockerHost.raw : '',
    dockerHostKind: typeof env?.dockerHost?.kind === 'string' ? env.dockerHost.kind : '',
    dockerFlavor: typeof env?.dockerFlavor === 'string' ? env.dockerFlavor : '',
    diagnosticCode: typeof error?.code === 'string' ? error.code : (typeof env?.diagnosticCode === 'string' ? env.diagnosticCode : null),
    diagnosticMessage: mapDockerInterfaceErrorToUiMessage(error) || error?.message || env?.diagnosticMessage || 'Docker runtime diagnostics are unavailable.'
  };
}

async function collectRuntimeDiagnostics(docker, env = null) {
  if (!docker || typeof docker.getRuntimeDiagnostics !== 'function') {
    return {
      checkedAt: new Date().toISOString(),
      reachable: !!env?.dockerAvailable,
      dockerHost: typeof env?.dockerHost?.raw === 'string' ? env.dockerHost.raw : '',
      dockerHostKind: typeof env?.dockerHost?.kind === 'string' ? env.dockerHost.kind : '',
      dockerFlavor: typeof env?.dockerFlavor === 'string' ? env.dockerFlavor : '',
      diagnosticCode: typeof env?.diagnosticCode === 'string' ? env.diagnosticCode : null,
      diagnosticMessage: typeof env?.diagnosticMessage === 'string' ? env.diagnosticMessage : null
    };
  }

  try {
    return await docker.getRuntimeDiagnostics();
  } catch (error) {
    return runtimeDiagnosticsFromError(error, env);
  }
}

function bestEffortUiUrlFromInspect(inspect) {
  const ports = inspect?.NetworkSettings?.Ports;
  if (!ports || typeof ports !== 'object') return null;

  /** @type {{containerPort: number, hostPort: number}[]} */
  const candidates = [];
  for (const [containerPortSpec, bindings] of Object.entries(ports)) {
    const containerPort = Number(String(containerPortSpec || '').split('/')[0]);
    if (!Number.isFinite(containerPort) || containerPort <= 0 || containerPort > 65535) continue;
    for (const b of Array.isArray(bindings) ? bindings : []) {
      const hostPort = Number(b?.HostPort);
      if (!Number.isFinite(hostPort) || hostPort <= 0 || hostPort > 65535) continue;
      candidates.push({ containerPort, hostPort });
    }
  }

  if (!candidates.length) return null;

  // Prefer typical HTTP ports first. Agent Zero currently exposes 80/tcp.
  const preferredContainerPorts = [80, 7860, 3000, 8080, 5000, 9000, 9001, 9002];
  for (const p of preferredContainerPorts) {
    const match = candidates.find((c) => c.containerPort === p);
    if (match) return `http://127.0.0.1:${match.hostPort}/`;
  }

  // Avoid SSH (22) as a UI target.
  candidates.sort((a, b) => a.hostPort - b.hostPort);
  const fallback = candidates.find((c) => c.containerPort !== 22) || candidates[0];
  return `http://127.0.0.1:${fallback.hostPort}/`;
}

function parseHostPortFromLocalUrl(url) {
  try {
    const u = new URL(String(url));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const host = String(u.hostname || '').trim();
    if (!host) return null;
    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') return null;
    const port = Number(u.port);
    if (!Number.isFinite(port) || port <= 0 || port > 65535) return null;
    return { host: host === 'localhost' ? '127.0.0.1' : host, port };
  } catch {
    return null;
  }
}

function isHttpPortReachable(host, port, timeoutMs) {
  const p = Number(port);
  if (!Number.isFinite(p) || p <= 0 || p > 65535) return Promise.resolve(false);

  const hRaw = String(host || '').trim();
  const h = hRaw === 'localhost' || hRaw === '::1' ? '127.0.0.1' : hRaw;
  if (!h) return Promise.resolve(false);

  return new Promise((resolve) => {
    const req = http.request(
      {
        method: 'GET',
        hostname: h,
        port: p,
        path: '/',
        headers: {
          'User-Agent': 'A0-Launcher',
          'Accept': '*/*'
        }
      },
      (res) => {
        try {
          res.resume();
        } catch {
          // ignore
        }
        const status = Number(res.statusCode);
        resolve(Number.isFinite(status) && status > 0 && status < 500);
      }
    );
    req.once('error', () => resolve(false));
    req.setTimeout(Math.max(80, Math.floor(timeoutMs || 350)), () => {
      try {
        req.destroy();
      } catch {
        // ignore
      }
      resolve(false);
    });
    req.end();
  });
}

function instanceHealthUrl(instanceUrl) {
  const url = new URL(String(instanceUrl || ''));
  const basePath = String(url.pathname || '/').replace(/\/+$/, '');
  url.pathname = `${basePath || ''}${REMOTE_HEALTH_PATH}`;
  url.search = '';
  url.hash = '';
  return url;
}

function healthSnapshot(entry = null, fallbackStatus = 'checking') {
  const status = entry?.status === 'online' || entry?.status === 'offline' || entry?.status === 'checking'
    ? entry.status
    : fallbackStatus;
  const out = { status };
  if (typeof entry?.checkedAt === 'string') out.checkedAt = entry.checkedAt;
  if (typeof entry?.error === 'string' && entry.error) out.error = entry.error.slice(0, 160);
  return out;
}

// An Instance that opted in to an untrusted certificate is checked by the
// certificate rule instead of Node's CA list; the probe sends no credentials.
function requestInstanceHealth(url, timeoutMs = REMOTE_HEALTH_TIMEOUT_MS, { trustCertificate = false } = {}) {
  let parsed;
  try {
    parsed = url instanceof URL ? url : new URL(String(url || ''));
  } catch {
    return Promise.resolve({ online: false, error: 'Invalid remote health URL' });
  }

  const transport = parsed.protocol === 'https:' ? https : parsed.protocol === 'http:' ? http : null;
  if (!transport) return Promise.resolve({ online: false, error: 'Unsupported remote health URL' });
  const judgeCertificate = trustCertificate === true && transport === https;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    const req = transport.request(
      parsed,
      {
        method: 'GET',
        headers: {
          'User-Agent': 'A0-Launcher',
          'Accept': 'application/json,*/*'
        },
        // A reused connection no longer exposes the peer certificate, so a probe
        // that judges the certificate opens its own connection every time.
        ...(judgeCertificate ? { rejectUnauthorized: false, agent: false } : {})
      },
      (res) => {
        if (judgeCertificate && !tlsSocketAcceptable(res.socket, parsed.hostname)) {
          res.destroy();
          finish({ online: false, error: 'Certificate not accepted' });
          return;
        }
        const status = Number(res.statusCode);
        const chunks = [];
        let bytes = 0;
        let tooLarge = false;
        res.on('data', (chunk) => {
          if (tooLarge) return;
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          bytes += buffer.length;
          if (bytes > INSTANCE_HEALTH_BODY_MAX_BYTES) {
            tooLarge = true;
            chunks.length = 0;
            return;
          }
          chunks.push(buffer);
        });
        res.once('end', () => {
          let payload = null;
          if (!tooLarge && chunks.length) {
            try {
              payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch {
              // Health status remains useful when an older Instance returns no JSON metadata.
            }
          }
          finish({
            online: Number.isFinite(status) && status >= 200 && status < 400,
            statusCode: Number.isFinite(status) ? status : null,
            error: Number.isFinite(status) && status >= 400 ? `HTTP ${status}` : '',
            runtimeSource: runtimeSourceFromHealth(payload)
          });
        });
      }
    );
    req.once('error', (error) => {
      finish({ online: false, error: error?.code || error?.message || 'Health check failed' });
    });
    req.setTimeout(Math.max(250, Math.floor(timeoutMs || REMOTE_HEALTH_TIMEOUT_MS)), () => {
      try {
        req.destroy();
      } catch {
        // ignore
      }
      finish({ online: false, error: 'Health check timed out' });
    });
    req.end();
  });
}

function instanceHealthTarget(kind, instance = {}) {
  const id = String(kind === 'local' ? instance?.containerId : instance?.id || '').trim();
  if (!id) return null;
  const rawUrl = String(kind === 'local' ? instance?.uiUrl : instance?.url || '').trim();
  let url = '';
  try {
    if (rawUrl) url = instanceHealthUrl(rawUrl).href;
  } catch {
    // Invalid URLs are reported by the existing Instance state paths.
  }
  const trustCertificate = kind === 'remote' && instance?.allowUntrustedCertificate === true;
  return { key: `${kind}:${id}`, kind, url, trustCertificate };
}

async function ensureRuntimeIdentityCacheLoaded() {
  if (!runtimeIdentityCacheLoadPromise) {
    runtimeIdentityCacheLoadPromise = stateStore.readRuntimeIdentityCache()
      .then((cache) => {
        for (const [key, value] of Object.entries(cache?.entries || {})) {
          if (!/^(?:local|remote):[^\s]{1,256}$/u.test(key)) continue;
          const source = normalizeRuntimeSource(value?.runtimeSource);
          if (!source) continue;
          instanceHealthCache.set(key, {
            status: 'checking',
            url: sanitizeRuntimeText(value?.url, 2048),
            runtimeSource: source,
            seenAt: typeof value?.seenAt === 'string' ? value.seenAt : ''
          });
        }
      })
      .catch((error) => logDockerManagerError('runtime identity cache read', error));
  }
  await runtimeIdentityCacheLoadPromise;
}

function persistRuntimeIdentityCache() {
  const entries = Object.fromEntries(
    [...instanceHealthCache.entries()]
      .filter(([, entry]) => entry?.runtimeSource)
      .sort((a, b) => String(b[1]?.seenAt || '').localeCompare(String(a[1]?.seenAt || '')))
      .slice(0, RUNTIME_IDENTITY_CACHE_MAX_ENTRIES)
      .map(([key, entry]) => [key, {
        url: entry.url || '',
        runtimeSource: entry.runtimeSource,
        seenAt: entry.seenAt || ''
      }])
  );
  runtimeIdentityCacheWritePromise = runtimeIdentityCacheWritePromise
    .catch(() => {})
    .then(() => stateStore.writeRuntimeIdentityCache({ entries, updatedAt: new Date().toISOString() }))
    .catch((error) => logDockerManagerError('runtime identity cache write', error));
}

async function probeInstanceHealth(target) {
  const stored = instanceHealthCache.get(target.key) || null;
  const previous = stored && (target.kind === 'local' || stored.url === target.url) ? stored : null;
  try {
    const result = await requestInstanceHealth(target.url, REMOTE_HEALTH_TIMEOUT_MS, {
      trustCertificate: target.trustCertificate
    });
    const runtimeSource = result?.runtimeSource || previous?.runtimeSource || null;
    const changed = !!result?.runtimeSource && JSON.stringify(result.runtimeSource) !== JSON.stringify(previous?.runtimeSource || null);
    const entry = {
      status: result?.online ? 'online' : 'offline',
      checkedAt: new Date().toISOString(),
      error: result?.online ? '' : String(result?.error || 'Health check failed').slice(0, 160),
      url: target.url,
      runtimeSource,
      seenAt: result?.runtimeSource ? new Date().toISOString() : previous?.seenAt || ''
    };
    instanceHealthCache.set(target.key, entry);
    if (changed || stored?.url !== target.url) persistRuntimeIdentityCache();
    return entry;
  } catch (error) {
    const entry = {
      status: 'offline',
      checkedAt: new Date().toISOString(),
      error: error?.message || 'Health check failed',
      url: target.url,
      runtimeSource: previous?.runtimeSource || null,
      seenAt: previous?.seenAt || ''
    };
    instanceHealthCache.set(target.key, entry);
    return entry;
  } finally {
    instanceHealthPending.delete(target.key);
  }
}

function enrichInstancesWithHealth(instances = [], kind, options = {}) {
  const list = Array.isArray(instances) ? instances : [];
  const now = Date.now();
  const forceRefresh = options?.forceRefresh === true;
  return list.map((instance) => {
    const target = instanceHealthTarget(kind, instance);
    if (!target) return instance;
    const stored = instanceHealthCache.get(target.key) || null;
    const cached = stored && (!target.url || stored.url === target.url) ? stored : null;
    const checkedAtMs = isoToMs(cached?.checkedAt);
    const fresh = !forceRefresh && Number.isFinite(checkedAtMs) && now - checkedAtMs < REMOTE_HEALTH_CACHE_TTL_MS;
    const canProbe = !!target.url && (kind === 'remote' || String(instance?.state || '').toLowerCase() === 'running');
    const pending = instanceHealthPending.has(target.key);
    if (canProbe && (!cached || !fresh) && !pending) {
      const pendingProbe = probeInstanceHealth(target)
        .then(() => {
          const stateKey = kind === 'local' ? 'containers' : 'remoteInstances';
          if (_cachedState?.[stateKey]) {
            _cachedState = {
              ..._cachedState,
              [stateKey]: enrichInstancesWithHealth(_cachedState[stateKey], kind)
            };
            events.emit('state', _cachedState);
          }
        })
        .catch(() => {});
      instanceHealthPending.set(target.key, pendingProbe);
    }

    const enriched = applyRuntimeSource(instance, cached?.runtimeSource || null);
    return kind === 'remote'
      ? { ...enriched, health: healthSnapshot(cached, cached ? cached.status : 'checking') }
      : enriched;
  });
}

function enrichRemoteInstancesWithHealth(remoteInstances = [], options = {}) {
  return enrichInstancesWithHealth(remoteInstances, 'remote', options);
}

function enrichLocalInstancesWithHealth(containers = [], options = {}) {
  return enrichInstancesWithHealth(containers, 'local', options);
}

function applyRemoteInstanceCredentials(remoteInstances, remoteInstanceCredentials) {
  const credentials = isPlainObject(remoteInstanceCredentials) ? remoteInstanceCredentials : {};
  return (Array.isArray(remoteInstances) ? remoteInstances : []).map((remote) => {
    const id = typeof remote?.id === 'string' ? remote.id : '';
    const credential = id && isPlainObject(credentials[id]) && credentials[id].saved ? credentials[id] : null;
    if (!credential) return remote;
    return {
      ...remote,
      launcherCredentials: {
        saved: true,
        username: typeof credential.username === 'string' ? credential.username : '',
        updatedAt: typeof credential.updatedAt === 'string' ? credential.updatedAt : ''
      }
    };
  });
}

async function waitForHttpPort(host, port, options = {}) {
  const timeoutMs = Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : 60_000;
  const intervalMs = Number.isFinite(Number(options.intervalMs)) ? Number(options.intervalMs) : 450;
  const attemptTimeoutMs =
    Number.isFinite(Number(options.attemptTimeoutMs)) ? Number(options.attemptTimeoutMs) : UI_READY_ATTEMPT_TIMEOUT_MS;
  const onTick = typeof options.onTick === 'function' ? options.onTick : null;
  const signal = options?.signal && typeof options.signal === 'object' ? options.signal : null;

  const startedAt = Date.now();
  let lastTickSeconds = -1;

  while (Date.now() - startedAt < timeoutMs) {
    throwIfBackgroundOperationCanceled(signal);
    // eslint-disable-next-line no-await-in-loop
    const ok = await isHttpPortReachable(host, port, attemptTimeoutMs);
    throwIfBackgroundOperationCanceled(signal);
    if (ok) return true;

    const seconds = Math.floor((Date.now() - startedAt) / 1000);
    if (onTick && seconds !== lastTickSeconds) {
      lastTickSeconds = seconds;
      try {
        onTick(seconds);
      } catch {
        // ignore
      }
    }

    // eslint-disable-next-line no-await-in-loop
    await abortableBackgroundDelay(intervalMs, signal);
  }

  throwIfBackgroundOperationCanceled(signal);
  if (onTick) {
    const seconds = Math.floor((Date.now() - startedAt) / 1000);
    try {
      onTick(seconds);
    } catch {
      // ignore
    }
  }

  return false;
}

async function waitForUiReachable(docker, containerId, options = {}) {
  try {
    const inspect = await docker.inspectContainer(containerId);
    const uiUrl = bestEffortUiUrlFromInspect(inspect);
    const hp = parseHostPortFromLocalUrl(uiUrl);
    if (!hp) return { uiUrl: null, ok: false };
    const ok = await waitForHttpPort(hp.host, hp.port, options);
    return { uiUrl, ok };
  } catch (error) {
    if (error?.code === 'OP_CANCELED') throw error;
    return { uiUrl: null, ok: false };
  }
}

async function waitForStartedLocalInstanceUi(docker, containerId, options = {}) {
  const onStatus = typeof options.onStatus === 'function' ? options.onStatus : null;
  if (onStatus) onStatus({ message: 'Waiting for UI', uiReady: false });
  const waitRes = await waitForUiReachable(docker, containerId, {
    timeoutMs: Number.isFinite(Number(options.timeoutMs)) ? Number(options.timeoutMs) : UI_READY_TIMEOUT_MS,
    intervalMs: Number.isFinite(Number(options.intervalMs)) ? Number(options.intervalMs) : 450,
    attemptTimeoutMs: Number.isFinite(Number(options.attemptTimeoutMs))
      ? Number(options.attemptTimeoutMs)
      : UI_READY_ATTEMPT_TIMEOUT_MS,
    signal: options.signal
  });
  if (!waitRes.ok) {
    const err = new Error('Agent Zero started, but the UI is not reachable yet.');
    err.code = 'UI_NOT_READY';
    throw err;
  }
  if (onStatus) {
    onStatus({
      message: 'UI ready',
      uiReady: true,
      uiUrl: waitRes.uiUrl || ''
    });
  }
  return waitRes;
}

function computeImageBytesStats(localImages) {
  const byId = new Map();
  let maxImageBytes = 0;

  for (const img of localImages || []) {
    const id = typeof img?.imageId === 'string' ? img.imageId : '';
    const size = Number(img?.sizeBytes);
    if (!id) continue;
    if (!Number.isFinite(size) || size <= 0) continue;
    const prev = byId.get(id) || 0;
    const next = size > prev ? size : prev;
    byId.set(id, next);
    if (next > maxImageBytes) maxImageBytes = next;
  }

  if (!byId.size) return { usedBytes: null, maxImageBytes: null };

  let usedBytes = 0;
  for (const v of byId.values()) usedBytes += v;
  return {
    usedBytes: Number.isFinite(usedBytes) ? Math.floor(usedBytes) : null,
    maxImageBytes: Number.isFinite(maxImageBytes) && maxImageBytes > 0 ? Math.floor(maxImageBytes) : null
  };
}

async function localImageIdForTag(docker, imageRepo, tag) {
  try {
    const localImages = await docker.listLocalImages(imageRepo);
    return localImageIdForTagFromList(localImages, tag);
  } catch {
    return '';
  }
}

function localImageForTagFromList(localImages, tag) {
  const t = String(tag || '').trim();
  return (Array.isArray(localImages) ? localImages : []).find((img) => img?.tag === t) || null;
}

function localImageIdForTagFromList(localImages, tag) {
  const match = localImageForTagFromList(localImages, tag);
  return typeof match?.imageId === 'string' ? match.imageId.trim() : '';
}

async function removeReplacedLocalImage(docker, imageRepo, tag, previousImageId) {
  const oldId = String(previousImageId || '').trim();
  if (!oldId) return false;

  let localImages = [];
  try {
    localImages = await docker.listLocalImages(imageRepo);
  } catch {
    return false;
  }

  const currentImageId = localImageIdForTagFromList(localImages, tag);
  if (!currentImageId || currentImageId === oldId) return false;
  if ((Array.isArray(localImages) ? localImages : []).some((img) => String(img?.imageId || '').trim() === oldId)) return false;

  try {
    await docker.removeLocalImage(oldId, { force: false });
    return true;
  } catch (error) {
    if (error?.code !== 'CONFLICT' && error?.code !== 'NOT_FOUND') {
      logDockerManagerError('removeReplacedLocalImage', error, { tag, imageId: shortLogId(oldId) });
    }
    return false;
  }
}

function applyLocalInstanceIdentity(containers, localInstanceNames, localInstanceColors, localInstanceIcons, localInstanceCredentials) {
  const names = isPlainObject(localInstanceNames) ? localInstanceNames : {};
  const colors = isPlainObject(localInstanceColors) ? localInstanceColors : {};
  const icons = isPlainObject(localInstanceIcons) ? localInstanceIcons : {};
  const credentials = isPlainObject(localInstanceCredentials) ? localInstanceCredentials : {};
  return (Array.isArray(containers) ? containers : []).map((container) => {
    const id = typeof container?.containerId === 'string' ? container.containerId : '';
    const override = id && typeof names[id] === 'string' ? names[id] : '';
    const color = id && typeof colors[id] === 'string' ? colors[id] : '';
    const icon = id && typeof icons[id] === 'string' ? icons[id] : '';
    const credential = id && isPlainObject(credentials[id]) && credentials[id].saved ? credentials[id] : null;
    if (!override && !color && !icon && !credential) return container;
    return {
      ...container,
      ...(override ? { instanceName: override } : {}),
      ...(color ? { instanceColor: color } : {}),
      ...(icon ? { instanceIcon: icon } : {}),
      ...(credential
        ? {
            launcherCredentials: {
              saved: true,
              username: typeof credential.username === 'string' ? credential.username : '',
              updatedAt: typeof credential.updatedAt === 'string' ? credential.updatedAt : ''
            }
          }
        : {})
    };
  });
}

function topologyNodeIdForLocal(containerId) {
  const id = typeof containerId === 'string' ? containerId.trim() : '';
  return id ? `local:${id}` : '';
}

function topologyNodeIdForRemote(remoteId) {
  const id = typeof remoteId === 'string' ? remoteId.trim() : '';
  return id ? `remote:${id}` : '';
}

function topologyNodeKind(nodeId) {
  const id = typeof nodeId === 'string' ? nodeId : '';
  if (id.startsWith('local:')) return 'local';
  if (id.startsWith('remote:')) return 'remote';
  return '';
}

function topologyContainerIdFromNodeId(nodeId) {
  const id = stateStore.normalizeTopologyNodeId(nodeId);
  return id.startsWith('local:') ? id.slice('local:'.length) : '';
}

function topologyAliasForContainer(containerId) {
  const id = assertContainerId(containerId);
  return `a0-${id.slice(0, 12).toLowerCase()}`;
}

function topologyEdgeNeedsLocalNetwork(edge) {
  return edge?.mode === 'local_network' &&
    topologyNodeKind(edge.source) === 'local' &&
    topologyNodeKind(edge.target) === 'local';
}

function topologyNetworkOwnsLabels(network) {
  const labels = isPlainObject(network?.labels) ? network.labels : {};
  for (const [key, value] of Object.entries(TOPOLOGY_NETWORK_LABELS)) {
    if (labels[key] !== value) return false;
  }
  return true;
}

function topologyNetworkAttachment(network, containerId) {
  const id = typeof containerId === 'string' ? containerId.trim() : '';
  const containers = isPlainObject(network?.containers) ? network.containers : {};
  for (const [key, entry] of Object.entries(containers)) {
    if (key === id || key.startsWith(id) || id.startsWith(key)) return entry || {};
  }
  return null;
}

function deriveTopology(rawTopology, containers = [], remoteInstances = [], options = {}) {
  const saved = stateStore.normalizeTopology(rawTopology);
  const savedNodes = new Map(saved.nodes.map((node) => [node.id, node]));
  const nodes = [];
  const known = new Set();

  const pushNode = (node) => {
    if (!node?.id || known.has(node.id)) return;
    known.add(node.id);
    nodes.push(node);
  };

  for (const container of Array.isArray(containers) ? containers : []) {
    const containerId = typeof container?.containerId === 'string' ? container.containerId : '';
    const id = stateStore.normalizeTopologyNodeId(topologyNodeIdForLocal(containerId));
    if (!id) continue;
    const savedNode = savedNodes.get(id) || {};
    pushNode({
      id,
      kind: 'local',
      containerId,
      label: container.instanceName || container.containerName || 'Local Instance',
      role: savedNode.role || 'peer',
      purpose: savedNode.purpose || '',
      position: savedNode.position || null,
      available: true,
      state: typeof container.state === 'string' ? container.state : null,
      status: typeof container.status === 'string' ? container.status : null,
      uiUrl: typeof container.uiUrl === 'string' ? container.uiUrl : '',
      instanceColor: typeof container.instanceColor === 'string' ? container.instanceColor : '',
      versionTag: typeof container.versionTag === 'string' ? container.versionTag : typeof container.tag === 'string' ? container.tag : ''
    });
  }

  for (const remote of Array.isArray(remoteInstances) ? remoteInstances : []) {
    const remoteId = typeof remote?.id === 'string' ? remote.id : '';
    const id = stateStore.normalizeTopologyNodeId(topologyNodeIdForRemote(remoteId));
    if (!id) continue;
    const savedNode = savedNodes.get(id) || {};
    pushNode({
      id,
      kind: 'remote',
      instanceId: remoteId,
      label: remote.name || 'Remote Instance',
      role: savedNode.role || 'peer',
      purpose: savedNode.purpose || '',
      position: savedNode.position || null,
      available: true,
      url: typeof remote.url === 'string' ? remote.url : '',
      instanceColor: typeof remote.color === 'string' ? remote.color : ''
    });
  }

  for (const edge of saved.edges) {
    for (const nodeId of [edge.source, edge.target]) {
      if (known.has(nodeId)) continue;
      const kind = topologyNodeKind(nodeId);
      if (!kind) continue;
      const savedNode = savedNodes.get(nodeId) || {};
      pushNode({
        id: nodeId,
        kind,
        label: kind === 'local' ? 'Missing local Instance' : 'Missing remote Instance',
        role: savedNode.role || 'peer',
        position: savedNode.position || null,
        available: false,
        missing: true
      });
    }
  }

  const network = options?.network || null;
  const networkMissing = options?.networkMissing === true;
  const networkConflict = network && !topologyNetworkOwnsLabels(network);
  const edges = saved.edges.map((edge) => {
    const sourceMissing = !known.has(edge.source) || nodes.find((node) => node.id === edge.source)?.missing === true;
    const targetMissing = !known.has(edge.target) || nodes.find((node) => node.id === edge.target)?.missing === true;
    let status = edge.mode === 'metadata' ? 'metadata' : 'ready';
    let canConnect = edge.mode !== 'metadata';
    let canDisconnect = false;

    if (sourceMissing || targetMissing) {
      status = 'missing_endpoint';
      canConnect = false;
    } else if (edge.connection) {
      canConnect = false;
      canDisconnect = true;
      if (!topologyEdgeNeedsLocalNetwork(edge)) {
        status = 'connected';
      } else if (networkMissing) {
        status = 'missing_network';
      } else if (networkConflict) {
        status = 'network_conflict';
      } else if (network) {
        const sourceId = topologyContainerIdFromNodeId(edge.source);
        const targetId = topologyContainerIdFromNodeId(edge.target);
        const sourceAttached = !!topologyNetworkAttachment(network, sourceId);
        const targetAttached = !!topologyNetworkAttachment(network, targetId);
        status = sourceAttached && targetAttached ? 'connected' : 'not_attached';
      } else {
        status = 'connected';
      }
    }

    return {
      ...edge,
      status,
      canConnect,
      canDisconnect,
      networkName: edge.connection?.networkName || (edge.mode === 'local_network' ? TOPOLOGY_NETWORK_NAME : ''),
      sourceMissing,
      targetMissing
    };
  });

  return {
    version: 1,
    networkName: TOPOLOGY_NETWORK_NAME,
    nodes,
    edges
  };
}

// The map follows added, renamed and removed Instances without asking Docker again,
// so the link statuses it already knows stay as they are.
function topologyWithInstances(topology, containers, remoteInstances) {
  const known = new Map(topology.edges.map((edge) => [edge.id, edge]));
  const next = deriveTopology(topology, containers, remoteInstances);
  const edges = next.edges
    .filter((edge) => !edge.sourceMissing && !edge.targetMissing)
    .map((edge) => {
      const { status, canConnect, canDisconnect } = known.get(edge.id);
      return { ...edge, status, canConnect, canDisconnect };
    });
  return { ...next, nodes: next.nodes.filter((node) => !node.missing), edges };
}

async function inspectTopologyNetworkForState(docker, topology) {
  const hasConnectedEdge = Array.isArray(topology?.edges) && topology.edges.some((edge) => edge?.connection?.networkName);
  if (!hasConnectedEdge || !docker || typeof docker.inspectNetwork !== 'function') return { network: null, networkMissing: false };
  try {
    return { network: await docker.inspectNetwork(TOPOLOGY_NETWORK_NAME), networkMissing: false };
  } catch (error) {
    if (error?.code === 'NOT_FOUND' || Number(error?.details?.statusCode) === 404) {
      return { network: null, networkMissing: true };
    }
    return { network: null, networkMissing: false };
  }
}

async function bestEffortFreeBytesForUserData() {
  try {
    if (typeof fs.statfs !== 'function') return null;
    const dir = app.getPath('userData');
    const s = await fs.statfs(dir);
    const bsize = Number(s?.bsize);
    const bavail = Number(s?.bavail);
    if (!Number.isFinite(bsize) || !Number.isFinite(bavail)) return null;
    const freeBytes = bsize * bavail;
    return Number.isFinite(freeBytes) ? Math.max(0, Math.floor(freeBytes)) : null;
  } catch {
    return null;
  }
}

function estimateAfterUpdateBytes(freeBytes, latestReleaseTag, localByTag, imageStats) {
  if (!Number.isFinite(Number(freeBytes))) return null;
  if (!latestReleaseTag) return null;
  if (localByTag && localByTag.has(latestReleaseTag)) return Math.max(0, Math.floor(Number(freeBytes)));

  const maxImageBytes = imageStats?.maxImageBytes;
  if (!Number.isFinite(Number(maxImageBytes))) return null;
  const estimate = Number(freeBytes) - Number(maxImageBytes);
  return Number.isFinite(estimate) ? Math.max(0, Math.floor(estimate)) : null;
}

const events = new EventEmitter();
events.setMaxListeners(50);

let _cachedState = null;
let _refreshRequestSequence = 0;
let _currentOperation = null;
const _abortControllers = new Map();
const _warmLayerSizes = { running: false, lastImageRepo: '', lastStartedAtMs: 0 };
const _backgroundOperations = new Map();
const _backgroundAbortControllers = new Map();
const _containerOperationChains = new Map();
let _topologyOperationChain = Promise.resolve();

function enqueueTopologyOperation(run) {
  if (typeof run !== 'function') {
    const err = new Error('Invalid topology operation');
    err.code = 'INVALID_TOPOLOGY_OPERATION';
    throw err;
  }
  const previous = _topologyOperationChain;
  const next = previous.then(run, run);
  _topologyOperationChain = next.catch(() => {});
  return next;
}

function publishCachedState(patch = {}) {
  if (!_cachedState) return;
  _refreshRequestSequence += 1;
  _cachedState = { ..._cachedState, ...patch };
  if (_cachedState.topology && !patch.topology && (patch.containers || patch.remoteInstances)) {
    _cachedState.topology = topologyWithInstances(_cachedState.topology, _cachedState.containers, _cachedState.remoteInstances);
  }
  events.emit('state', _cachedState);
}

function patchCachedLocalInstance(containerId, patch = {}) {
  if (!Array.isArray(_cachedState?.containers)) return;
  publishCachedState({
    containers: _cachedState.containers.map((container) =>
      container?.containerId === containerId ? { ...container, ...patch } : container
    )
  });
}

function patchCachedRemoteInstance(instanceId, patch = {}, options = {}) {
  if (!Array.isArray(_cachedState?.remoteInstances)) return;
  // Full saved records omit disabled trust; credential-only patches preserve it.
  if (Object.hasOwn(patch, 'url')) {
    patch = { ...patch, allowUntrustedCertificate: patch.allowUntrustedCertificate === true };
  }
  let found = false;
  const remoteInstances = _cachedState.remoteInstances.map((remote) => {
    if (remote?.id !== instanceId) return remote;
    found = true;
    return { ...remote, ...patch };
  });
  if (!found && options?.append === true) remoteInstances.push({ ...patch, id: instanceId });
  publishCachedState({ remoteInstances: enrichRemoteInstancesWithHealth(remoteInstances) });
}

function backgroundOperationsSnapshot() {
  return Array.from(_backgroundOperations.values()).map((op) => ({ ...op }));
}

function stateWithBackgroundOperations(state = null) {
  const base = state && typeof state === 'object' ? state : {};
  return { ...base, backgroundOperations: backgroundOperationsSnapshot() };
}

function emitBackgroundOperationsState() {
  if (!_cachedState) return;
  _cachedState = stateWithBackgroundOperations(_cachedState);
  events.emit('state', _cachedState);
}

function updateBackgroundOperation(opId, patch = {}) {
  const current = _backgroundOperations.get(opId);
  if (!current) return null;
  const next = { ...current, ...(patch || {}) };
  _backgroundOperations.set(opId, next);
  emitBackgroundOperationsState();
  return next;
}

function finishBackgroundOperation(opId, status, error = null) {
  const errorMessage = error
    ? mapDockerInterfaceErrorToUiMessage(error) || error?.message || 'Operation failed'
    : '';
  updateBackgroundOperation(opId, {
    status,
    finishedAt: nowIso(),
    message: status === 'failed' ? errorMessage : '',
    error: errorMessage || null,
    errorCode: error?.code || null
  });
}

function backgroundOperationCanceledError() {
  const err = new Error('Operation canceled.');
  err.code = 'OP_CANCELED';
  return err;
}

function throwIfBackgroundOperationCanceled(signal) {
  if (signal?.aborted) throw backgroundOperationCanceledError();
}

function abortableBackgroundDelay(ms, signal) {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  throwIfBackgroundOperationCanceled(signal);
  return new Promise((resolve, reject) => {
    const done = () => {
      signal.removeEventListener?.('abort', onAbort);
      resolve();
    };
    const onAbort = () => {
      clearTimeout(timer);
      reject(backgroundOperationCanceledError());
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener?.('abort', onAbort, { once: true });
  });
}

function activeBackgroundOperationForContainer(containerId, type = '') {
  const id = String(containerId || '').trim();
  if (!id) return null;
  return Array.from(_backgroundOperations.values()).find((op) => {
    if (!op || op.containerId !== id) return false;
    if (op.status !== 'queued' && op.status !== 'running') return false;
    return !type || op.type === type;
  }) || null;
}

function abortRunningBackgroundOperationForContainer(containerId, type = '') {
  const id = String(containerId || '').trim();
  if (!id) return false;
  const op = Array.from(_backgroundOperations.values()).find((candidate) => {
    if (!candidate || candidate.containerId !== id) return false;
    if (candidate.status !== 'running') return false;
    return !type || candidate.type === type;
  }) || null;
  const controller = op?.opId ? _backgroundAbortControllers.get(op.opId) : null;
  if (!controller) return false;
  updateBackgroundOperation(op.opId, { message: 'Stopping' });
  controller.abort();
  return true;
}

function pruneBackgroundOperation(opId) {
  if (!_backgroundOperations.delete(opId)) return;
  emitBackgroundOperationsState();
}

function enqueueContainerOperation({ type, containerId, message, run }) {
  const id = assertContainerId(containerId);
  if (typeof run !== 'function') {
    const err = new Error('Invalid operation');
    err.code = 'INVALID_OPERATION';
    throw err;
  }

  const opId = `bg_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
  _backgroundOperations.set(opId, {
    opId,
    type,
    status: 'queued',
    containerId: id,
    queuedAt: nowIso(),
    startedAt: null,
    finishedAt: null,
    message: message || '',
    error: null,
    errorCode: null
  });
  emitBackgroundOperationsState();

  const previous = _containerOperationChains.get(id) || Promise.resolve();
  const task = previous
    .catch(() => {})
    .then(async () => {
      const controller = new AbortController();
      _backgroundAbortControllers.set(opId, controller);
      updateBackgroundOperation(opId, {
        status: 'running',
        startedAt: nowIso(),
        message: message || ''
      });
      let failure = null;
      try {
        await run(id, opId, { signal: controller.signal });
      } catch (error) {
        failure = error;
      }

      try {
        await refreshDockerManager({ forceRefresh: false });
      } catch {
        // Keep background action completion independent from inventory refresh.
      } finally {
        _backgroundAbortControllers.delete(opId);
        if (failure) finishBackgroundOperation(opId, failure?.code === 'OP_CANCELED' ? 'canceled' : 'failed', failure);
        else finishBackgroundOperation(opId, 'completed');
        setTimeout(() => {
          pruneBackgroundOperation(opId);
        }, 2000);
      }
    });

  const trackedTask = task.finally(() => {
    if (_containerOperationChains.get(id) === trackedTask) {
      _containerOperationChains.delete(id);
    }
  });
  _containerOperationChains.set(id, trackedTask);

  return { opId, queued: true, background: true };
}

function scheduleLayerSizesWarmup(docker, imageRepo, tags) {
  const repo = (imageRepo || '').trim();
  if (!repo) return;

  if (_warmLayerSizes.running) return;
  const nowMs = Date.now();
  if (_warmLayerSizes.lastImageRepo === repo && Number.isFinite(_warmLayerSizes.lastStartedAtMs) && nowMs - _warmLayerSizes.lastStartedAtMs < 10 * 60 * 1000) {
    return;
  }

  _warmLayerSizes.running = true;
  _warmLayerSizes.lastImageRepo = repo;
  _warmLayerSizes.lastStartedAtMs = nowMs;

  setTimeout(() => {
    (async () => {
      if (_currentOperation && _currentOperation.status === 'running') return;

      const seen = new Set();
      const ordered = [];
      for (const t of tags || []) {
        const s = (t || '').trim();
        if (!s || seen.has(s)) continue;
        seen.add(s);
        ordered.push(s);
      }

      const limit = Math.min(25, ordered.length);
      for (let i = 0; i < limit; i += 1) {
        const tag = ordered[i];
        try {
          await docker.getRemoteLayerSizes(repo, tag, { os: 'linux' });
        } catch (error) {
          const code = error?.code || error?.details?.code || '';
          if (code === 'REGISTRY_RATE_LIMIT') break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
    })().catch(() => {}).finally(() => {
      _warmLayerSizes.running = false;
    });
  }, 0);
}

function getCurrentOperation() {
  return _currentOperation;
}

function requireNoRunningOperation() {
  if (_currentOperation && _currentOperation.status === 'running') {
    const err = new Error('Another operation is already running');
    err.code = 'OP_IN_PROGRESS';
    throw err;
  }
}

function beginOperation(type, targetTag, options = {}) {
  requireNoRunningOperation();
  const presentation = options?.presentation === 'toast' ? 'toast' : 'modal';
  const opId = `op_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
  _currentOperation = {
    opId,
    type,
    presentation,
    status: 'running',
    startedAt: nowIso(),
    finishedAt: null,
    targetTag: targetTag || null,
    progress: null,
    downloadProgress: null,
    extractProgress: null,
    message: null,
    headline: null,
    detail: null,
    phase: null,
    steps: null,
    indeterminate: false,
    canCancel: false,
    error: null,
    errorCode: null
  };
  events.emit('progress', { ..._currentOperation });
  return opId;
}

function updateOperationProgress(patch) {
  if (!_currentOperation) return;
  _currentOperation = { ..._currentOperation, ...(patch || {}) };
  events.emit('progress', { ..._currentOperation });
}

function finishOperation(status, errorMessage, errorCode = null) {
  if (!_currentOperation) return;
  _currentOperation = {
    ..._currentOperation,
    status,
    finishedAt: nowIso(),
    canCancel: false,
    indeterminate: false,
    error: errorMessage || null,
    errorCode: errorCode || null
  };
  events.emit('progress', { ..._currentOperation });
}

async function buildDerivedState(options = {}) {
  const forceRefresh = !!options.forceRefresh;
  const imageRepo = getBackendImageRepo();
  const githubRepo = getBackendGithubRepo();
  await ensureRuntimeIdentityCacheLoaded();

  const docker = await getManagedDocker(imageRepo, { forceRefresh });

  const env = await docker.getEnvironment();
  let runtime = await assessRuntime(env);
  let runtimeDiagnostics = null;
  if (!env?.dockerAvailable) {
    runtimeDiagnostics = await collectRuntimeDiagnostics(docker, env);
    if (runtimeDiagnostics?.reachable) {
      runtime = runtimeReadyAssessment(env);
    }
  }
  const dockerAvailable = !!(env?.dockerAvailable || runtimeDiagnostics?.reachable);

  const [retentionPolicy, portPreferences, storagePreferences, instanceDefaults, a0Tag, restoreInstanceTabs, hostAccess, remoteInstances, rawTopology, remoteInstanceCredentials, localInstanceNames, localInstanceColors, localInstanceIcons, localInstanceCredentials, installabilityCache, releasesResult, localImages, rawContainers, freeBytes, remoteTags] =
    await Promise.all([
      stateStore.readRetentionPolicy(),
      stateStore.readPortPreferences(),
      stateStore.readStoragePreferences(),
      stateStore.readInstanceDefaults(),
      stateStore.readA0TagSettings(),
      stateStore.readRestoreInstanceTabs(),
      stateStore.readHostAccessSettings(),
      stateStore.readRemoteInstances(),
      stateStore.readTopology(),
      stateStore.readRemoteInstanceCredentialsMetadata(),
      stateStore.readLocalInstanceNames(),
      stateStore.readLocalInstanceColors(),
      stateStore.readLocalInstanceIcons(),
      stateStore.readLocalInstanceCredentialsMetadata(),
      stateStore.readInstallabilityCache(),
      releasesClient.listOfficialReleases({ githubRepo, forceRefresh }).catch((error) => {
        logDockerManagerError('inventory.listOfficialReleases', error);
        return { releases: [], offline: true, lastSyncedAt: null };
      }),
      dockerAvailable ? docker.listLocalImages(imageRepo) : [],
      dockerAvailable ? docker.listContainers(imageRepo) : [],
      bestEffortFreeBytesForUserData(),
      docker.listRemoteTags(imageRepo).catch(() => null)
    ]);
  let containers = enrichLocalInstancesWithHealth(applyLocalInstanceIdentity(
    await enrichContainersWithGitBranch(docker, await enrichContainersWithWorkspaceStorage(docker, rawContainers)),
    localInstanceNames,
    localInstanceColors,
    localInstanceIcons,
    localInstanceCredentials
  ), { forceRefresh });
  const topologyNetworkState = await inspectTopologyNetworkForState(docker, rawTopology);
  const topology = deriveTopology(rawTopology, containers, remoteInstances, topologyNetworkState);

  const releases = Array.isArray(releasesResult?.releases) ? releasesResult.releases : [];
  const offline = !!releasesResult?.offline;
  const lastSyncedAt = releasesResult?.lastSyncedAt || null;
  const remoteInstancesWithHealth = enrichRemoteInstancesWithHealth(
    applyRemoteInstanceCredentials(remoteInstances, remoteInstanceCredentials),
    { forceRefresh }
  );

  // Trim dead official releases: allow gaps, but once we see 2 missing in a row,
  // assume we've reached the tail where older tags are no longer available on Docker Hub.
  const remoteTagList = Array.isArray(remoteTags) ? remoteTags : [];
  const remoteTagSet = remoteTagList.length ? new Set(remoteTagList) : null;
  let releasesForUi = releases;
  if (remoteTagSet) {
    const trimmed = [];
    let missingStreak = 0;
    for (const r of releases) {
      const t = (r?.tag || '').trim();
      if (!t) continue;
      if (remoteTagSet.has(t)) {
        trimmed.push(r);
        missingStreak = 0;
        continue;
      }
      missingStreak += 1;
      if (missingStreak >= 2) break;
    }
    releasesForUi = trimmed;
  }

  const activeName = retention.getActiveContainerName(imageRepo);
  const activeContainer = (containers || []).find((c) => c && c.containerName === activeName) || null;
  const activeTag = activeContainer?.tag || null;
  const activeState = typeof activeContainer?.state === 'string' ? activeContainer.state : null;

  let uiUrl = null;
  if (activeContainer && activeContainer.containerId && String(activeState || '').toLowerCase() === 'running') {
    try {
      const inspect = await docker.inspectContainer(activeContainer.containerId);
      const candidate = bestEffortUiUrlFromInspect(inspect);
      if (candidate) {
        const hp = parseHostPortFromLocalUrl(candidate);
        if (hp) {
          const ok = await isHttpPortReachable(hp.host, hp.port, UI_READY_ATTEMPT_TIMEOUT_MS);
          uiUrl = ok ? candidate : null;
        }
      }
    } catch {
      // best-effort only
    }
  }

  const retainedInstances = [];
  for (const c of containers || []) {
    const name = c?.containerName || '';
    const parsed = retention.parseRetainedContainerName(name);
    if (!parsed) continue;
    retainedInstances.push({
      containerId: c?.containerId || '',
      containerName: name,
      versionTag: parsed.tag,
      retainedAt: parsed.retainedAt
    });
  }
  retainedInstances.sort((a, b) => {
    const ams = isoToMs(a.retainedAt);
    const bms = isoToMs(b.retainedAt);
    if (Number.isFinite(bms) && Number.isFinite(ams)) return bms - ams;
    return String(b.retainedAt).localeCompare(String(a.retainedAt));
  });

  const localByTag = new Map();
  for (const img of localImages || []) {
    const tag = (img?.tag || '').trim();
    if (!tag) continue;
    if (!localByTag.has(tag)) localByTag.set(tag, img);
  }

  const latestReleaseTag = releasesForUi.length ? releasesForUi[0].tag : null;
  const imageStats = computeImageBytesStats(localImages);
  const tagsToProbe = new Set();
  for (const tag of CHANNEL_TAGS) tagsToProbe.add(tag);
  if (latestReleaseTag) tagsToProbe.add(latestReleaseTag);
  if (activeTag && (isChannelTag(activeTag) || isSemverReleaseTag(activeTag))) tagsToProbe.add(activeTag);
  for (const inst of retainedInstances) {
    if (inst.versionTag && (isChannelTag(inst.versionTag) || isSemverReleaseTag(inst.versionTag))) {
      tagsToProbe.add(inst.versionTag);
    }
  }
  for (const tag of localByTag.keys()) {
    if (isSemverReleaseTag(tag)) tagsToProbe.add(tag);
  }
  for (const t of CANONICAL_LOCAL_TAGS) {
    if (localByTag.has(t)) tagsToProbe.add(t);
  }

  const nowMs = Date.now();
  const cache = installabilityCache && typeof installabilityCache === 'object' ? installabilityCache : { entries: {} };
  const entries = cache.entries && typeof cache.entries === 'object' ? cache.entries : {};
  let cacheChanged = false;

  const shouldProbeRemote = !offline || forceRefresh;
  if (shouldProbeRemote) {
    for (const tag of tagsToProbe) {
      const existing = entries[tag];
      const existingStatus = existing?.status || 'unknown';
      const checkedAtMs = isoToMs(existing?.checkedAt);
      const recheckAfterMs = isoToMs(existing?.recheckAfter);

      let fresh = false;
      if (!forceRefresh) {
        const tagUpdatedAtMs = isoToMs(existing?.tagUpdatedAt);
        const tagMetadataCheckedAtMs = isoToMs(existing?.tagMetadataCheckedAt);
        const channelMetadataFresh = !isVisibleChannelTag(tag) ||
          Number.isFinite(tagUpdatedAtMs) ||
          (Number.isFinite(tagMetadataCheckedAtMs) && nowMs - tagMetadataCheckedAtMs < 24 * 60 * 60 * 1000);
        if (
          existingStatus === 'installable' &&
          Number.isFinite(checkedAtMs) &&
          nowMs - checkedAtMs < 24 * 60 * 60 * 1000 &&
          channelMetadataFresh
        ) {
          fresh = true;
        }
        if (existingStatus === 'not_yet_available' && Number.isFinite(recheckAfterMs) && nowMs < recheckAfterMs) {
          fresh = true;
        }
      }

      if (fresh) continue;

      try {
        const digestInfo = await docker.getRemoteDigest(imageRepo, tag);
        const exists = !!digestInfo?.exists;
        if (exists) {
          const tagMetadata = await bestEffortRemoteTagMetadata(docker, imageRepo, tag);
          const existingTagUpdatedAt = normalizeIsoString(existing?.tagUpdatedAt);
          entries[tag] = {
            status: 'installable',
            checkedAt: nowIso(),
            recheckAfter: null,
            digest: digestInfo?.digest || null,
            contentType: digestInfo?.contentType || null,
            tagUpdatedAt: tagMetadata?.tagUpdatedAt || existingTagUpdatedAt || null,
            tagMetadataCheckedAt: tagMetadata?.tagMetadataCheckedAt || null
          };
        } else {
          entries[tag] = {
            status: 'not_yet_available',
            checkedAt: nowIso(),
            recheckAfter: new Date(nowMs + 15 * 60 * 1000).toISOString(),
            digest: null,
            contentType: null
          };
        }
        cacheChanged = true;
      } catch {
        // Best-effort: leave cache entry unchanged on registry failures.
      }
    }
  }

  if (cacheChanged) {
    await stateStore.writeInstallabilityCache({ ...cache, entries, updatedAt: nowIso() });
  }

  const releaseEntries = [];

  const knownRemoteDigests = [];
  for (const t of Object.keys(entries)) {
    const e = entries[t];
    if (e && e.status === 'installable' && typeof e.digest === 'string' && e.digest) {
      knownRemoteDigests.push({ tag: t, digest: e.digest });
    }
  }

  const matchedReleaseTagByTag = new Map();
  for (const tag of CHANNEL_TAGS) {
    const matchedReleaseTag = matchedReleaseTagForLocalTag(tag, localByTag, knownRemoteDigests, latestReleaseTag);
    if (matchedReleaseTag) matchedReleaseTagByTag.set(tag, matchedReleaseTag);
  }
  containers = applyContainerMatchedReleaseTags(containers, matchedReleaseTagByTag, localByTag);
  logInstanceInventoryDiagnostics(containers, localByTag);

  // First-class channel tags (not derived from GitHub Releases).
  for (const tag of CHANNEL_TAGS) {
    const img = localByTag.get(tag) || null;
    const cacheEntry = entries[tag] || null;
    const isActive = activeTag === tag;
    const localDigest = extractLocalDigest(img?.repoDigests);
    const publishedDigest = cacheEntry && typeof cacheEntry.digest === 'string' && cacheEntry.digest ? cacheEntry.digest : null;
    const differsFromPublished = !!(localDigest && publishedDigest && localDigest !== publishedDigest);
    let matchHint = differsFromPublished ? `Differs from published ${tag === 'testing' ? 'preview' : tag}` : null;
    const digestHint = differsFromPublished ? buildDigestHint(publishedDigest, localDigest) : null;
    const matchedReleaseTag = matchedReleaseTagByTag.get(tag) || '';
    const publishedReleaseTag = publishedDigest
      ? matchedSemverReleaseTagForDigest(publishedDigest, knownRemoteDigests) || (tag === 'latest' ? latestReleaseTag || '' : '')
      : '';

    if (!matchHint && localDigest && matchedReleaseTag) {
      matchHint = tag === 'latest'
        ? `Matches latest release ${releaseTagLabel(matchedReleaseTag)}`
        : `Matches published version ${releaseTagLabel(matchedReleaseTag)}`;
    }
    if (!matchHint && tag === 'latest' && latestReleaseTag) {
      matchHint = `Tracks latest release ${releaseTagLabel(latestReleaseTag)}`;
    }

    releaseEntries.push({
      id: tag,
      displayVersion: tag === 'testing' ? 'Testing' : tag,
      channelBadges: tag === 'testing' ? ['testing'] : undefined,
      category: 'official_release',
      availability: img ? 'installed' : 'available',
      installability: cacheEntry?.status === 'installable' ? 'installable' : cacheEntry?.status === 'not_yet_available' ? 'not_yet_available' : 'unknown',
      matchHint,
      matchedReleaseTag,
      publishedReleaseTag,
      digestHint,
      differsFromPublished,
      isActive,
      activeState: isActive ? activeState : null,
      publishedAt: null,
      updatedAt: normalizeIsoString(cacheEntry?.tagUpdatedAt),
      sizeBytes: img?.sizeBytes || null
    });
  }

  // Official semver releases (sorted descending by releases_client).
  for (const r of releasesForUi) {
    const tag = (r?.tag || '').trim();
    if (!isSemverReleaseTag(tag)) continue;

    const img = localByTag.get(tag) || null;
    const cacheEntry = entries[tag] || null;
    const isActive = activeTag === tag;
    const localDigest = extractLocalDigest(img?.repoDigests);
    const publishedDigest = cacheEntry && typeof cacheEntry.digest === 'string' && cacheEntry.digest ? cacheEntry.digest : null;
    const differsFromPublished = !!(localDigest && publishedDigest && localDigest !== publishedDigest);
    const matchHint = differsFromPublished ? 'Differs from published version' : null;
    const digestHint = differsFromPublished ? buildDigestHint(publishedDigest, localDigest) : null;

    const availabilityBase = img ? 'installed' : 'available';
    let availability = availabilityBase;
    if (isActive && latestReleaseTag && tag !== latestReleaseTag) {
      availability = 'update_available';
    }

    const badges = [];
    if (latestReleaseTag && tag === latestReleaseTag) badges.push('latest');

    releaseEntries.push({
      id: tag,
      displayVersion: tag.startsWith('v') ? tag.slice(1) : tag,
      channelBadges: badges.length ? badges : undefined,
      category: 'official_release',
      availability,
      installability: cacheEntry?.status === 'installable' ? 'installable' : cacheEntry?.status === 'not_yet_available' ? 'not_yet_available' : 'unknown',
      matchHint,
      digestHint,
      differsFromPublished,
      isActive,
      activeState: isActive ? activeState : null,
      publishedAt: r?.publishedAt || null,
      updatedAt: null,
      sizeBytes: img?.sizeBytes || null
    });
  }

  // Local builds (canonical + custom) derived from local images not represented above.
  const officialTagSet = new Set();
  for (const tag of CHANNEL_TAGS) officialTagSet.add(tag);
  for (const r of releasesForUi) {
    if (isSemverReleaseTag(r?.tag)) officialTagSet.add(r.tag);
  }

  const localBuildTags = [];
  for (const [tag] of localByTag.entries()) {
    if (officialTagSet.has(tag)) continue;
    localBuildTags.push(tag);
  }

  localBuildTags.sort((a, b) => {
    const ac = isCanonicalLocalTag(a) ? 0 : 1;
    const bc = isCanonicalLocalTag(b) ? 0 : 1;
    if (ac !== bc) return ac - bc;
    if (ac === 0 && bc === 0) return CANONICAL_LOCAL_TAGS.indexOf(a) - CANONICAL_LOCAL_TAGS.indexOf(b);
    return a.localeCompare(b);
  });

  for (const tag of localBuildTags) {
    const img = localByTag.get(tag) || null;
    const isActive = activeTag === tag;

    const cacheEntry = entries[tag] || null;
    const localDigest = extractLocalDigest(img?.repoDigests);

    let installability = null;
    let matchHint = null;
    let differsFromPublished = null;
    let digestHint = null;

    if (isCanonicalLocalTag(tag)) {
      if (cacheEntry?.status === 'installable') {
        installability = 'installable';
        if (localDigest && typeof cacheEntry.digest === 'string' && cacheEntry.digest) {
          if (localDigest === cacheEntry.digest) {
            matchHint = 'Matches published version';
            differsFromPublished = false;
          } else {
            matchHint = 'Differs from published version';
            differsFromPublished = true;
            digestHint = buildDigestHint(cacheEntry.digest, localDigest);
          }
        }
      } else if (cacheEntry?.status === 'not_yet_available') {
        installability = 'not_yet_available';
      } else {
        installability = 'unknown';
      }
    }

    if (!matchHint && localDigest) {
      const match = knownRemoteDigests.find((d) => d.digest === localDigest);
      if (match && isSemverReleaseTag(match.tag)) {
        matchHint = `Matches published version ${match.tag.startsWith('v') ? match.tag.slice(1) : match.tag}`;
      } else if (match && match.tag === 'latest' && latestReleaseTag) {
        matchHint = `Matches latest release ${latestReleaseTag.startsWith('v') ? latestReleaseTag.slice(1) : latestReleaseTag}`;
      } else if (match && match.tag === 'testing') {
        matchHint = 'Matches published preview';
      }
    }

    releaseEntries.push({
      id: tag,
      displayVersion: tag,
      category: 'local_build',
      availability: 'installed',
      installability,
      matchHint,
      digestHint,
      differsFromPublished,
      isActive,
      activeState: isActive ? activeState : null,
      publishedAt: null,
      updatedAt: null,
      sizeBytes: img?.sizeBytes || null
    });
  }

  // Warm layer size manifests for visible tags in the background (best-effort).
  if (!offline && releasesForUi.length) {
    const warmTags = [...CHANNEL_TAGS, latestReleaseTag, ...releasesForUi.map((r) => r?.tag || '')].filter(Boolean);
    scheduleLayerSizesWarmup(docker, imageRepo, warmTags);
  }

  // If an operation is running, reflect it on the target row as "installing".
  if (_currentOperation && _currentOperation.status === 'running' && _currentOperation.targetTag) {
    const target = _currentOperation.targetTag;
    for (const v of releaseEntries) {
      if (v.id === target) {
        v.availability = 'installing';
      }
    }
  }

  const storage = {
    dockerRootDir: null,
    freeBytes: Number.isFinite(Number(freeBytes)) ? Math.floor(Number(freeBytes)) : null,
    usedBytes: imageStats.usedBytes,
    estimateAfterUpdateBytes: estimateAfterUpdateBytes(freeBytes, latestReleaseTag, localByTag, imageStats)
  };

  return {
    versions: releaseEntries,
    onboarding: await stateStore.readOnboarding({ containers, remoteInstances }),
    containers,
    retainedInstances,
    remoteInstances: remoteInstancesWithHealth,
    topology,
    retentionPolicy,
    portPreferences,
    storagePreferences,
    instanceDefaults,
    a0Tag,
    restoreInstanceTabs,
    hostAccess,
    uiUrl,
    lastSyncedAt,
    offline,
    storage,
    runtime,
    runtimeDiagnostics
  };
}

async function refreshDockerManager(options = {}) {
  const forceRefresh = !!options.forceRefresh;
  const requestSequence = ++_refreshRequestSequence;
  // A runtime may have started, stopped, or moved since it was found; the remote caches stay valid.
  if (options.recheckRuntime) await resetDocker();
  const state = await buildDerivedState({ forceRefresh });
  if (requestSequence !== _refreshRequestSequence && _cachedState) return options.own ? state : _cachedState;

  _cachedState = stateWithBackgroundOperations({
    ...state,
    containers: enrichLocalInstancesWithHealth(state.containers),
    remoteInstances: enrichRemoteInstancesWithHealth(state.remoteInstances)
  });
  events.emit('state', _cachedState);
  return _cachedState;
}

async function getDockerManagerState() {
  if (_cachedState) return _cachedState;
  return await refreshDockerManager({ forceRefresh: false });
}

function assertKeepCount(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    const err = new Error('Invalid retention policy');
    err.code = 'INVALID_RETENTION_POLICY';
    throw err;
  }
  const keepCount = Math.max(0, Math.min(20, Math.floor(n)));
  return keepCount;
}

function assertContainerId(value) {
  const v = (value || '').trim();
  if (!v || v.length > 128) {
    const err = new Error('Invalid container id');
    err.code = 'INVALID_CONTAINER_ID';
    throw err;
  }
  if (!/^[a-f0-9]+$/i.test(v)) {
    const err = new Error('Invalid container id');
    err.code = 'INVALID_CONTAINER_ID';
    throw err;
  }
  return v;
}

async function requireLocalInstanceId(containerId) {
  const id = assertContainerId(containerId);
  const imageRepo = getBackendImageRepo();
  const docker = await getManagedDocker(imageRepo);
  const cached = (Array.isArray(_cachedState?.containers) ? _cachedState.containers : [])
    .some((container) => container?.containerId === id);

  if (cached) {
    try {
      await docker.inspectContainer(id);
      return id;
    } catch {
      // Fall through to the repository-scoped inventory for stable error handling.
    }
  }

  const containers = await docker.listContainers(imageRepo);
  if ((containers || []).some((container) => container?.containerId === id)) return id;

  const error = new Error('Instance not found');
  error.code = 'INSTANCE_NOT_FOUND';
  throw error;
}

function assertDataLossAck(value) {
  const v = (value || '').trim();
  if (v !== 'has_backup' && v !== 'proceed_without_backup') {
    const err = new Error('Invalid data loss acknowledgement');
    err.code = 'INVALID_DATA_LOSS_ACK';
    throw err;
  }
  return v;
}

function sanitizeInstanceName(value, fallback = 'agent-zero') {
  const v = (value || '').trim();
  const cleaned = v
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '')
    .slice(0, 64);
  return cleaned || fallback;
}

function randomListItem(items, random) {
  const value = typeof random === 'function' ? Number(random()) : Math.random();
  const index = Math.max(0, Math.min(items.length - 1, Math.floor((Number.isFinite(value) ? value : 0) * items.length)));
  return items[index] || '';
}

function defaultManagedInstanceName(random = Math.random) {
  return sanitizeInstanceName(`${randomListItem(INSTANCE_NAME_ADJECTIVES, random)}-${randomListItem(INSTANCE_NAME_NAMES, random)}`);
}

function parsePortMappings(value) {
  const raw = typeof value === 'string' ? value.trim() : '';
  const source = raw || '0:80';
  const tokens = source
    .split(/[\s,]+/)
    .map((x) => x.trim())
    .filter(Boolean);

  if (!tokens.length) tokens.push('0:80');
  if (tokens.length > 12) {
    const err = new Error('Too many port mappings');
    err.code = 'INVALID_PORT_MAPPINGS';
    throw err;
  }

  const mappings = [];
  const seen = new Set();

  for (const token of tokens) {
    const parts = token.split(':');
    if (parts.length !== 2) {
      const err = new Error(`Invalid port mapping: ${token}`);
      err.code = 'INVALID_PORT_MAPPINGS';
      throw err;
    }

    const hostPort = Number(parts[0]);
    const containerPart = String(parts[1] || '').replace(/\/tcp$/i, '');
    const containerPort = Number(containerPart);

    if (!Number.isInteger(hostPort) || hostPort < 0 || hostPort > 65535) {
      const err = new Error(`Invalid host port in mapping: ${token}`);
      err.code = 'INVALID_PORT_MAPPINGS';
      throw err;
    }
    if (!Number.isInteger(containerPort) || containerPort <= 0 || containerPort > 65535) {
      const err = new Error(`Invalid container port in mapping: ${token}`);
      err.code = 'INVALID_PORT_MAPPINGS';
      throw err;
    }

    const key = `${containerPort}/tcp`;
    if (seen.has(key)) {
      const err = new Error(`Duplicate container port mapping: ${containerPort}`);
      err.code = 'INVALID_PORT_MAPPINGS';
      throw err;
    }
    seen.add(key);
    mappings.push({ hostPort, containerPort, key });
  }

  return mappings;
}

function normalizePortBindingKey(key) {
  const match = String(key || '').trim().match(/^(\d+)\/(tcp|udp)$/i);
  if (!match) return null;
  const containerPort = Number(match[1]);
  if (!Number.isInteger(containerPort) || containerPort <= 0 || containerPort > 65535) return null;
  return {
    key: `${containerPort}/${match[2].toLowerCase()}`,
    containerPort
  };
}

function normalizeHostPort(value, fallback = 0) {
  if (value === '' || value === null || value === undefined) return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 65535) return fallback;
  return n;
}

function normalizeHostIp(value, fallback = '127.0.0.1') {
  const text = String(value || '').trim();
  if (text === '0.0.0.0') return '0.0.0.0';
  if (text === '127.0.0.1' || text === 'localhost') return '127.0.0.1';
  if (text === '::1' || text === '[::1]') return '::1';
  return fallback === '0.0.0.0' || fallback === '::1' ? fallback : '127.0.0.1';
}

function portMappingsFromNetworkSettings(inspect) {
  const ports = inspect?.NetworkSettings?.Ports;
  if (!ports || typeof ports !== 'object') return [];

  const mappings = [];
  for (const [rawKey, bindings] of Object.entries(ports)) {
    const parsed = normalizePortBindingKey(rawKey);
    if (!parsed) continue;
    for (const binding of Array.isArray(bindings) ? bindings : []) {
      const hostPort = normalizeHostPort(binding?.HostPort, 0);
      if (hostPort <= 0) continue;
      mappings.push({
        hostPort,
        containerPort: parsed.containerPort,
        key: parsed.key,
        hostIp: normalizeHostIp(binding?.HostIp)
      });
    }
  }
  return mappings;
}

function portMappingsFromHostConfigPortBindings(portBindings) {
  const source = isPlainObject(portBindings) ? portBindings : {};
  const mappings = [];

  for (const [rawKey, bindings] of Object.entries(source)) {
    const parsed = normalizePortBindingKey(rawKey);
    if (!parsed) continue;
    const list = Array.isArray(bindings) && bindings.length ? bindings : [{ HostIp: '127.0.0.1', HostPort: '0' }];
    for (const binding of list) {
      mappings.push({
        hostPort: normalizeHostPort(binding?.HostPort, 0),
        containerPort: parsed.containerPort,
        key: parsed.key,
        hostIp: normalizeHostIp(binding?.HostIp)
      });
    }
  }

  return mappings;
}

function replacementPortMappingsFromInspect(inspect) {
  const settled = portMappingsFromNetworkSettings(inspect);
  if (settled.length) return settled;
  return portMappingsFromHostConfigPortBindings(inspect?.HostConfig?.PortBindings);
}

function firstHostPortForBinding(portBindings, key) {
  const bindings = isPlainObject(portBindings) ? portBindings[key] : null;
  for (const binding of Array.isArray(bindings) ? bindings : []) {
    const hostPort = normalizeHostPort(binding?.HostPort, 0);
    if (hostPort > 0) return hostPort;
  }
  return 0;
}

async function allocateOpenHostPort(reservedHostPorts = new Set()) {
  const reserved = reservedHostPorts instanceof Set ? reservedHostPorts : new Set();

  for (let attempt = 0; attempt < 50; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    const port = await new Promise((resolve, reject) => {
      const server = net.createServer();
      const done = (fn, value) => {
        server.removeAllListeners();
        fn(value);
      };
      server.once('error', (error) => done(reject, error));
      server.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => {
        const address = server.address();
        const selected = Number(address && typeof address === 'object' ? address.port : 0);
        server.close((error) => {
          if (error) done(reject, error);
          else done(resolve, selected);
        });
      });
      if (typeof server.unref === 'function') server.unref();
    });
    if (Number.isInteger(port) && port > 0 && port <= 65535 && !reserved.has(port)) return port;
  }

  const err = new Error('Unable to find an open host port');
  err.code = 'NO_OPEN_PORT';
  throw err;
}

async function settlePortMappings(mappings, options = {}) {
  const source = Array.isArray(mappings) ? mappings : [];
  const allocate = typeof options?.allocateHostPort === 'function' ? options.allocateHostPort : allocateOpenHostPort;
  const reserved = new Set(Array.isArray(options?.reservedHostPorts) ? options.reservedHostPorts : []);
  const hostIp = normalizeHostIp(options?.hostIp);

  for (const mapping of source) {
    const hostPort = normalizeHostPort(mapping?.hostPort, 0);
    if (hostPort > 0) reserved.add(hostPort);
  }

  const settled = [];
  for (const mapping of source) {
    const containerPort = Number(mapping?.containerPort);
    if (!Number.isInteger(containerPort) || containerPort <= 0 || containerPort > 65535) continue;
    const keyInfo = normalizePortBindingKey(mapping?.key || `${containerPort}/tcp`);
    if (!keyInfo) continue;
    let hostPort = normalizeHostPort(mapping?.hostPort, 0);
    if (hostPort <= 0) {
      // eslint-disable-next-line no-await-in-loop
      hostPort = await allocate(reserved);
      reserved.add(hostPort);
    }
    settled.push({
      ...mapping,
      hostPort,
      containerPort,
      key: keyInfo.key,
      hostIp: normalizeHostIp(mapping?.hostIp, hostIp)
    });
  }

  return settled;
}

async function settlePortBindings(portBindings, options = {}) {
  const source = isPlainObject(portBindings) ? portBindings : {};
  const allocate = typeof options?.allocateHostPort === 'function' ? options.allocateHostPort : allocateOpenHostPort;
  const reserved = new Set(Array.isArray(options?.reservedHostPorts) ? options.reservedHostPorts : []);

  for (const bindings of Object.values(source)) {
    for (const binding of Array.isArray(bindings) ? bindings : []) {
      const hostPort = normalizeHostPort(binding?.HostPort, 0);
      if (hostPort > 0) reserved.add(hostPort);
    }
  }

  const out = {};
  for (const [rawKey, bindings] of Object.entries(source)) {
    const parsed = normalizePortBindingKey(rawKey);
    if (!parsed) continue;
    const list = Array.isArray(bindings) && bindings.length ? bindings : [{ HostIp: '127.0.0.1', HostPort: '0' }];
    out[parsed.key] = [];
    for (const binding of list) {
      let hostPort = normalizeHostPort(binding?.HostPort, 0);
      if (hostPort <= 0) {
        // eslint-disable-next-line no-await-in-loop
        hostPort = await allocate(reserved);
        reserved.add(hostPort);
      }
      out[parsed.key].push({
        HostIp: normalizeHostIp(binding?.HostIp),
        HostPort: String(hostPort)
      });
    }
  }
  return out;
}

function portBindingsFromMappings(mappings) {
  const portBindings = {};
  for (const mapping of Array.isArray(mappings) ? mappings : []) {
    const containerPort = Number(mapping?.containerPort);
    if (!Number.isInteger(containerPort) || containerPort <= 0 || containerPort > 65535) continue;
    const parsed = normalizePortBindingKey(mapping?.key || `${containerPort}/tcp`);
    if (!parsed) continue;
    if (!Array.isArray(portBindings[parsed.key])) portBindings[parsed.key] = [];
    portBindings[parsed.key].push({
      HostIp: normalizeHostIp(mapping?.hostIp),
      HostPort: String(normalizeHostPort(mapping?.hostPort, 0))
    });
  }
  return portBindings;
}

function parseEnvText(value) {
  const raw = typeof value === 'string' ? value : '';
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length > 80) {
    const err = new Error('Too many environment variables');
    err.code = 'INVALID_ENV_VARS';
    throw err;
  }

  const env = [];
  const seen = new Set();
  for (const line of lines) {
    if (line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx <= 0) {
      const err = new Error(`Invalid environment variable: ${line}`);
      err.code = 'INVALID_ENV_VARS';
      throw err;
    }
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1);
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      const err = new Error(`Invalid environment variable name: ${key}`);
      err.code = 'INVALID_ENV_VARS';
      throw err;
    }
    if (seen.has(key)) {
      const err = new Error(`Duplicate environment variable: ${key}`);
      err.code = 'INVALID_ENV_VARS';
      throw err;
    }
    if (line.length > 4096) {
      const err = new Error(`Environment variable is too long: ${key}`);
      err.code = 'INVALID_ENV_VARS';
      throw err;
    }
    seen.add(key);
    env.push(`${key}=${val}`);
  }
  return env;
}

function parseMountsText(value) {
  const raw = typeof value === 'string' ? value : '';
  const entries = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (entries.length > 32) {
    const err = new Error('Too many mounts');
    err.code = 'INVALID_MOUNTS';
    throw err;
  }

  const binds = [];
  for (const entry of entries) {
    if (entry.startsWith('#')) continue;
    if (/[\x00-\x1F\x7F]/.test(entry)) {
      const err = new Error('Invalid mount');
      err.code = 'INVALID_MOUNTS';
      throw err;
    }

    const parts = entry.split(':');
    if (parts.length < 2 || parts.length > 3) {
      const err = new Error(`Invalid mount: ${entry}`);
      err.code = 'INVALID_MOUNTS';
      throw err;
    }

    const source = parts[0].trim();
    const target = parts[1].trim();
    const mode = (parts[2] || 'rw').trim();
    const namedVolume = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(source);
    const hostPath = source.startsWith('/') && !source.includes('..');
    if (!source || (!namedVolume && !hostPath)) {
      const err = new Error(`Invalid mount source: ${source || entry}`);
      err.code = 'INVALID_MOUNTS';
      throw err;
    }
    if (!target.startsWith('/') || target.includes('..')) {
      const err = new Error(`Invalid mount target: ${target || entry}`);
      err.code = 'INVALID_MOUNTS';
      throw err;
    }
    if (mode !== 'ro' && mode !== 'rw') {
      const err = new Error(`Invalid mount mode: ${mode || entry}`);
      err.code = 'INVALID_MOUNTS';
      throw err;
    }

    binds.push(`${source}:${target}:${mode}`);
  }

  return binds;
}

function normalizeCredentialInputText(value, maxLength, options = {}) {
  const cleaned = String(value || '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ');
  const trimmed = options?.trim === false ? cleaned : cleaned.trim();
  const normalized = options?.collapseWhitespace === false
    ? trimmed
    : trimmed.replace(/\s+/g, ' ');
  return normalized.slice(0, maxLength);
}

function normalizeActivationCredentials(raw) {
  const credentials = isPlainObject(raw?.credentials) ? raw.credentials : raw;
  const remember =
    credentials?.remember === true ||
    credentials?.rememberCredentials === true ||
    raw?.rememberCredentials === true;
  const username = normalizeCredentialInputText(credentials?.username ?? raw?.credentialUsername, 256);
  const password = normalizeCredentialInputText(credentials?.password ?? raw?.credentialPassword, 4096, { collapseWhitespace: false, trim: false });
  return { remember, username, password };
}

function normalizeActivationOptions(options = {}, tag = '', random = Math.random) {
  const raw = options && typeof options === 'object' ? options : {};
  const fallbackName = defaultManagedInstanceName(random);
  const hasPortMappings = typeof raw.portMappings === 'string' && raw.portMappings.trim();
  return {
    instanceName: sanitizeInstanceName(raw.instanceName, fallbackName),
    portMappings: hasPortMappings ? parsePortMappings(raw.portMappings) : null,
    env: parseEnvText(raw.envText),
    storage: normalizeStorageOverride(raw),
    credentials: normalizeActivationCredentials(raw),
    hostAccess: isPlainObject(raw.hostAccess)
      ? normalizeHostAccessInstance(raw.hostAccess, { kind: 'local' })
      : null
  };
}

function normalizeCustomImageOptions(options = {}) {
  const raw = options && typeof options === 'object' ? options : {};
  const spec = assertCustomImageSpec(raw);
  const fallbackName = defaultManagedInstanceName();
  const hasPortMappings = typeof raw.portMappings === 'string' && raw.portMappings.trim();
  return {
    ...spec,
    instanceName: sanitizeInstanceName(raw.instanceName, fallbackName),
    portMappings: hasPortMappings ? parsePortMappings(raw.portMappings) : parsePortMappings('0:80'),
    env: parseEnvText(raw.envText),
    binds: parseMountsText(raw.mountsText),
    storage: normalizeStorageOverride(raw),
    pull: raw.pull !== false
  };
}

function developerProjectFileKind(fileName) {
  const name = String(fileName || '').trim();
  if (!name || path.basename(name) !== name) return '';
  if (/\.ya?ml$/i.test(name)) return 'compose';
  if (/^(?:Dockerfile|Containerfile)(?:[._-][A-Za-z0-9_-]+)*$/i.test(name)) return 'dockerfile';
  return '';
}

function developerProjectAction(value) {
  const action = String(value || '').trim();
  if (!DEVELOPER_PROJECT_ACTIONS.includes(action)) {
    const error = new Error('Unsupported developer project action.');
    error.code = 'INVALID_ACTION';
    throw error;
  }
  return action;
}

async function normalizeDeveloperProjectOptions(options = {}) {
  const raw = isPlainObject(options) ? options : {};
  const action = developerProjectAction(raw.action);
  const selectedRoot = String(raw.projectRoot || '').trim();
  if (!path.isAbsolute(selectedRoot)) {
    const error = new Error('Invalid developer project folder.');
    error.code = 'INVALID_INPUT';
    throw error;
  }
  const projectRoot = await fs.realpath(selectedRoot);
  if (projectRoot === path.parse(projectRoot).root || projectRoot === path.resolve(os.homedir())) {
    const error = new Error('Choose a dedicated project folder.');
    error.code = 'PROJECT_TOO_BROAD';
    throw error;
  }
  const rootStat = await fs.stat(projectRoot);
  if (!rootStat.isDirectory()) {
    const error = new Error('Invalid developer project folder.');
    error.code = 'INVALID_INPUT';
    throw error;
  }

  const fileName = String(raw.fileName || '').trim();
  const fileKind = developerProjectFileKind(fileName);
  if (!fileKind || (raw.fileKind && raw.fileKind !== fileKind)) {
    const error = new Error('Choose a Dockerfile or Compose YAML file.');
    error.code = 'INVALID_INPUT';
    throw error;
  }
  if (fileKind === 'dockerfile' && !['validate', 'build'].includes(action)) {
    const error = new Error('This action requires a Compose file.');
    error.code = 'INVALID_ACTION';
    throw error;
  }
  const filePath = path.join(projectRoot, fileName);
  const fileStat = await fs.lstat(filePath);
  if (!fileStat.isFile() || fileStat.size > 1024 * 1024) {
    const error = new Error('Developer files must be regular files no larger than 1 MB.');
    error.code = 'INVALID_INPUT';
    throw error;
  }

  let imageTag = '';
  if (fileKind === 'dockerfile' && action === 'build') {
    const split = splitImageAndTag(String(raw.imageTag || ''), 'latest');
    imageTag = assertCustomImageSpec({ image: split.image, tag: split.tag }).imageRef;
  }
  return { action, projectRoot, fileName, fileKind, imageTag };
}

function boundedDeveloperOutput(value) {
  const text = String(value || '').replace(/\r/g, '');
  return text.length <= DEVELOPER_PROJECT_OUTPUT_MAX_CHARS ? text : text.slice(-DEVELOPER_PROJECT_OUTPUT_MAX_CHARS);
}

function developerOutputLine(value, fallback = '') {
  return boundedDeveloperOutput(value).split('\n').map((line) => line.trim()).filter(Boolean).at(-1)?.slice(0, 240) || fallback;
}

function clampContainerLogLines(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return CONTAINER_LOG_DEFAULT_LINES;
  return Math.max(1, Math.min(CONTAINER_LOG_MAX_LINES, Math.floor(n)));
}

function normalizeLogLineText(value) {
  const raw = String(value ?? '');
  const cleaned = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  if (cleaned.length <= CONTAINER_LOG_MAX_CHARS) return cleaned;
  return `${cleaned.slice(0, CONTAINER_LOG_MAX_CHARS)}...`;
}

function sanitizeContainerLogEvent(evt) {
  const stream = evt?.stream === 'stderr' ? 'stderr' : 'stdout';
  const out = {
    stream,
    line: normalizeLogLineText(evt?.line)
  };
  if (evt?.partial === true) out.partial = true;
  return out;
}

function containerNameFromInspect(inspect) {
  const raw = typeof inspect?.Name === 'string' ? inspect.Name.replace(/^\//, '') : '';
  return raw || '';
}

function sourceInstanceNameFromInspect(inspect, fallback = 'instance') {
  const labels = isPlainObject(inspect?.Config?.Labels) ? inspect.Config.Labels : {};
  const fromLabel = typeof labels['a0.launcher.instanceName'] === 'string' ? labels['a0.launcher.instanceName'] : '';
  const fromName = containerNameFromInspect(inspect);
  const fromHost = typeof inspect?.Config?.Hostname === 'string' ? inspect.Config.Hostname : '';
  const raw = (fromLabel || fromName || fromHost || fallback).trim();
  return raw.replace(/\s+/g, ' ').slice(0, 80) || fallback;
}

function cloneFriendlyInstanceName(sourceName) {
  const base = String(sourceName || '').trim().replace(/\s+/g, ' ');
  const label = base ? `${base} clone` : 'Cloned instance';
  return label.slice(0, 80);
}

function cloneOperationHeadline(sourceName) {
  const name = String(sourceName || '').trim().replace(/\s+/g, ' ');
  return `Cloning ${name || 'instance'}`;
}

function cloneContainerName(sourceName) {
  const suffix = Date.now().toString(36);
  const base = sanitizeInstanceName(`${sourceName || 'instance'}-clone`, 'agent-zero-clone').slice(0, 48);
  return sanitizeInstanceName(`${base}-${suffix}`, `agent-zero-clone-${suffix}`);
}

function migratedInstanceContainerName(sourceName) {
  const suffix = Date.now().toString(36);
  const base = sanitizeInstanceName(`a0-inst-${sourceName || 'instance'}`, 'a0-inst').slice(0, 48);
  return sanitizeInstanceName(`${base}-${suffix}`, `a0-inst-${suffix}`);
}

function cloneImageRefForContainer(containerId) {
  const suffix = Date.now().toString(36);
  const shortId = String(containerId || '').slice(0, 12).toLowerCase() || 'container';
  return `${CLONE_IMAGE_REPO}:clone-${suffix}-${shortId}`;
}

function sourceCloneImageRef(inspect) {
  const imageRef = String(inspect?.Config?.Image || '').trim();
  if (imageRef) return imageRef;
  const imageId = String(inspect?.Image || '').trim();
  if (imageId) return imageId;
  throw makeDockerManagerError('SOURCE_IMAGE_NOT_FOUND', 'The source Instance image is unavailable.');
}

function cloneEnvironment(env, hostConfig) {
  const list = Array.isArray(env) ? [...env] : [];
  const mountsSourceTree = (Array.isArray(hostConfig?.Mounts) && hostConfig.Mounts.some((mount) =>
    String(mount?.Target || mount?.Destination || '').replace(/\/+$/, '') === '/a0')) ||
    (Array.isArray(hostConfig?.Binds) && hostConfig.Binds.some((bind) => /:\/a0(?::[^:]*)?$/u.test(String(bind))));
  if (!mountsSourceTree) return list;

  const countEntry = [...list].reverse().find((entry) => String(entry).startsWith('GIT_CONFIG_COUNT='));
  const count = countEntry ? Number(countEntry.slice('GIT_CONFIG_COUNT='.length)) : 0;
  if (!Number.isInteger(count) || count < 0 || count >= 64) return list;
  for (let i = 0; i < count; i += 1) {
    if (list.includes(`GIT_CONFIG_KEY_${i}=safe.directory`) && list.includes(`GIT_CONFIG_VALUE_${i}=/a0`)) return list;
  }
  return [
    ...list.filter((entry) => !String(entry).startsWith('GIT_CONFIG_COUNT=')),
    `GIT_CONFIG_COUNT=${count + 1}`,
    `GIT_CONFIG_KEY_${count}=safe.directory`,
    `GIT_CONFIG_VALUE_${count}=/a0`
  ];
}

function normalizeDockerLabels(labels) {
  const out = {};
  for (const [key, value] of Object.entries(isPlainObject(labels) ? labels : {})) {
    if (typeof key !== 'string' || !key) continue;
    if (value === null || value === undefined) continue;
    out[key] = String(value);
  }
  return out;
}

function clonePortBindings(portBindings) {
  const out = {};
  const source = isPlainObject(portBindings) ? portBindings : {};
  for (const [key, bindings] of Object.entries(source)) {
    if (!/^\d+\/(?:tcp|udp)$/i.test(key)) continue;
    const list = Array.isArray(bindings) && bindings.length ? bindings : [{ HostIp: '127.0.0.1' }];
    out[key] = list.map((binding) => ({
      HostIp: typeof binding?.HostIp === 'string' && binding.HostIp ? binding.HostIp : '127.0.0.1',
      HostPort: '0'
    }));
  }
  return out;
}

function cloneExposedPorts(configExposedPorts, portBindings) {
  const out = {};
  const exposed = isPlainObject(configExposedPorts) ? configExposedPorts : {};
  for (const key of Object.keys(exposed)) {
    if (/^\d+\/(?:tcp|udp)$/i.test(key)) out[key] = {};
  }
  for (const key of Object.keys(isPlainObject(portBindings) ? portBindings : {})) {
    if (/^\d+\/(?:tcp|udp)$/i.test(key)) out[key] = {};
  }
  return out;
}

function portMapLabelFromBindings(portBindings) {
  const parts = [];
  const source = isPlainObject(portBindings) ? portBindings : {};
  for (const [key, bindings] of Object.entries(source)) {
    const containerPort = String(key || '').split('/')[0];
    if (!containerPort) continue;
    for (const binding of Array.isArray(bindings) ? bindings : []) {
      parts.push(`${normalizeHostPort(binding?.HostPort, 0)}:${containerPort}`);
    }
  }
  return parts.join(',');
}

async function copyContainerPathIfPresent(docker, sourceContainerId, sourcePath, targetContainerId, targetParentPath) {
  const copied = await docker.copyContainerPathToContainer(
    sourceContainerId,
    sourcePath,
    targetContainerId,
    targetParentPath
  );
  return copied?.copied !== false;
}

async function writeFilteredCloneTextFile(docker, sourceContainerId, sourcePath, targetContainerId, targetPath, filter) {
  if (typeof docker.readContainerTextFile !== 'function' || typeof docker.writeContainerTextFile !== 'function') return false;
  const sourceText = await docker.readContainerTextFile(sourceContainerId, sourcePath, { maxBytes: 1024 * 1024 });
  if (sourceText === null || sourceText === undefined) return false;
  const filtered = filter(sourceText);
  if (!filtered) return false;
  const result = await docker.writeContainerTextFile(targetContainerId, targetPath, filtered);
  return result?.written !== false;
}

async function ensureCloneTargetDirectory(docker, containerId, directoryPath) {
  if (typeof docker.ensureContainerDirectory !== 'function') return;
  await docker.ensureContainerDirectory(containerId, directoryPath);
}

async function copyClonePluginEntries(docker, sourceContainerId, targetContainerId, selection) {
  const normalized = normalizeCloneWorkspaceSelection(selection);
  const needsPluginRoot = normalized.providers || normalized.secrets || normalized.plugins;
  if (!needsPluginRoot) return 0;
  await ensureCloneTargetDirectory(docker, targetContainerId, `${WORKSPACE_MOUNT_TARGET}/plugins`);

  let copiedCount = 0;
  if (normalized.providers) {
    if (await copyContainerPathIfPresent(
      docker,
      sourceContainerId,
      `${WORKSPACE_MOUNT_TARGET}/plugins/_model_config`,
      targetContainerId,
      `${WORKSPACE_MOUNT_TARGET}/plugins`
    )) copiedCount += 1;
  }
  if (normalized.secrets) {
    if (await copyContainerPathIfPresent(
      docker,
      sourceContainerId,
      `${WORKSPACE_MOUNT_TARGET}/plugins/_oauth`,
      targetContainerId,
      `${WORKSPACE_MOUNT_TARGET}/plugins`
    )) copiedCount += 1;
  }

  if (!normalized.plugins) return copiedCount;
  if (typeof docker.listContainerDirectory !== 'function') {
    const err = new Error('Selective plugin cloning requires directory inspection support.');
    err.code = 'CLONE_PLUGIN_LIST_UNAVAILABLE';
    throw err;
  }

  const entries = await docker.listContainerDirectory(sourceContainerId, `${WORKSPACE_MOUNT_TARGET}/plugins`);
  for (const entry of Array.isArray(entries) ? entries : []) {
    const name = String(entry?.name || '').trim();
    if (!name || name.includes('/') || name === '.' || name === '..') continue;
    if (CLONE_RESERVED_PLUGIN_ENTRIES.includes(name)) continue;
    if (await copyContainerPathIfPresent(
      docker,
      sourceContainerId,
      `${WORKSPACE_MOUNT_TARGET}/plugins/${name}`,
      targetContainerId,
      `${WORKSPACE_MOUNT_TARGET}/plugins`
    )) copiedCount += 1;
  }
  return copiedCount;
}

async function copySelectedWorkspaceData(docker, sourceContainerId, targetContainerId, selection, onProgress = null) {
  const normalized = normalizeCloneWorkspaceSelection(selection);
  if (cloneWorkspaceSelectionIsEmpty(normalized)) return { copied: false, selectedCategories: [] };
  if (typeof docker.copyContainerPathToContainer !== 'function') {
    const err = new Error('Workspace copy is not supported by the selected Docker runtime.');
    err.code = 'WORKSPACE_COPY_UNAVAILABLE';
    throw err;
  }

  const selectedCategories = selectedCloneWorkspaceCategoryIds(normalized);
  if (cloneWorkspaceSelectionIsAll(normalized)) {
    onProgress?.('Copying all /a0/usr data');
    const copied = await copyContainerPathIfPresent(
      docker,
      sourceContainerId,
      WORKSPACE_MOUNT_TARGET,
      targetContainerId,
      '/a0'
    );
    return { copied, selectedCategories, fullWorkspace: true };
  }

  let copiedCount = 0;

  onProgress?.('Copying credentials and settings');
  if (normalized.auth || normalized.secrets || normalized.settings) {
    if (await writeFilteredCloneTextFile(
      docker,
      sourceContainerId,
      `${WORKSPACE_MOUNT_TARGET}/.env`,
      targetContainerId,
      `${WORKSPACE_MOUNT_TARGET}/.env`,
      (text) => filterEnvTextForClone(text, normalized)
    )) copiedCount += 1;
  }
  if (normalized.auth || normalized.secrets || normalized.settings || normalized.mcp || normalized.providers) {
    if (await writeFilteredCloneTextFile(
      docker,
      sourceContainerId,
      `${WORKSPACE_MOUNT_TARGET}/settings.json`,
      targetContainerId,
      `${WORKSPACE_MOUNT_TARGET}/settings.json`,
      (text) => filterSettingsJsonForClone(text, normalized)
    )) copiedCount += 1;
  }
  if (normalized.secrets) {
    if (await copyContainerPathIfPresent(
      docker,
      sourceContainerId,
      `${WORKSPACE_MOUNT_TARGET}/secrets.env`,
      targetContainerId,
      WORKSPACE_MOUNT_TARGET
    )) copiedCount += 1;
  }

  onProgress?.('Copying plugin data');
  copiedCount += await copyClonePluginEntries(docker, sourceContainerId, targetContainerId, normalized);

  const pathGroups = [
    ['agents', ['agents']],
    ['chats', ['chats']],
    ['skills', ['skills']],
    ['projects', ['projects']],
    ['memory', ['memory', 'knowledge', 'scheduler', '.time_travel']],
    ['files', ['workdir', 'uploads', 'downloads', 'api']]
  ];
  for (const [category, names] of pathGroups) {
    if (!normalized[category]) continue;
    onProgress?.(`Copying ${category} data`);
    for (const name of names) {
      if (await copyContainerPathIfPresent(
        docker,
        sourceContainerId,
        `${WORKSPACE_MOUNT_TARGET}/${name}`,
        targetContainerId,
        WORKSPACE_MOUNT_TARGET
      )) copiedCount += 1;
    }
  }

  return {
    copied: copiedCount > 0,
    copiedCount,
    selectedCategories,
    fullWorkspace: false
  };
}

function makeDockerManagerError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function assertHostZipPath(value, mode = 'read') {
  const raw = String(value || '').trim();
  if (!raw || raw.length > 4096 || /[\0\r\n]/.test(raw)) {
    throw makeDockerManagerError('INVALID_BACKUP_PATH', 'Invalid backup path');
  }
  const resolved = path.resolve(raw);
  if (!path.isAbsolute(resolved) || !resolved.toLowerCase().endsWith('.zip')) {
    throw makeDockerManagerError('INVALID_BACKUP_PATH', 'Backup path must be a .zip file');
  }
  if (mode === 'read' && !fsSync.existsSync(resolved)) {
    throw makeDockerManagerError('BACKUP_NOT_FOUND', 'Backup file was not found');
  }
  return resolved;
}

function safeRelativeArchivePath(value) {
  const raw = String(value || '').replace(/\\/g, '/').replace(/^\/+/u, '');
  if (!raw || /[\0\r\n]/.test(raw)) return '';
  const normalized = path.posix.normalize(raw);
  if (!normalized || normalized === '.') return '';
  if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) return '';
  return normalized;
}

function workspaceRelativeFromTarEntry(entryName) {
  const name = safeRelativeArchivePath(entryName);
  if (!name) return '';
  if (name === 'usr') return '';
  if (name.startsWith('usr/')) return name.slice('usr/'.length);
  if (name === 'a0/usr') return '';
  if (name.startsWith('a0/usr/')) return name.slice('a0/usr/'.length);
  return '';
}

function restorePrefixesFromBackupMetadata(metadata = {}) {
  const roots = new Set(['a0']);
  const environmentInfo = isPlainObject(metadata?.environment_info) ? metadata.environment_info : {};
  const backedUpRoot = typeof environmentInfo.agent_zero_root === 'string' ? environmentInfo.agent_zero_root : '';
  const safeRoot = safeRelativeArchivePath(backedUpRoot);
  if (safeRoot) roots.add(safeRoot);
  return [...roots].map((root) => `${root.replace(/\/+$/u, '')}/usr/`);
}

function workspaceTarEntryFromBackupEntry(entryName, metadata = {}) {
  const name = safeRelativeArchivePath(entryName);
  if (!name || name === 'metadata.json' || name === 'checksums.json') return '';
  if (name === 'usr') return '';
  if (name.startsWith('usr/')) return name;
  for (const prefix of restorePrefixesFromBackupMetadata(metadata)) {
    if (name === prefix.slice(0, -1)) return '';
    if (name.startsWith(prefix)) {
      const rel = safeRelativeArchivePath(name.slice(prefix.length));
      return rel ? `usr/${rel}` : '';
    }
  }
  return '';
}

function countDirectoriesFromBackupFiles(files) {
  const dirs = new Set();
  for (const file of Array.isArray(files) ? files : []) {
    const filePath = String(file?.path || '').trim();
    const dir = path.posix.dirname(filePath);
    if (!dir || dir === '.') continue;
    const parts = dir.split('/').filter(Boolean);
    for (let i = 1; i <= parts.length; i += 1) {
      dirs.add(`/${parts.slice(0, i).join('/')}`);
    }
  }
  return dirs.size;
}

function backupNameFromPath(filePath) {
  const base = path.basename(String(filePath || 'agent-zero-backup.zip')).replace(/\.zip$/i, '');
  return base.replace(/[^\x20-\x7E]/g, '').trim().slice(0, 120) || 'agent-zero-backup';
}

function buildAgentZeroBackupMetadata({ filePath, files, sourceName }) {
  const safeFiles = Array.isArray(files) ? files : [];
  const backupName = backupNameFromPath(filePath);
  const backupSize = safeFiles.reduce((sum, file) => sum + (Number.isFinite(Number(file?.size)) ? Number(file.size) : 0), 0);
  return {
    agent_zero_version: 'unknown',
    timestamp: nowIso(),
    backup_name: backupName,
    include_hidden: true,
    include_patterns: [`${WORKSPACE_MOUNT_TARGET}/**`],
    exclude_patterns: [],
    system_info: {
      source: 'Agent Zero Launcher',
      source_instance: String(sourceName || '').slice(0, 160)
    },
    environment_info: {
      agent_zero_root: AGENT_ZERO_CONTAINER_ROOT,
      working_directory: AGENT_ZERO_CONTAINER_ROOT,
      runtime_mode: 'container',
      source: 'a0-launcher'
    },
    backup_author: 'Agent Zero Launcher',
    backup_config: {
      include_patterns: [`${WORKSPACE_MOUNT_TARGET}/**`],
      exclude_patterns: [],
      include_hidden: true,
      compression_level: 6,
      integrity_check: false
    },
    files: safeFiles,
    total_files: safeFiles.length,
    backup_size: backupSize,
    directory_count: countDirectoriesFromBackupFiles(safeFiles)
  };
}

let crc32Table = null;

function crc32(buffer) {
  if (!crc32Table) {
    crc32Table = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
      let c = i;
      for (let j = 0; j < 8; j += 1) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      }
      crc32Table[i] = c >>> 0;
    }
  }

  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = crc32Table[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipDosDateTime(value) {
  const date = value instanceof Date && Number.isFinite(value.getTime()) ? value : new Date(value || Date.now());
  const year = Math.max(1980, Math.min(2107, date.getFullYear()));
  const month = Math.max(1, Math.min(12, date.getMonth() + 1));
  const day = Math.max(1, Math.min(31, date.getDate()));
  const hours = Math.max(0, Math.min(23, date.getHours()));
  const minutes = Math.max(0, Math.min(59, date.getMinutes()));
  const seconds = Math.max(0, Math.min(29, Math.floor(date.getSeconds() / 2)));
  return {
    date: ((year - 1980) << 9) | (month << 5) | day,
    time: (hours << 11) | (minutes << 5) | seconds
  };
}

function assertZip32Value(value, field) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > ZIP_UINT32_MAX) {
    throw makeDockerManagerError('BACKUP_TOO_LARGE', `Backup ${field} is too large for ZIP export`);
  }
  return Math.floor(n);
}

class ZipFileWriter {
  constructor(filePath) {
    this.filePath = filePath;
    this.stream = fsSync.createWriteStream(filePath);
    this.offset = 0;
    this.entries = [];
    this.closed = false;
  }

  async write(buffer) {
    const chunk = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
    if (!chunk.length) return;
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        this.stream.off('error', onError);
        reject(error);
      };
      this.stream.once('error', onError);
      this.stream.write(chunk, (error) => {
        this.stream.off('error', onError);
        if (error) reject(error);
        else resolve();
      });
    });
    this.offset += chunk.length;
  }

  async addFile(entryName, data, mtime = new Date()) {
    if (this.closed) throw makeDockerManagerError('BACKUP_WRITE_FAILED', 'Backup writer is closed');
    const name = safeRelativeArchivePath(entryName);
    if (!name) throw makeDockerManagerError('INVALID_BACKUP_ENTRY', 'Invalid backup entry name');
    const nameBytes = Buffer.from(name, 'utf8');
    if (nameBytes.length > ZIP_UINT16_MAX) throw makeDockerManagerError('INVALID_BACKUP_ENTRY', 'Backup entry name is too long');

    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data || '');
    const compressed = zlib.deflateRawSync(raw, { level: 6 });
    const method = 8;
    const crc = crc32(raw);
    const { date, time } = zipDosDateTime(mtime);
    const localOffset = assertZip32Value(this.offset, 'offset');
    const compressedSize = assertZip32Value(compressed.length, 'entry');
    const uncompressedSize = assertZip32Value(raw.length, 'entry');

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(time, 10);
    localHeader.writeUInt16LE(date, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressedSize, 18);
    localHeader.writeUInt32LE(uncompressedSize, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);

    await this.write(localHeader);
    await this.write(nameBytes);
    await this.write(compressed);

    this.entries.push({
      nameBytes,
      method,
      time,
      date,
      crc,
      compressedSize,
      uncompressedSize,
      localOffset
    });
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    const centralOffset = assertZip32Value(this.offset, 'central directory offset');
    for (const entry of this.entries) {
      const header = Buffer.alloc(46);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt16LE(0x0314, 4);
      header.writeUInt16LE(20, 6);
      header.writeUInt16LE(0x0800, 8);
      header.writeUInt16LE(entry.method, 10);
      header.writeUInt16LE(entry.time, 12);
      header.writeUInt16LE(entry.date, 14);
      header.writeUInt32LE(entry.crc, 16);
      header.writeUInt32LE(entry.compressedSize, 20);
      header.writeUInt32LE(entry.uncompressedSize, 24);
      header.writeUInt16LE(entry.nameBytes.length, 28);
      header.writeUInt16LE(0, 30);
      header.writeUInt16LE(0, 32);
      header.writeUInt16LE(0, 34);
      header.writeUInt16LE(0, 36);
      header.writeUInt32LE(0, 38);
      header.writeUInt32LE(entry.localOffset, 42);
      await this.write(header);
      await this.write(entry.nameBytes);
    }

    const centralSize = assertZip32Value(this.offset - centralOffset, 'central directory');
    if (this.entries.length > ZIP_UINT16_MAX) {
      throw makeDockerManagerError('BACKUP_TOO_LARGE', 'Backup has too many files for ZIP export');
    }
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(this.entries.length, 8);
    end.writeUInt16LE(this.entries.length, 10);
    end.writeUInt32LE(centralSize, 12);
    end.writeUInt32LE(centralOffset, 16);
    end.writeUInt16LE(0, 20);
    await this.write(end);

    await new Promise((resolve, reject) => {
      this.stream.end(resolve);
      this.stream.once('error', reject);
    });
  }

  destroy() {
    try {
      this.stream.destroy();
    } catch {
      // ignore cleanup failure
    }
  }
}

function readStreamBuffer(stream, maxBytes = ZIP_UINT32_MAX) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    stream.on('data', (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buffer.length;
      if (total > maxBytes) {
        const error = makeDockerManagerError('BACKUP_TOO_LARGE', 'Backup entry is too large');
        try {
          stream.destroy(error);
        } catch {
          // ignore
        }
        fail(error);
        return;
      }
      chunks.push(buffer);
    });
    stream.on('error', fail);
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });
  });
}

function drainStream(stream) {
  return new Promise((resolve, reject) => {
    stream.resume();
    stream.once('error', reject);
    stream.once('end', resolve);
  });
}

async function createAgentZeroBackupZip(docker, containerId, outputPath, options = {}) {
  if (!docker || typeof docker.getContainerPathArchive !== 'function') {
    throw makeDockerManagerError('BACKUP_UNAVAILABLE', 'Container backup is not supported by this runtime.');
  }

  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  const source = await docker.getContainerPathArchive(containerId, WORKSPACE_MOUNT_TARGET);
  const extract = tarStream.extract();
  const writer = new ZipFileWriter(outputPath);
  const files = [];
  let pendingError = null;

  const done = new Promise((resolve, reject) => {
    extract.on('entry', async (header, stream, next) => {
      try {
        const rel = workspaceRelativeFromTarEntry(header?.name);
        if (!rel) {
          await drainStream(stream);
          next();
          return;
        }

        if (header?.type !== 'file') {
          await drainStream(stream);
          next();
          return;
        }

        const data = await readStreamBuffer(stream);
        const zipPath = `a0/usr/${rel}`;
        const mtime = header?.mtime instanceof Date ? header.mtime : new Date();
        await writer.addFile(zipPath, data, mtime);
        files.push({
          path: `/${zipPath}`,
          size: data.length,
          modified: mtime.toISOString(),
          type: 'file'
        });
        next();
      } catch (error) {
        pendingError = error;
        try {
          stream.destroy(error);
        } catch {
          // ignore
        }
        next(error);
      }
    });
    extract.once('finish', resolve);
    extract.once('error', reject);
  });

  try {
    source.once('error', (error) => extract.destroy(error));
    source.pipe(extract);
    await done;
    if (pendingError) throw pendingError;
    if (!files.length) throw makeDockerManagerError('BACKUP_EMPTY', 'No /a0/usr files were found to back up.');

    const metadata = buildAgentZeroBackupMetadata({
      filePath: outputPath,
      files,
      sourceName: options.sourceName
    });
    await writer.addFile('metadata.json', Buffer.from(`${JSON.stringify(metadata, null, 2)}\n`, 'utf8'), new Date());
    await writer.close();
    return {
      filePath: outputPath,
      fileCount: files.length,
      sizeBytes: metadata.backup_size,
      backupName: metadata.backup_name
    };
  } catch (error) {
    writer.destroy();
    await fs.rm(outputPath, { force: true }).catch(() => {});
    throw error;
  }
}

function openZipFile(filePath) {
  return new Promise((resolve, reject) => {
    yauzl.open(filePath, { lazyEntries: true, autoClose: true }, (error, zipfile) => {
      if (error) reject(error);
      else resolve(zipfile);
    });
  });
}

function readZipEntryBuffer(zipfile, entry, maxBytes = ZIP_UINT32_MAX) {
  return new Promise((resolve, reject) => {
    zipfile.openReadStream(entry, (error, stream) => {
      if (error) {
        reject(error);
        return;
      }
      readStreamBuffer(stream, maxBytes).then(resolve, reject);
    });
  });
}

async function forEachZipEntry(filePath, onEntry) {
  const zipfile = await openZipFile(filePath);
  return await new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      try {
        zipfile.close();
      } catch {
        // ignore
      }
      reject(error);
    };
    zipfile.on('entry', (entry) => {
      Promise.resolve(onEntry(zipfile, entry))
        .then(() => {
          if (!settled) zipfile.readEntry();
        })
        .catch(fail);
    });
    zipfile.once('end', () => {
      if (settled) return;
      settled = true;
      resolve();
    });
    zipfile.once('error', fail);
    zipfile.readEntry();
  });
}

async function readBackupMetadataFromZip(filePath) {
  let metadata = {};
  await forEachZipEntry(filePath, async (zipfile, entry) => {
    if (String(entry?.fileName || '') !== 'metadata.json') return;
    const data = await readZipEntryBuffer(zipfile, entry, 10 * 1024 * 1024);
    try {
      const parsed = JSON.parse(data.toString('utf8'));
      if (isPlainObject(parsed)) metadata = parsed;
    } catch {
      throw makeDockerManagerError('INVALID_BACKUP_ARCHIVE', 'Backup metadata is not valid JSON.');
    }
  });
  return metadata;
}

function addTarPackEntry(pack, header, data) {
  return new Promise((resolve, reject) => {
    pack.entry(header, data, (error) => (error ? reject(error) : resolve()));
  });
}

async function restoreAgentZeroBackupZip(docker, containerId, inputPath, onProgress = null) {
  if (!docker || typeof docker.putContainerPathArchive !== 'function') {
    throw makeDockerManagerError('RESTORE_UNAVAILABLE', 'Container restore is not supported by this runtime.');
  }

  const metadata = await readBackupMetadataFromZip(inputPath);
  const pack = tarStream.pack();
  const importPromise = docker.putContainerPathArchive(containerId, AGENT_ZERO_CONTAINER_ROOT, pack);
  let restoredFiles = 0;
  let restoredBytes = 0;

  try {
    await forEachZipEntry(inputPath, async (zipfile, entry) => {
      const entryName = String(entry?.fileName || '');
      if (!entryName || entryName.endsWith('/')) return;
      const tarName = workspaceTarEntryFromBackupEntry(entryName, metadata);
      if (!tarName) return;

      const data = await readZipEntryBuffer(zipfile, entry);
      await addTarPackEntry(pack, {
        name: tarName,
        size: data.length,
        mode: 0o644,
        mtime: typeof entry.getLastModDate === 'function' ? entry.getLastModDate() : new Date()
      }, data);
      restoredFiles += 1;
      restoredBytes += data.length;
      if (restoredFiles % 25 === 0) onProgress?.(`Restoring /a0/usr files (${restoredFiles})`);
    });

    if (!restoredFiles) {
      throw makeDockerManagerError('INVALID_BACKUP_ARCHIVE', 'No /a0/usr files were found in this backup.');
    }

    pack.finalize();
    await importPromise;
    return { restoredFiles, restoredBytes };
  } catch (error) {
    try {
      pack.destroy(error);
    } catch {
      // ignore
    }
    await importPromise.catch(() => {});
    throw error;
  }
}

function setIfPresent(target, key, value) {
  if (value === null || value === undefined || value === '') return;
  if (Array.isArray(value) && !value.length) return;
  if (isPlainObject(value) && !Object.keys(value).length) return;
  target[key] = value;
}

async function buildCloneCreateOptions(inspect, containerId, imageRef, storagePreferences = null, options = {}) {
  const config = isPlainObject(inspect?.Config) ? inspect.Config : {};
  const host = isPlainObject(inspect?.HostConfig) ? inspect.HostConfig : {};
  const sourceLabels = normalizeDockerLabels(config.Labels);
  const sourceName = sourceInstanceNameFromInspect(inspect, String(containerId || '').slice(0, 12) || 'instance');
  const sourceImage = typeof config.Image === 'string' ? config.Image : '';
  const versionTag = sourceLabels['a0.launcher.versionTag'] || splitImageAndTag(sourceImage, '').tag || '';
  const workspaceSelection = normalizeCloneWorkspaceSelection(options?.workspaceCategories);

  const requestedPortBindings = options?.preserveSettledPorts === true
    ? (() => {
        const { portBindings } = buildPortExposure(replacementPortMappingsFromInspect(inspect));
        return portBindings;
      })()
    : clonePortBindings(host.PortBindings);
  const portBindings = await settlePortBindings(requestedPortBindings, options);
  const exposedPorts = cloneExposedPorts(config.ExposedPorts, portBindings);
  const portMapLabel = portMapLabelFromBindings(portBindings);

  const labels = {
    ...sourceLabels,
    'a0.launcher.managed': 'true',
    'a0.launcher.role': 'clone',
    'a0.launcher.instanceName': cloneFriendlyInstanceName(sourceName),
    'a0.launcher.cloneSourceContainerId': String(containerId || ''),
    'a0.launcher.cloneSourceName': containerNameFromInspect(inspect) || sourceName,
    'a0.launcher.cloneCreatedAt': nowIso(),
    'a0.launcher.cloneWorkspaceCategories': cloneWorkspaceSelectionLabel(workspaceSelection),
    'a0.launcher.cloneWorkspaceFull': cloneWorkspaceSelectionIsAll(workspaceSelection) ? 'true' : 'false'
  };
  if (String(imageRef || '').startsWith(`${CLONE_IMAGE_REPO}:`)) {
    labels['a0.launcher.cloneImageRef'] = imageRef;
  }
  if (versionTag) labels['a0.launcher.versionTag'] = versionTag;
  if (sourceImage) labels['a0.launcher.imageRef'] = sourceImage;
  if (portMapLabel) labels['a0.launcher.port.map'] = portMapLabel;
  labels['a0.launcher.port.ui'] = Object.prototype.hasOwnProperty.call(portBindings, '80/tcp')
    ? String(firstHostPortForBinding(portBindings, '80/tcp') || '')
    : '';
  labels['a0.launcher.port.ssh'] = Object.prototype.hasOwnProperty.call(portBindings, '22/tcp')
    ? String(firstHostPortForBinding(portBindings, '22/tcp') || '')
    : '';

  const hostConfig = {};
  if (Object.keys(portBindings).length) hostConfig.PortBindings = portBindings;
  if (Array.isArray(host.Binds) && host.Binds.length) hostConfig.Binds = [...host.Binds];
  if (Array.isArray(host.Mounts) && host.Mounts.length) hostConfig.Mounts = host.Mounts.map((item) => ({ ...item }));
  if (Array.isArray(host.ExtraHosts) && host.ExtraHosts.length) hostConfig.ExtraHosts = [...host.ExtraHosts];
  if (Array.isArray(host.Dns) && host.Dns.length) hostConfig.Dns = [...host.Dns];
  if (Array.isArray(host.DnsOptions) && host.DnsOptions.length) hostConfig.DnsOptions = [...host.DnsOptions];
  if (Array.isArray(host.DnsSearch) && host.DnsSearch.length) hostConfig.DnsSearch = [...host.DnsSearch];
  if (Array.isArray(host.CapAdd) && host.CapAdd.length) hostConfig.CapAdd = [...host.CapAdd];
  if (Array.isArray(host.CapDrop) && host.CapDrop.length) hostConfig.CapDrop = [...host.CapDrop];
  if (Array.isArray(host.SecurityOpt) && host.SecurityOpt.length) hostConfig.SecurityOpt = [...host.SecurityOpt];
  if (Array.isArray(host.GroupAdd) && host.GroupAdd.length) hostConfig.GroupAdd = [...host.GroupAdd];
  if (Array.isArray(host.Devices) && host.Devices.length) hostConfig.Devices = host.Devices.map((item) => ({ ...item }));
  if (Array.isArray(host.DeviceRequests) && host.DeviceRequests.length) hostConfig.DeviceRequests = host.DeviceRequests.map((item) => ({ ...item }));
  if (Number.isFinite(Number(host.ShmSize)) && Number(host.ShmSize) > 0) hostConfig.ShmSize = Number(host.ShmSize);
  if (typeof host.IpcMode === 'string' && host.IpcMode) hostConfig.IpcMode = host.IpcMode;
  if (typeof host.PidMode === 'string' && host.PidMode) hostConfig.PidMode = host.PidMode;
  if (host.Privileged === true) hostConfig.Privileged = true;
  if (isPlainObject(host.RestartPolicy) && Object.keys(host.RestartPolicy).length) hostConfig.RestartPolicy = { ...host.RestartPolicy };
  if (isPlainObject(host.LogConfig) && Object.keys(host.LogConfig).length) hostConfig.LogConfig = { ...host.LogConfig };
  if (typeof host.NetworkMode === 'string' && host.NetworkMode && !/^(host|container:)/i.test(host.NetworkMode)) {
    hostConfig.NetworkMode = host.NetworkMode;
  }

  const containerName = typeof options?.containerName === 'string' && options.containerName
    ? options.containerName
    : cloneContainerName(sourceName);
  const role = typeof options?.role === 'string' && options.role ? options.role : 'clone';
  const instanceName = typeof options?.instanceName === 'string' && options.instanceName
    ? options.instanceName
    : cloneFriendlyInstanceName(sourceName);

  labels['a0.launcher.role'] = role;
  labels['a0.launcher.instanceName'] = instanceName;
  if (options?.migrationSource === true) {
    labels['a0.launcher.migratedFromContainerId'] = String(containerId || '');
    labels['a0.launcher.migratedAt'] = nowIso();
  }

  const createOptions = {
    name: containerName,
    Image: imageRef,
    Labels: labels,
    HostConfig: stripWorkspaceMounts(hostConfig)
  };

  setIfPresent(createOptions, 'Env', cloneEnvironment(config.Env, hostConfig));
  setIfPresent(createOptions, 'Cmd', Array.isArray(config.Cmd) ? [...config.Cmd] : config.Cmd);
  setIfPresent(createOptions, 'Entrypoint', Array.isArray(config.Entrypoint) ? [...config.Entrypoint] : config.Entrypoint);
  setIfPresent(createOptions, 'WorkingDir', typeof config.WorkingDir === 'string' ? config.WorkingDir : '');
  setIfPresent(createOptions, 'User', typeof config.User === 'string' ? config.User : '');
  setIfPresent(createOptions, 'ExposedPorts', exposedPorts);
  setIfPresent(createOptions, 'Volumes', isPlainObject(config.Volumes) ? { ...config.Volumes } : null);
  setIfPresent(createOptions, 'Healthcheck', isPlainObject(config.Healthcheck) ? { ...config.Healthcheck } : null);
  if (typeof config.Tty === 'boolean') createOptions.Tty = config.Tty;
  if (typeof config.OpenStdin === 'boolean') createOptions.OpenStdin = config.OpenStdin;
  if (typeof config.StdinOnce === 'boolean') createOptions.StdinOnce = config.StdinOnce;
  if (typeof config.AttachStdin === 'boolean') createOptions.AttachStdin = config.AttachStdin;
  if (typeof config.AttachStdout === 'boolean') createOptions.AttachStdout = config.AttachStdout;
  if (typeof config.AttachStderr === 'boolean') createOptions.AttachStderr = config.AttachStderr;
  if (typeof config.StopSignal === 'string' && config.StopSignal) createOptions.StopSignal = config.StopSignal;
  if (Number.isFinite(Number(config.StopTimeout))) createOptions.StopTimeout = Math.max(0, Math.floor(Number(config.StopTimeout)));

  const workspaceStorage = await resolveWorkspaceStorage({
    preferences: storagePreferences || await stateStore.readStoragePreferences(),
    override: options?.storage || null,
    instanceName,
    containerName
  });
  applyWorkspaceStorage(createOptions, workspaceStorage, { docker: options?.docker || null });

  return createOptions;
}

function effectiveRetentionCount(policy) {
  const keepCount = Number.isFinite(Number(policy?.keepCount)) ? Number(policy.keepCount) : 1;
  // Safety baseline: keep at least one previous instance for rollback.
  return Math.max(1, Math.min(20, Math.floor(keepCount)));
}

async function setRetentionPolicy(keepCount) {
  requireNoRunningOperation();
  const kc = assertKeepCount(keepCount);
  const policy = await stateStore.writeRetentionPolicy({ keepCount: kc });
  publishCachedState({ retentionPolicy: policy });
  return policy;
}

async function setPortPreferences(portPreferences) {
  requireNoRunningOperation();
  const prefs = await stateStore.writePortPreferences(portPreferences);
  publishCachedState({ portPreferences: prefs });
  return prefs;
}

async function setStoragePreferences(storagePreferences) {
  requireNoRunningOperation();
  const prefs = await stateStore.writeStoragePreferences(storagePreferences);
  publishCachedState({ storagePreferences: prefs });
  return prefs;
}

async function setInstanceDefaults(instanceDefaults) {
  const defaults = await stateStore.writeInstanceDefaults(instanceDefaults);
  publishCachedState({ instanceDefaults: defaults });
  return defaults;
}

async function getHostAccessSettings() {
  return await stateStore.readHostAccessSettings();
}

async function getA0TagSettings() {
  return await stateStore.readA0TagSettings();
}

async function getInstanceTabSession() {
  return await stateStore.readInstanceTabSession();
}

async function setInstanceTabSession(session) {
  return await stateStore.writeInstanceTabSession(session);
}

async function setHostAccessSettings(settings) {
  const hostAccess = await stateStore.writeHostAccessSettings(settings);
  publishCachedState({ hostAccess });
  return hostAccess;
}

async function setSettings(settings) {
  requireNoRunningOperation();
  const saved = await stateStore.writeSettings(settings);
  publishCachedState({
    portPreferences: saved.portPreferences,
    storagePreferences: saved.storagePreferences,
    instanceDefaults: saved.instanceDefaults,
    a0Tag: saved.a0Tag,
    restoreInstanceTabs: saved.restoreInstanceTabs,
    hostAccess: saved.hostAccess
  });
  return saved;
}

async function setInstanceHostAccess(kind, id, settings) {
  const saved = await stateStore.writeInstanceHostAccess(kind, id, settings);
  const hostAccess = await stateStore.readHostAccessSettings();
  publishCachedState({ hostAccess });
  return saved;
}

function assertRuntimeEndpointId(value) {
  const id = String(value || '').trim();
  if (!id || id.length > 160 || !/^[A-Za-z0-9_.:-]+$/.test(id)) {
    const err = new Error('Invalid runtime endpoint');
    err.code = 'INVALID_RUNTIME_ENDPOINT';
    throw err;
  }
  return id;
}

async function selectRuntimeEndpoint(id) {
  const endpointId = assertRuntimeEndpointId(id);
  const imageRepo = getBackendImageRepo();
  const docker = await getManagedDocker(imageRepo, { forceRefresh: true });
  const env = await docker.getEnvironment();
  const candidates = Array.isArray(env?.runtimeCandidates) ? env.runtimeCandidates : [];
  const candidate = candidates.find((item) => item?.id === endpointId && item.available === true);

  if (!candidate) {
    const stoppedDesktop = candidates.find((item) => (
      item?.id === endpointId &&
      item.provider === 'docker_desktop' &&
      item.available !== true
    ));
    if (stoppedDesktop) {
      return await provisionRuntime({ targetRuntimeEndpointId: endpointId, mode: 'docker_desktop' });
    }
  }

  if (!candidate) {
    const err = new Error('Selected runtime is not available.');
    err.code = 'RUNTIME_ENDPOINT_UNAVAILABLE';
    throw err;
  }

  const preference = await stateStore.writeRuntimeEndpointPreference({
    id: candidate.id,
    dockerHost: candidate.dockerHost,
    label: candidate.label,
    provider: candidate.provider
  });
  resetDocker();
  await refreshDockerManager({ forceRefresh: true }).catch(() => {});
  return preference;
}

async function rememberStartedRuntime(endpoint = null, options = {}) {
  const dockerHost = String(endpoint?.dockerHost || '').trim();
  if (!dockerHost) {
    const err = new Error('The started runtime did not report an endpoint.');
    err.code = 'RUNTIME_START_FAILED';
    if (options.required === true) throw err;
    return false;
  }
  try {
    resetDocker();
    const docker = await getManagedDocker(getBackendImageRepo(), { forceRefresh: true });
    const env = await docker.getEnvironment();
    const candidate = (Array.isArray(env?.runtimeCandidates) ? env.runtimeCandidates : [])
      .find((item) => item?.available === true && item?.dockerHost === dockerHost);
    if (!candidate) {
      const err = new Error('The started runtime did not become reachable.');
      err.code = 'RUNTIME_START_FAILED';
      if (options.required === true) throw err;
      return false;
    }
    await stateStore.writeRuntimeEndpointPreference({
      id: candidate.id,
      dockerHost: candidate.dockerHost,
      label: candidate.label,
      provider: candidate.provider
    });
    return true;
  } catch (error) {
    if (options.required === true) throw error;
    return false;
  } finally {
    resetDocker();
  }
}

async function beginLocalSetup() {
  const onboarding = await stateStore.writeOnboarding('local');
  publishCachedState({ onboarding });
  return { onboarding };
}

async function provisionRuntime(options = {}) {
  requireNoRunningOperation();
  const opId = beginOperation('runtime_setup', null);
  let runtimeAssessment = null;
  const reportRuntimeProgress = (message, progress = null, phase = '') => {
    updateOperationProgress(runtimeSetupProgressPatch(runtimeAssessment, message, progress, 'running', { phase, previous: _currentOperation }));
  };
  const finishRuntimeFollowup = async (result, assessment) => {
    if (!result || typeof result !== 'object' || typeof result.detail !== 'string') return false;
    await markRuntimeSetupResume(assessment);
    resetDocker();
    updateOperationProgress(runtimeSetupProgressPatch(assessment, result.detail, 100, 'completed'));
    finishOperation('completed', null);
    return true;
  };

  (async () => {
    const controller = new AbortController();
    _abortControllers.set(opId, controller);

    try {
      const provisioner = await getRuntimeProvisioner();
      if (!provisioner) {
        const err = new Error('Automatic Runtime Setup is not available on this system.');
        err.code = 'RUNTIME_UNSUPPORTED';
        throw err;
      }

      updateOperationProgress(runtimeSetupProgressPatch(null, 'Checking runtime', null));
      if (options.mode === 'docker_desktop' && options.targetRuntimeEndpointId) {
        const assessment = await provisioner.assessDockerDesktop();
        runtimeAssessment = assessment;
        if (assessment?.state !== 'engine_stopped' || assessment?.mode !== 'docker_desktop') {
          const err = new Error('Selected runtime is not available.');
          err.code = 'RUNTIME_ENDPOINT_UNAVAILABLE';
          throw err;
        }
        updateOperationProgress(runtimeSetupProgressPatch(assessment, assessment.detail, null));
        const result = await provisioner.start({
          mode: 'docker_desktop',
          signal: controller.signal,
          onProgress: reportRuntimeProgress
        });
        await rememberStartedRuntime(result?.endpoint, { required: true });
        await clearRuntimeSetupResume();
        updateOperationProgress(runtimeSetupProgressPatch(assessment, 'Runtime ready', 100, 'completed'));
        finishOperation('completed', null);
        return;
      }

      const assessment = await provisioner.assess();
      runtimeAssessment = assessment;
      updateOperationProgress(runtimeSetupProgressPatch(assessment, assessment?.detail || 'Checking runtime', null));

      if (assessment?.state === 'ready') {
        await clearRuntimeSetupResume();
        updateOperationProgress(runtimeSetupProgressPatch(assessment, 'Runtime ready', 100, 'completed'));
        finishOperation('completed', null);
        resetDocker();
        return;
      }

      if (assessment?.state === 'engine_stopped') {
        const result = await provisioner.start({
          signal: controller.signal,
          onProgress: reportRuntimeProgress
        });
        if (await finishRuntimeFollowup(result, assessment)) return;
        await rememberStartedRuntime(result?.endpoint);
      } else if (assessment?.state === 'not_provisioned' || assessment?.state === 'needs_group_membership') {
        const result = await provisioner.provision({
          signal: controller.signal,
          onProgress: reportRuntimeProgress
        });
        if (await finishRuntimeFollowup(result, assessment)) return;
        await rememberStartedRuntime(result?.endpoint);
      } else if (assessment?.state === 'needs_relogin') {
        const err = new Error(assessment.detail || 'Log out and back in once, then return here.');
        err.code = 'RUNTIME_NEEDS_RELOGIN';
        throw err;
      } else if (assessment?.state === 'manual_install') {
        const err = new Error(assessment.detail || 'Manual Docker installation is required.');
        err.code = 'RUNTIME_MANUAL_INSTALL';
        err.details = {
          packageManager: assessment.packageManager,
          packages: assessment.manualPackages,
          manualCommand: assessment.manualCommand
        };
        throw err;
      } else {
        const err = new Error(assessment?.detail || 'Automatic Runtime Setup is not available on this system.');
        err.code = 'RUNTIME_UNSUPPORTED';
        throw err;
      }

      resetDocker();
      await clearRuntimeSetupResume();
      updateOperationProgress(runtimeSetupProgressPatch(assessment, 'Runtime ready', 100, 'completed'));
      finishOperation('completed', null);
    } catch (error) {
      logDockerManagerError('provisionRuntime', error, { opId });
      const message = mapDockerInterfaceErrorToUiMessage(error) || error?.message || 'Runtime Setup failed';
      updateOperationProgress(runtimeSetupProgressPatch(runtimeAssessment, message, null, 'failed', { previous: _currentOperation }));
      finishOperation('failed', message, error?.code);
    } finally {
      _abortControllers.delete(opId);
      resetDocker();
      await refreshDockerManager({ forceRefresh: false }).catch(() => {});
    }
  })().catch((error) => {
    logDockerManagerError('provisionRuntime.unhandled', error, { opId });
  });

  return { opId };
}

async function resumeRuntimeSetupIfPending() {
  const marker = await stateStore.readRuntimeSetupResume().catch(() => null);
  if (!marker?.pending) return { resumed: false, reason: 'not_pending' };
  if (_currentOperation?.status === 'running') return { resumed: false, reason: 'operation_running' };

  const state = await refreshDockerManager({ forceRefresh: true });
  const runtime = state?.runtime;
  if (!runtime || runtime.state === 'ready') {
    await clearRuntimeSetupResume();
    return { resumed: false, reason: 'runtime_ready' };
  }

  if (!runtime.canProvision || runtime.requiresAdmin === true || !['install', 'start'].includes(runtime.action)) {
    return { resumed: false, reason: 'waiting_for_user', runtime };
  }

  return { resumed: true, ...(await provisionRuntime()) };
}

async function addRemoteInstance(remoteInstance) {
  const saved = await stateStore.writeRemoteInstance(remoteInstance);
  publishCachedState({ onboarding: 'complete' });
  patchCachedRemoteInstance(saved.id, saved, { append: true });
  return saved;
}

async function deleteRemoteInstance(id) {
  const result = await leaveTeamsAfter(await getRemoteInstance(id), () => stateStore.deleteRemoteInstance(id));
  if (Array.isArray(_cachedState?.remoteInstances)) {
    publishCachedState({ remoteInstances: _cachedState.remoteInstances.filter((remote) => remote?.id !== id) });
  }
  return result;
}

async function renameRemoteInstance(id, name) {
  const found = await getRemoteInstance(id);
  const saved = await stateStore.writeRemoteInstance({
    id: found.id,
    name,
    url: found.url
  });
  patchCachedRemoteInstance(saved.id, saved);
  updateTeamsAround(topologyNodeIdForRemote(saved.id));
  return saved;
}

async function setRemoteInstanceAppearance(id, appearance = {}) {
  const found = await getRemoteInstance(id);
  const next = {
    id: found.id,
    name: found.name,
    url: found.url
  };
  if (Object.prototype.hasOwnProperty.call(appearance, 'color')) next.color = appearance.color;
  if (Object.prototype.hasOwnProperty.call(appearance, 'icon')) next.icon = appearance.icon;
  const saved = await stateStore.writeRemoteInstance(next);
  patchCachedRemoteInstance(saved.id, saved);
  return saved;
}

// Saved Remote Instances straight from the state file, without the Docker
// inventory refresh that getDockerManagerState() performs on a cold start.
async function listRemoteInstances() {
  return await stateStore.readRemoteInstances();
}

async function updateRemoteInstance(id, patch = {}) {
  const found = await getRemoteInstance(id);
  const next = {
    id: found.id,
    name: found.name,
    url: found.url
  };
  if (Object.prototype.hasOwnProperty.call(patch, 'name')) next.name = patch.name;
  if (Object.prototype.hasOwnProperty.call(patch, 'url')) next.url = patch.url;
  if (Object.prototype.hasOwnProperty.call(patch, 'allowUntrustedCertificate')) {
    next.allowUntrustedCertificate = patch.allowUntrustedCertificate === true;
  }
  const write = () => stateStore.writeRemoteInstance(next);
  const moves = urlOrigin(stateStore.normalizeRemoteInstanceUrl(next.url)) !== urlOrigin(found.url);
  const saved = moves ? await leaveTeamsAfter(found, write) : await write();
  if (saved.url !== found.url || saved.allowUntrustedCertificate !== found.allowUntrustedCertificate) {
    instanceHealthCache.delete(`remote:${saved.id}`);
  }
  patchCachedRemoteInstance(saved.id, saved);
  if (!moves) updateTeamsAround(topologyNodeIdForRemote(saved.id));
  return saved;
}

async function getRemoteInstance(id) {
  const cleanId = String(id || '').trim();
  const remoteInstances = await stateStore.readRemoteInstances();
  const found = remoteInstances.find((item) => item.id === cleanId) || null;
  if (!found) {
    const err = new Error('Remote instance not found');
    err.code = 'INSTANCE_NOT_FOUND';
    throw err;
  }
  return found;
}

async function setRemoteInstanceCredentials(id, credentials = {}) {
  const found = await getRemoteInstance(id);
  const saved = await stateStore.writeRemoteInstanceCredentials(found.id, credentials);
  patchCachedRemoteInstance(found.id, { launcherCredentials: saved });
  return saved;
}

async function clearRemoteInstanceCredentials(id) {
  const found = await getRemoteInstance(id);
  await stateStore.deleteRemoteInstanceCredentials(found.id);
  patchCachedRemoteInstance(found.id, { launcherCredentials: null });
  return { instanceId: found.id, cleared: true };
}

async function getRemoteInstanceCredentials(id) {
  const found = await getRemoteInstance(id);
  return await stateStore.readRemoteInstanceCredentials(found.id);
}

function topologyOperationError(message, code = 'INVALID_TOPOLOGY') {
  const err = new Error(message);
  err.code = code;
  return err;
}

function findTopologyEdge(topology, edgeId) {
  const id = stateStore.normalizeTopologyEdgeId(edgeId);
  if (!id) throw topologyOperationError('Invalid topology edge', 'INVALID_TOPOLOGY_EDGE');
  return (Array.isArray(topology?.edges) ? topology.edges : []).find((edge) => edge?.id === id) || null;
}

function ensureTopologyNode(topology, nodeId) {
  const id = stateStore.normalizeTopologyNodeId(nodeId);
  if (!id) throw topologyOperationError('Invalid topology node', 'INVALID_TOPOLOGY_NODE');
  const nodes = Array.isArray(topology.nodes) ? topology.nodes : [];
  let node = nodes.find((item) => item?.id === id);
  if (!node) {
    node = { id, role: 'peer' };
    nodes.push(node);
  }
  topology.nodes = nodes;
  return node;
}

function normalizeTopologyRole(value) {
  const role = String(value || '').trim().toLowerCase();
  return ['peer', 'coordinator', 'worker', 'tool'].includes(role) ? role : 'peer';
}

async function refreshTopologyState(forceRefresh = false) {
  // Teams are written from this result, so it must show what was just saved even when
  // another update overtook the refresh and the cache still holds the older topology.
  const state = await refreshDockerManager({ forceRefresh, own: true });
  if (state?.topology && _cachedState && state !== _cachedState) {
    _cachedState = { ..._cachedState, topology: state.topology };
    events.emit('state', _cachedState);
  }
  return state?.topology || { version: 1, nodes: [], edges: [], networkName: TOPOLOGY_NETWORK_NAME };
}

async function assertTopologyEndpointRefs(nodeIds = []) {
  const ids = (Array.isArray(nodeIds) ? nodeIds : [])
    .map((nodeId) => stateStore.normalizeTopologyNodeId(nodeId))
    .filter(Boolean);
  const localIds = ids
    .filter((nodeId) => topologyNodeKind(nodeId) === 'local')
    .map((nodeId) => topologyContainerIdFromNodeId(nodeId));
  const remoteIds = ids
    .filter((nodeId) => topologyNodeKind(nodeId) === 'remote')
    .map((nodeId) => nodeId.slice('remote:'.length));

  if (remoteIds.length) {
    const remotes = await stateStore.readRemoteInstances();
    const knownRemoteIds = new Set(remotes.map((remote) => remote.id));
    const missingRemote = remoteIds.find((id) => !knownRemoteIds.has(id));
    if (missingRemote) {
      throw topologyOperationError('Remote Instance not found.', 'INSTANCE_NOT_FOUND');
    }
  }

  let docker = null;
  let localContainers = new Map();
  if (localIds.length) {
    const imageRepo = getBackendImageRepo();
    docker = await getManagedDocker(imageRepo);
    const containers = await docker.listContainers(imageRepo);
    localContainers = new Map((Array.isArray(containers) ? containers : [])
      .filter((container) => container?.containerId)
      .map((container) => [container.containerId, container]));
    const missingLocal = localIds.find((id) => !localContainers.has(id));
    if (missingLocal) {
      throw topologyOperationError('Local Instance not found.', 'INSTANCE_NOT_FOUND');
    }
  }

  return { docker, localContainers };
}

function a2aAgentCardUrl(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  try {
    const url = new URL(text);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password) return '';
    url.pathname = `${url.pathname.replace(/\/+$/u, '')}/.well-known/agent-card.json`;
    url.search = '';
    url.hash = '';
    return url.href;
  } catch {
    return '';
  }
}

function redactTokenizedA2aUrl(value) {
  return String(value || '').replace(/\/a2a\/t-[^/?#\s]+/gu, '/a2a/t-...');
}

async function inspectOwnedTopologyNetworkIfPresent(docker) {
  try {
    const network = await docker.inspectNetwork(TOPOLOGY_NETWORK_NAME);
    if (!topologyNetworkOwnsLabels(network)) {
      throw topologyOperationError('Docker network name is already in use.', 'NETWORK_CONFLICT');
    }
    return network;
  } catch (error) {
    if (error?.code === 'NOT_FOUND' || Number(error?.details?.statusCode) === 404) return null;
    throw error;
  }
}

async function saveTopologyLayoutNow(payload = {}) {
  const current = await stateStore.readTopology();
  const nodesById = new Map(current.nodes.map((node) => [node.id, { ...node }]));
  const incomingNodes = Array.isArray(payload?.nodes) ? payload.nodes : [];

  for (const rawNode of incomingNodes) {
    const id = stateStore.normalizeTopologyNodeId(rawNode?.id);
    if (!id) continue;
    const existing = nodesById.get(id) || { id, role: 'peer' };
    const normalized = stateStore.normalizeTopology({
      nodes: [{ ...existing, position: rawNode?.position || existing.position, role: rawNode?.role || existing.role }]
    }).nodes[0];
    if (normalized) nodesById.set(id, normalized);
  }

  await stateStore.writeTopology({ ...current, nodes: [...nodesById.values()] });
  return await refreshTopologyState(false);
}

async function saveTopologyLayout(payload = {}) {
  return enqueueTopologyOperation(() => saveTopologyLayoutNow(payload));
}

async function setTopologyNodeProfileNow(nodeId, profile = {}) {
  const id = stateStore.normalizeTopologyNodeId(nodeId);
  if (!id) throw topologyOperationError('Invalid topology node', 'INVALID_TOPOLOGY_NODE');
  const current = await stateStore.readTopology();
  Object.assign(ensureTopologyNode(current, id), { role: normalizeTopologyRole(profile?.role), purpose: profile?.purpose });
  await stateStore.writeTopology(current);
  const topology = await refreshTopologyState(false);
  await refreshTeamSkills(topology, [id, ...topologyNeighbours(current, id)]);
  return topology;
}

async function setTopologyNodeProfile(nodeId, profile) {
  return enqueueTopologyOperation(() => setTopologyNodeProfileNow(nodeId, profile));
}

async function createTopologyEdgeNow(payload = {}) {
  const source = stateStore.normalizeTopologyNodeId(payload?.source);
  const target = stateStore.normalizeTopologyNodeId(payload?.target);
  if (!source || !target || source === target) {
    throw topologyOperationError('Choose two different topology nodes.', 'INVALID_TOPOLOGY_EDGE');
  }
  await assertTopologyEndpointRefs([source, target]);

  const current = await stateStore.readTopology();
  const duplicate = current.edges.find((edge) => edge.source === source && edge.target === target);
  if (duplicate) return await refreshTopologyState(false);

  ensureTopologyNode(current, source);
  ensureTopologyNode(current, target);

  const now = nowIso();
  const edge = {
    id: stateStore.createTopologyEdgeId(),
    source,
    target,
    mode: stateStore.topologyEdgeMode(source, target),
    label: typeof payload?.label === 'string' ? payload.label.trim() : '',
    createdAt: now,
    updatedAt: now
  };

  await stateStore.writeTopology({
    ...current,
    edges: [...current.edges, edge]
  });
  return await refreshTopologyState(false);
}

async function createTopologyEdge(payload = {}) {
  return enqueueTopologyOperation(() => createTopologyEdgeNow(payload));
}

// Links carry an access token, so both ends must be reached privately: over https,
// or without leaving this computer. A target must also mean the same from elsewhere.
function assertTeamAddress(remote, { isTarget = false } = {}) {
  const label = remote.name || 'The remote Instance';
  const loopback = isAllowedLocalInstanceUrl(remote.url);
  if (loopback && isTarget) {
    throw topologyOperationError(`The address of ${label} only works on this computer. Save its public https address first.`, 'TOPOLOGY_ADDRESS_LOCAL');
  }
  if (!loopback && new URL(remote.url).protocol !== 'https:') {
    throw topologyOperationError(`${label} needs an https address. Over http, others could read access tokens.`, 'TOPOLOGY_ADDRESS_INSECURE');
  }
}

async function connectTopologyEdgeNow(edgeId) {
  const current = await stateStore.readTopology();
  const edge = findTopologyEdge(current, edgeId);
  if (!edge) throw topologyOperationError('Topology link not found.', 'TOPOLOGY_EDGE_NOT_FOUND');
  if (edge.mode === 'metadata') {
    throw topologyOperationError('A remote Instance cannot reach an Instance on this computer. Draw the arrow the other way.', 'TOPOLOGY_UNREACHABLE');
  }

  const ends = [edge.source, edge.target];
  const endpointRefs = await assertTopologyEndpointRefs(ends);
  const { docker } = endpointRefs;
  for (const nodeId of ends.filter((id) => topologyNodeKind(id) === 'remote')) {
    assertTeamAddress(await getRemoteInstance(nodeId.slice('remote:'.length)), { isTarget: nodeId === edge.target });
  }

  // Sign in to both first: a stopped or locked Instance fails here, before anything changes.
  const signIn = (refs) => Promise.all(ends.map((nodeId) => openAgentZero(nodeId, refs)));
  let [source, target] = await signIn(endpointRefs);
  const attached = [];
  let a2a = null;

  try {
    const connection = { connectedAt: nowIso() };
    if (topologyEdgeNeedsLocalNetwork(edge)) {
      const network = await docker.ensureNetwork(TOPOLOGY_NETWORK_NAME, {
        driver: 'bridge',
        labels: TOPOLOGY_NETWORK_LABELS
      });
      Object.assign(connection, { networkName: TOPOLOGY_NETWORK_NAME, networkId: network?.id || '', aliases: {} });
      for (const nodeId of ends) {
        const containerId = topologyContainerIdFromNodeId(nodeId);
        const alias = topologyAliasForContainer(containerId);
        const result = await docker.connectContainerToNetwork(TOPOLOGY_NETWORK_NAME, containerId, { aliases: [alias] });
        if (result?.connected) attached.push(containerId);
        connection.aliases[nodeId] = alias;
      }
      // Docker older than 28 may have given the Instances new host ports just now.
      [source, target] = await signIn(await assertTopologyEndpointRefs(ends));
    }
    a2a = await ensureA2aServer(target);

    const next = structuredClone(current);
    Object.assign(findTopologyEdge(next, edge.id), { connection, updatedAt: connection.connectedAt });
    if (a2a.changed) ensureTopologyNode(next, edge.target).a2aManaged = true;
    await stateStore.writeTopology(next);

    const topology = await refreshTopologyState(true);
    await assertTargetReachable(docker, topology, edge.id, a2a.token);
    await saveTeamSecrets(source, topology, edge.source, { [teamBrief.teamSecretKey(edge.target)]: a2a.token });
    await updateTeamSkill(topology, edge.source, { docker, session: source });
    await updateTeamSkill(topology, edge.target, { docker, session: target });
    return topology;
  } catch (error) {
    await stateStore.writeTopology(current).catch(() => {});
    const topology = await refreshTopologyState(true).catch(() => null);
    if (topology) {
      await saveTeamSecrets(source, topology, edge.source).catch(() => {});
      await refreshTeamSkills(topology, ends);
    }
    if (a2a?.changed) await setA2aServer(target, false).catch(() => {});
    for (const containerId of attached) {
      await docker.disconnectContainerFromNetwork(TOPOLOGY_NETWORK_NAME, containerId, { force: true }).catch(() => {});
    }
    throw error;
  }
}

async function connectTopologyEdge(edgeId) {
  return enqueueTopologyOperation(() => connectTopologyEdgeNow(edgeId));
}

function topologyProbeErrorMessage(error) {
  return mapDockerInterfaceErrorToUiMessage(error) ||
    (error && typeof error === 'object' && typeof error.message === 'string' ? error.message : '') ||
    'Probe failed';
}

function normalizeTopologyMessage(value) {
  const message = String(value || '').trim();
  if (!message) throw topologyOperationError('Message is required.', 'INVALID_TOPOLOGY_MESSAGE');
  if (message.length > 8000) throw topologyOperationError('Message is too long.', 'INVALID_TOPOLOGY_MESSAGE');
  return message;
}

function isTerminalA2aState(state) {
  return ['completed', 'failed', 'canceled'].includes(String(state || '').toLowerCase());
}

function normalizeTopologyMessageResult(raw = {}, fallback = {}) {
  const responseJson = raw?.responseJson && typeof raw.responseJson === 'object' && !Array.isArray(raw.responseJson)
    ? raw.responseJson
    : null;
  const taskId = typeof raw?.taskId === 'string' ? raw.taskId : '';
  const state = typeof raw?.state === 'string' ? raw.state : '';
  const rawError = String(raw?.error || fallback.error || '').slice(0, 500);
  const pending = raw?.pending === true ||
    (!!taskId && !isTerminalA2aState(state) && (raw?.ok === true || /A2A task timed out|timed out|timeout/i.test(rawError)));
  const ok = raw?.ok === true || pending;
  const response = typeof raw?.assistantText === 'string' && raw.assistantText
    ? raw.assistantText
    : typeof responseJson?.message === 'string'
    ? responseJson.message
    : typeof responseJson?.response === 'string'
      ? responseJson.response
      : pending
        ? 'A2A task accepted and still running'
        : '';
  return {
    ok,
    statusCode: Number.isFinite(Number(raw?.statusCode)) ? Number(raw.statusCode) : null,
    elapsedMs: Number.isFinite(Number(raw?.elapsedMs)) ? Math.max(0, Math.floor(Number(raw.elapsedMs))) : null,
    taskId,
    state,
    contextId: typeof raw?.contextId === 'string' && raw.contextId
      ? raw.contextId
      : typeof responseJson?.context === 'string'
      ? responseJson.context
      : typeof responseJson?.context_id === 'string'
        ? responseJson.context_id
        : '',
    pending,
    response,
    responseText: typeof raw?.responseText === 'string' ? raw.responseText.slice(0, 8192) : '',
    error: ok ? '' : rawError || 'Message send failed'
  };
}

function stripAnsiCodes(value) {
  return String(value || '').replace(/\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~])/g, '');
}

function extractJsonErrorMessage(text) {
  const source = String(text || '');
  const start = source.indexOf('{"error"');
  if (start < 0) return '';
  for (let end = source.length; end > start; end -= 1) {
    try {
      const parsed = JSON.parse(source.slice(start, end));
      const message = parsed?.error?.message;
      const code = parsed?.error?.code;
      if (typeof message === 'string' && message.trim()) {
        return code ? `${code}: ${message.trim()}` : message.trim();
      }
    } catch {
      // Keep shortening the candidate JSON object.
    }
  }
  return '';
}

function topologyRuntimeErrorFromLogLines(lines = [], taskId = '') {
  const cleanLines = (Array.isArray(lines) ? lines : [])
    .map((line) => stripAnsiCodes(typeof line === 'string' ? line : line?.line))
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  if (!cleanLines.length) return '';

  const relatedLines = taskId
    ? cleanLines.filter((line) => line.includes(taskId) || /AuthenticationError|OpenRouterException|HTTPStatusError|A0:|A2A] Error processing task/i.test(line))
    : cleanLines;
  const candidates = (relatedLines.length ? relatedLines : cleanLines).slice(-40).reverse();

  for (const line of candidates) {
    const jsonMessage = extractJsonErrorMessage(line);
    if (/OpenRouterException|openrouter/i.test(line) && jsonMessage) {
      return `Target runtime auth failed: OpenRouter ${jsonMessage}`.slice(0, 500);
    }
    if (/AuthenticationError/i.test(line) && jsonMessage) {
      return `Target runtime auth failed: ${jsonMessage}`.slice(0, 500);
    }
    const taskMatch = line.match(/A2A]\s+Error processing task\s+[a-f0-9-]+:\s*(.+)$/i);
    if (taskMatch?.[1]) {
      const detail = taskMatch[1].replace(/^litellm\.AuthenticationError:\s*/i, '').trim();
      if (detail) return `Target runtime failed: ${detail}`.slice(0, 500);
    }
  }

  return '';
}

function dockerLogTimestampMs(line) {
  const match = String(line || '').match(/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z\b/);
  if (!match) return null;
  const fraction = match[2] ? match[2].slice(0, 3).padEnd(3, '0') : '000';
  const ms = Date.parse(`${match[1]}.${fraction}Z`);
  return Number.isFinite(ms) ? ms : null;
}

function topologyLatestRunningA2aTaskIdFromLogLines(lines = [], sinceIso = '') {
  const sinceMs = Date.parse(String(sinceIso || ''));
  const hasSince = Number.isFinite(sinceMs);
  const cleanLines = (Array.isArray(lines) ? lines : [])
    .map((line) => {
      const text = stripAnsiCodes(typeof line === 'string' ? line : line?.line);
      return {
        text: text.replace(/\s+/g, ' ').trim(),
        timestampMs: dockerLogTimestampMs(text)
      };
    })
    .filter((entry) => entry.text && (!hasSince || (Number.isFinite(entry.timestampMs) && entry.timestampMs >= sinceMs)));
  if (!cleanLines.length) return '';

  const terminalTaskIds = new Set();
  for (let i = cleanLines.length - 1; i >= 0; i -= 1) {
    const line = cleanLines[i].text;
    const terminalMatch = line.match(/A2A]\s+(?:Completed task|Error processing task)\s+([a-f0-9-]+)/i);
    if (terminalMatch?.[1]) {
      terminalTaskIds.add(terminalMatch[1]);
      continue;
    }
    const processingMatch = line.match(/A2A]\s+Processing task\s+([a-f0-9-]+)/i);
    if (processingMatch?.[1] && !terminalTaskIds.has(processingMatch[1])) {
      return processingMatch[1];
    }
  }
  return '';
}

async function topologyRuntimeErrorFromTargetLogs(docker, targetContainerId, taskId) {
  if (!docker || typeof docker.readContainerLogs !== 'function' || !targetContainerId) return '';
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 450));
    try {
      const result = await docker.readContainerLogs(targetContainerId, {
        maxLines: 220,
        timestamps: false,
        includeStderr: true
      });
      const error = topologyRuntimeErrorFromLogLines(result?.lines || [], taskId);
      if (error) return error;
    } catch {
      return '';
    }
  }
  return '';
}

async function topologyLatestRunningA2aTaskIdFromTargetLogs(docker, targetContainerId, sinceIso = '') {
  if (!docker || typeof docker.readContainerLogs !== 'function' || !targetContainerId) return '';
  try {
    const result = await docker.readContainerLogs(targetContainerId, {
      maxLines: 1200,
      timestamps: true,
      includeStderr: true
    });
    return topologyLatestRunningA2aTaskIdFromLogLines(result?.lines || [], sinceIso);
  } catch {
    return '';
  }
}

// The answer in a chat's log: the last response or error after the last question,
// once the agent has stopped working.
function topologyAnswerFromLog(entries, active) {
  const logs = [...entries.values()].sort((a, b) => a.no - b.no);
  const asked = logs.findLastIndex((entry) => entry.type === 'user');
  if (asked < 0 || active) return null;
  return logs.slice(asked + 1).findLast((entry) => ['response', 'error'].includes(entry.type)) || null;
}

// Asks an agent in a chat of its own and follows the work. Without a chat ID, Agent Zero
// would answer in whichever chat it opened first. Real work takes minutes, so this polls
// instead of holding one request open.
async function askAgentZero(session, message, contextId = '', { waitMs = 10 * 60 * 1000, pollMs = 1500 } = {}) {
  const started = Date.now();
  const chat = /^[A-Za-z0-9_-]{1,64}$/.test(contextId || '') ? contextId : randomUUID().replaceAll('-', '').slice(0, 8);
  const outcome = (fields) => normalizeTopologyMessageResult({ elapsedMs: Date.now() - started, contextId: chat, ...fields });

  let version = 0;
  if (chat === contextId) {
    version = Number((await session.post('/api/poll', { context: chat, log_from: 0 })).responseJson?.log_version) || 0;
  }
  const sent = await session.post('/api/message_async', { text: message, context: chat, message_id: randomUUID() }, 30000);
  if (!sent.ok) return outcome(sent);
  if (sent.responseJson?.model_not_configured) {
    return outcome({ ok: false, error: `${session.label} has no model yet. Open it and choose one.` });
  }

  const entries = new Map();
  let failures = 0;
  let idle = 0;
  while (Date.now() - started < waitMs) {
    await new Promise((resolve) => setTimeout(resolve, pollMs));
    const snapshot = await session.post('/api/poll', { context: chat, log_from: version }).catch(() => null);
    const state = snapshot?.ok ? snapshot.responseJson : null;
    if (!state) {
      failures += 1;
      if (failures >= 8) return outcome({ ok: false, error: `${session.label} stopped responding.` });
      continue;
    }
    failures = 0;
    version = Number(state.log_version) || version;
    for (const entry of Array.isArray(state.logs) ? state.logs : []) entries.set(entry.no, entry);
    const answer = topologyAnswerFromLog(entries, state.log_progress_active === true);
    if (answer) {
      const text = String(answer.content || answer.heading || '');
      return outcome(answer.type === 'error' ? { ok: false, error: text } : { ok: true, assistantText: text });
    }
    // Someone may stop the agent in its own window, and then no answer comes.
    idle = state.log_progress_active === true ? 0 : idle + 1;
    if (idle >= 10) return outcome({ ok: false, error: `${session.label} stopped without an answer.` });
  }
  return outcome({ ok: true, pending: true });
}

function splitSetCookieHeader(value) {
  const text = String(value || '');
  if (!text) return [];
  return text.split(/,(?=\s*[^;,=\s]+=)/).map((part) => part.trim()).filter(Boolean);
}

function cookiePairsFromSetCookies(headers) {
  const values = typeof headers?.getSetCookie === 'function'
    ? headers.getSetCookie()
    : splitSetCookieHeader(headers?.get?.('set-cookie') || '');
  return values.map((cookie) => String(cookie || '').split(';')[0].trim()).filter(Boolean);
}

function normalizeAgentZeroBaseUrl(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  let url;
  try {
    url = new URL(raw);
  } catch {
    return '';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  if (url.username || url.password || !url.hostname) return '';
  url.pathname = url.pathname || '/';
  url.search = '';
  url.hash = '';
  return url.href;
}

function urlOrigin(value) {
  try {
    return new URL(value).origin;
  } catch {
    return 'http://localhost';
  }
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(500, Math.min(30000, timeoutMs)));
  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

// One signed-in conversation with an Instance's Web UI API. A saved Launcher login
// is used only when the Instance asks for one, and only where tabs may use it too.
async function openAgentZeroSession(target) {
  const label = target.label || 'This Instance';
  const base = normalizeAgentZeroBaseUrl(target.url);
  if (!base) throw topologyOperationError(`${label} is not running. Start it first.`, 'TOPOLOGY_INSTANCE_UNAVAILABLE');
  const origin = urlOrigin(base);
  const cookies = new Map();

  const request = async (url, init = {}, timeoutMs = 8000) => {
    const response = await fetchWithTimeout(url, {
      ...init,
      headers: {
        Origin: origin,
        Referer: `${origin}/`,
        ...(cookies.size ? { Cookie: [...cookies.values()].join('; ') } : {}),
        ...init.headers
      },
      redirect: 'manual'
    }, timeoutMs);
    for (const pair of cookiePairsFromSetCookies(response.headers)) cookies.set(pair.split('=')[0], pair);
    return response;
  };
  const wantsLogin = (response) => response.status >= 300 && response.status < 400 &&
    /\/login(?:[?#]|$)/u.test(response.headers.get('location') || '');

  const csrfUrl = new URL('/api/csrf_token', base).href;
  let response;
  try {
    response = await request(csrfUrl);
    if (wantsLogin(response)) {
      const login = webUiLoginRequestForTarget({ ...target, url: base }, await target.credentials());
      if (!login) {
        throw topologyOperationError(`${label} asks for a sign-in. Open it, sign in and save the credentials, then try again.`, 'TOPOLOGY_SIGN_IN_REQUIRED');
      }
      const signedIn = await request(login.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: login.body
      });
      if (signedIn.status < 300 || signedIn.status >= 400 || wantsLogin(signedIn)) {
        throw topologyOperationError(`${label} did not accept its saved login.`, 'TOPOLOGY_SIGN_IN_FAILED');
      }
      response = await request(csrfUrl);
    }
  } catch (error) {
    if (String(error?.code || '').startsWith('TOPOLOGY_')) throw error;
    if (/CERT|SELF_SIGNED|UNABLE_TO/u.test(String(error?.cause?.code || ''))) {
      throw topologyOperationError(`${label} has a certificate this computer does not trust, so it cannot join a team.`, 'TOPOLOGY_CERTIFICATE_UNTRUSTED');
    }
    throw topologyOperationError(`${label} is not responding.`, 'TOPOLOGY_INSTANCE_UNAVAILABLE');
  }
  const csrf = await response.json().catch(() => null);
  const token = csrf?.ok === true && typeof csrf.token === 'string' ? csrf.token : '';
  if (!token && /not allowed/iu.test(csrf?.error || '')) {
    throw topologyOperationError(`${label} has no login and does not accept this address. Set a login there first.`, 'TOPOLOGY_ORIGIN_REFUSED');
  }
  if (!token) throw topologyOperationError(`${label} is not responding.`, 'TOPOLOGY_INSTANCE_UNAVAILABLE');

  return {
    label,
    async post(apiPath, payload = {}, timeoutMs = 8000) {
      const started = Date.now();
      const result = await request(new URL(apiPath, base).href, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
        body: JSON.stringify(payload)
      }, timeoutMs);
      const responseText = await result.text();
      let responseJson = null;
      try {
        const parsed = JSON.parse(responseText);
        if (isPlainObject(parsed)) responseJson = parsed;
      } catch {
        // A non-JSON error body is still useful as responseText.
      }
      return {
        ok: result.ok,
        statusCode: result.status,
        elapsedMs: Date.now() - started,
        responseText,
        responseJson,
        error: result.ok ? '' : responseText || `HTTP ${result.status}`
      };
    }
  };
}

function normalizeA2aToken(value) {
  const token = String(value || '').trim();
  if (!token || token.length > 256 || /[\0\r\n/]/.test(token)) return '';
  return token;
}

function tokenizedA2aUrl(origin, token) {
  const cleanToken = normalizeA2aToken(token);
  return origin && cleanToken ? `${origin}/a2a/t-${encodeURIComponent(cleanToken)}` : '';
}

function redactedA2aUrl(origin, token) {
  const cleanToken = normalizeA2aToken(token);
  return origin && cleanToken ? `${origin}/a2a/t-...${cleanToken.slice(-4)}` : '';
}

async function readAgentZeroSettings(session) {
  const settings = (await session.post('/api/settings_get')).responseJson?.settings;
  if (!isPlainObject(settings)) {
    throw topologyOperationError(`${session.label} did not share its settings.`, 'TOPOLOGY_A2A_SETUP_FAILED');
  }
  return settings;
}

async function saveAgentZeroSettings(session, patch) {
  const result = await session.post('/api/settings_set', { settings: patch }, 12000);
  if (!result.ok || !isPlainObject(result.responseJson?.settings)) {
    throw topologyOperationError(`${session.label} did not save its settings.`, 'TOPOLOGY_A2A_SETUP_FAILED');
  }
  return result.responseJson.settings;
}

function setA2aServer(session, enabled) {
  return saveAgentZeroSettings(session, { a2a_server_enabled: enabled });
}

async function ensureA2aServer(session) {
  let settings = await readAgentZeroSettings(session);
  const changed = settings.a2a_server_enabled !== true;
  if (changed) settings = await setA2aServer(session, true);
  const token = normalizeA2aToken(settings.mcp_server_token);
  if (settings.a2a_server_enabled !== true || !token) {
    throw topologyOperationError(`${session.label} could not turn on A2A.`, 'TOPOLOGY_A2A_SETUP_FAILED');
  }
  return { token, changed };
}

// Secrets go through Agent Zero's settings API, so its other secrets and caches stay right.
async function saveTeamSecrets(session, topology, nodeId, tokens = {}) {
  const delegates = teamBrief.teamForNode(topology, nodeId)?.delegates || [];
  const { secrets } = await readAgentZeroSettings(session);
  if (typeof secrets !== 'string') {
    throw topologyOperationError(`${session.label} could not read its secrets.`, 'TOPOLOGY_A2A_SETUP_FAILED');
  }
  const merged = teamBrief.mergeTeamSecrets(secrets, delegates.map((mate) => teamBrief.teamSecretKey(mate.id)), tokens);
  if (merged.changed) await saveAgentZeroSettings(session, { secrets: merged.text });
}

async function writeTeamSkill(docker, topology, nodeId) {
  const containerId = topologyContainerIdFromNodeId(nodeId);
  if (containerId) await writeTeamFiles(docker, containerId, teamBrief.teamForNode(topology, nodeId));
}

async function writeTeamFiles(docker, containerId, team) {
  for (const [file, text] of Object.entries(teamBrief.teamFiles(team))) {
    if (text) {
      const directory = path.posix.dirname(file);
      await docker.ensureContainerDirectory(containerId, path.posix.dirname(directory));
      await docker.ensureContainerDirectory(containerId, directory);
      await docker.writeContainerTextFile(containerId, file, text);
    } else if (await docker.readContainerTextFile(containerId, file) !== null) {
      try {
        await docker.removeContainerPath(containerId, file === teamBrief.TEAM_SKILL_FILE ? teamBrief.TEAM_SKILL_DIR : file);
      } catch {
        // Nothing can be deleted inside a stopped container; Agent Zero skips empty files.
        await docker.writeContainerTextFile(containerId, file, '');
      }
    }
  }
}

// A remote Instance has no Docker here, so its files go through its own Web UI API.
async function writeRemoteTeamSkill(session, topology, nodeId) {
  for (const [file, text] of Object.entries(teamBrief.teamFiles(teamBrief.teamForNode(topology, nodeId)))) {
    const { responseJson } = text
      ? await session.post('/api/edit_work_dir_file', { path: file, content: text })
      : file === teamBrief.TEAM_SKILL_FILE
        ? await session.post('/api/skills', { action: 'delete', skill_path: teamBrief.TEAM_SKILL_DIR })
        : await session.post('/api/delete_work_dir_file', { path: file, currentPath: path.posix.dirname(file) });
    const done = text ? responseJson?.ok === true : responseJson && (!responseJson.error || /not found/iu.test(responseJson.error));
    if (!done) throw topologyOperationError(`${session.label} did not save its team instructions.`, 'TOPOLOGY_TEAM_SKILL_FAILED');
  }
}

async function updateTeamSkill(topology, nodeId, { docker, session } = {}) {
  if (topologyNodeKind(nodeId) === 'remote') {
    await writeRemoteTeamSkill(session || await openAgentZero(nodeId), topology, nodeId);
  } else {
    await writeTeamSkill(docker || await getManagedDocker(getBackendImageRepo()), topology, nodeId);
  }
}

async function refreshTeamSkills(topology, nodeIds) {
  await Promise.all([...new Set(nodeIds)].map((nodeId) => updateTeamSkill(topology, nodeId)
    .catch((error) => logDockerManagerError('refreshTeamSkills', error, { nodeId }))));
}

function topologyNeighbours(topology, nodeId) {
  return (topology?.edges || [])
    .filter((edge) => edge.connection && (edge.source === nodeId || edge.target === nodeId))
    .map((edge) => edge.source === nodeId ? edge.target : edge.source);
}

// Runs after an Instance was renamed or is gone, so its teammates stop believing old
// news. `departed` is the way back into a remote Instance that left its team.
async function refreshTeamsAround(nodeId, before, departed = null) {
  const topology = await refreshTopologyState(false);
  const present = (id) => topology.nodes.some((node) => node.id === id && !node.missing);
  const stays = !departed && present(nodeId);
  await refreshTeamSkills(topology, [...(stays ? [nodeId] : []), ...topologyNeighbours(before, nodeId)].filter(present));
  if (stays) return;
  for (const edge of before.edges.filter((item) => item.connection && (item.source === nodeId || item.target === nodeId))) {
    const other = edge.source === nodeId ? edge.target : edge.source;
    await releaseTeamAccess(topology, edge, [other]);
  }
  if (!departed) return;
  const session = await openAgentZeroSession(departed);
  const alone = { nodes: [], edges: [] };
  await writeRemoteTeamSkill(session, alone, nodeId);
  await saveTeamSecrets(session, alone, nodeId);
  if (before.nodes.some((node) => node.id === nodeId && node.a2aManaged)) await setA2aServer(session, false);
}

// Instances outside a team cost nothing here, and a failed refresh never fails the caller.
function updateTeamsAround(nodeId, before = null, departed = null) {
  enqueueTopologyOperation(async () => {
    const topology = before || await stateStore.readTopology();
    if (topologyNeighbours(topology, nodeId).length) await refreshTeamsAround(nodeId, topology, departed);
  }).catch((error) => logDockerManagerError('updateTeamsAround', error, { nodeId }));
}

async function forgetTopologyInstance(containerId) {
  const nodeId = topologyNodeIdForLocal(containerId);
  const before = await stateStore.readTopology().catch(() => null);
  await stateStore.deleteTopologyNodeRefs([nodeId]).catch(() => {});
  if (before) updateTeamsAround(nodeId, before);
}

// Deleting a remote Instance, or pointing it at another server, ends its links. The
// old address and login are kept just long enough to take the team back from there.
async function leaveTeamsAfter(remote, change) {
  const nodeId = topologyNodeIdForRemote(remote.id);
  const before = await stateStore.readTopology();
  if (!topologyNeighbours(before, nodeId).length) return await change();
  const credentials = await getRemoteInstanceCredentials(remote.id).catch(() => null);
  const departed = { ...await remoteAgentZeroTarget(remote.id), credentials: async () => credentials };
  const result = await change();
  const current = await stateStore.readTopology();
  for (const edge of current.edges) {
    if (edge.source === nodeId || edge.target === nodeId) delete edge.connection;
  }
  for (const node of current.nodes) {
    if (node.id === nodeId) delete node.a2aManaged;
  }
  await stateStore.writeTopology(current);
  updateTeamsAround(nodeId, before, departed);
  return result;
}

// Forgets the token at the source and, when nobody else needs it, turns off the
// A2A server the Launcher had turned on. An unreachable Instance is left as it is.
async function releaseTeamAccess(topology, edge, nodeIds) {
  const refs = await assertTopologyEndpointRefs(nodeIds).catch(() => null);
  if (!refs) return;
  if (nodeIds.includes(edge.source)) {
    await openAgentZero(edge.source, refs)
      .then((session) => saveTeamSecrets(session, topology, edge.source))
      .catch((error) => logDockerManagerError('releaseTeamAccess', error, { nodeId: edge.source }));
  }
  if (!nodeIds.includes(edge.target)) return;
  const current = await stateStore.readTopology();
  const node = current.nodes.find((item) => item.id === edge.target);
  if (!node?.a2aManaged || current.edges.some((item) => item.target === edge.target && item.connection)) return;
  await openAgentZero(edge.target, refs)
    .then((session) => setA2aServer(session, false))
    .then(() => {
      delete node.a2aManaged;
      return stateStore.writeTopology(current);
    })
    .catch((error) => logDockerManagerError('releaseTeamAccess', error, { nodeId: edge.target }));
}

// Asks for a teammate's agent card the way the link will be used: from inside a local
// source. A remote source offers no such check, so this computer asks in its place.
async function requestAgentCard(docker, fromContainerId, url) {
  if (fromContainerId) return await docker.probeHttpFromContainer(fromContainerId, url, { timeoutMs: 3500 });
  const started = Date.now();
  try {
    const response = await fetchWithTimeout(url, { method: 'HEAD' }, 6000);
    return { reachable: true, statusCode: response.status, elapsedMs: Date.now() - started };
  } catch {
    return { reachable: false, statusCode: null, error: 'No response' };
  }
}

async function assertTargetReachable(docker, topology, edgeId, token) {
  const edge = findTopologyEdge(topology, edgeId);
  const [source, target] = [edge.source, edge.target].map((id) => topology.nodes.find((node) => node.id === id));
  const url = a2aAgentCardUrl(tokenizedA2aUrl(teamBrief.teammateOrigin(edge, target), token));
  // A2A starts a moment after its setting is saved.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 700));
    const result = await requestAgentCard(docker, topologyContainerIdFromNodeId(edge.source), url);
    if (result?.reachable && Number(result.statusCode) === 200) return;
  }
  throw topologyOperationError(`${source?.label || 'The source'} cannot reach ${target?.label || 'the target'}. Nothing was changed.`, 'TOPOLOGY_UNREACHABLE');
}

async function runTopologyProbeRequest(docker, request) {
  const startedAt = nowIso();
  try {
    const result = await requestAgentCard(docker, request.fromContainerId, request.url);
    const statusCode = Number(result?.statusCode) || null;
    const ready = result?.reachable === true && statusCode === 200;
    return {
      fromNodeId: request.fromNodeId,
      toNodeId: request.toNodeId,
      url: request.displayUrl || redactTokenizedA2aUrl(request.url),
      ok: ready,
      statusCode,
      elapsedMs: Number.isFinite(Number(result?.elapsedMs)) ? Math.max(0, Math.floor(Number(result.elapsedMs))) : null,
      error: ready ? '' : String(result?.error || (statusCode ? `HTTP ${statusCode}` : 'No response')).slice(0, 300),
      probedAt: startedAt
    };
  } catch (error) {
    return {
      fromNodeId: request.fromNodeId,
      toNodeId: request.toNodeId,
      url: request.displayUrl || redactTokenizedA2aUrl(request.url),
      ok: false,
      statusCode: null,
      elapsedMs: null,
      error: topologyProbeErrorMessage(error).slice(0, 300),
      probedAt: startedAt
    };
  }
}

async function probeTopologyEdgeNow(edgeId) {
  const current = await stateStore.readTopology();
  const edge = findTopologyEdge(current, edgeId);
  if (!edge) throw topologyOperationError('Topology link not found.', 'TOPOLOGY_EDGE_NOT_FOUND');
  const endpointRefs = await assertTopologyEndpointRefs([edge.source, edge.target]);
  const { docker } = endpointRefs;
  const { sourceContainerId, token, a2aUrl, displayUrl } = await prepareTopologyTarget(edge, endpointRefs);

  // A changed login changes the token, so a test also hands the source the current one.
  const topology = await refreshTopologyState(false);
  const source = await openAgentZero(edge.source, endpointRefs);
  await saveTeamSecrets(source, topology, edge.source, { [teamBrief.teamSecretKey(edge.target)]: token });
  await updateTeamSkill(topology, edge.source, { docker, session: source });
  await updateTeamSkill(topology, edge.target, { docker });

  const probe = await runTopologyProbeRequest(docker, {
    fromNodeId: edge.source,
    toNodeId: edge.target,
    fromContainerId: sourceContainerId,
    url: a2aAgentCardUrl(a2aUrl),
    displayUrl: a2aAgentCardUrl(displayUrl)
  });
  return {
    edgeId: edge.id,
    networkName: edge.connection.networkName || '',
    probedAt: nowIso(),
    ok: probe.ok === true,
    probes: [probe]
  };
}

async function probeTopologyEdge(edgeId) {
  return enqueueTopologyOperation(() => probeTopologyEdgeNow(edgeId));
}

async function localAgentZeroTarget(nodeId, endpointRefs) {
  const containerId = topologyContainerIdFromNodeId(nodeId);
  const container = endpointRefs.localContainers?.get(containerId) || null;
  const known = (_cachedState?.containers || []).find((item) => item?.containerId === containerId);
  let url = normalizeAgentZeroBaseUrl(container?.uiUrl);
  if (!url && String(container?.state || '').toLowerCase() === 'running') {
    url = normalizeAgentZeroBaseUrl(await getContainerUiUrl(containerId, {
      timeoutMs: UI_READY_ATTEMPT_TIMEOUT_MS,
      intervalMs: 450
    }));
  }
  return {
    kind: 'local',
    containerId,
    url,
    label: known?.instanceName || container?.instanceName || container?.containerName || 'This Instance',
    credentials: () => getLocalInstanceCredentials(containerId)
  };
}

async function openAgentZero(nodeId, endpointRefs = null) {
  return openAgentZeroSession(topologyNodeKind(nodeId) === 'remote'
    ? await remoteAgentZeroTarget(nodeId.slice('remote:'.length))
    : await localAgentZeroTarget(nodeId, endpointRefs || await assertTopologyEndpointRefs([nodeId])));
}

async function prepareTopologyTarget(edge, endpointRefs) {
  if (!edge.connection) throw topologyOperationError('Connect the link first.', 'TOPOLOGY_NOT_CONNECTED');
  const sourceContainerId = topologyContainerIdFromNodeId(edge.source);
  const targetContainerId = topologyContainerIdFromNodeId(edge.target);
  if (topologyEdgeNeedsLocalNetwork(edge)) {
    const network = await inspectOwnedTopologyNetworkIfPresent(endpointRefs.docker);
    if (!network) throw topologyOperationError('Topology network is missing.', 'TOPOLOGY_NETWORK_MISSING');
    if (!topologyNetworkAttachment(network, sourceContainerId) || !topologyNetworkAttachment(network, targetContainerId)) {
      throw topologyOperationError('Both Instances must be attached to the topology network.', 'TOPOLOGY_NOT_ATTACHED');
    }
  }
  const { token } = await ensureA2aServer(await openAgentZero(edge.target, endpointRefs));
  const target = topologyNodeKind(edge.target) === 'remote'
    ? { kind: 'remote', url: (await getRemoteInstance(edge.target.slice('remote:'.length))).url }
    : { id: edge.target };
  const origin = teamBrief.teammateOrigin(edge, target);
  return {
    sourceContainerId,
    targetContainerId,
    token,
    a2aUrl: tokenizedA2aUrl(origin, token),
    displayUrl: redactedA2aUrl(origin, token)
  };
}

async function sendTopologyMessageNow(payload = {}) {
  const message = normalizeTopologyMessage(payload?.message);
  const sourceNodeId = stateStore.normalizeTopologyNodeId(payload?.sourceNodeId);
  const targetNodeId = stateStore.normalizeTopologyNodeId(payload?.targetNodeId);
  const edgeId = stateStore.normalizeTopologyEdgeId(payload?.edgeId);
  if (!targetNodeId) throw topologyOperationError('Choose an Instance to message.', 'INVALID_TOPOLOGY_NODE');

  const current = await stateStore.readTopology();
  const direction = sourceNodeId ? 'node_to_node' : 'launcher_to_node';
  const now = nowIso();

  if (sourceNodeId) {
    const edge = edgeId
      ? findTopologyEdge(current, edgeId)
      : current.edges.find((item) => item.source === sourceNodeId && item.target === targetNodeId);
    if (!edge) throw topologyOperationError('Topology link not found.', 'TOPOLOGY_EDGE_NOT_FOUND');
    if (edge.source !== sourceNodeId || edge.target !== targetNodeId) {
      throw topologyOperationError('Messages follow the arrow of a link.', 'INVALID_TOPOLOGY_MESSAGE');
    }
    if (topologyNodeKind(sourceNodeId) !== 'local') {
      throw topologyOperationError('Only an Instance on this computer can be made to send. Message the remote Instance itself.', 'INVALID_TOPOLOGY_MESSAGE');
    }
    const endpointRefs = await assertTopologyEndpointRefs([sourceNodeId, targetNodeId]);
    const { docker } = endpointRefs;
    const { sourceContainerId: fromContainerId, targetContainerId: toContainerId, a2aUrl } = await prepareTopologyTarget(edge, endpointRefs);
    const messageAttemptStartedAt = nowIso();
    const raw = await docker.sendA2aMessageFromContainer(
      fromContainerId,
      a2aUrl,
      message,
      {
        timeoutMs: 30000,
        waitMs: 180000,
        pollIntervalMs: 2000
      }
    );
    let normalized = normalizeTopologyMessageResult(raw);
    if (!normalized.ok && !normalized.taskId && /TimeoutError|timed out|timeout/i.test(normalized.error)) {
      const recoveredTaskId = await topologyLatestRunningA2aTaskIdFromTargetLogs(docker, toContainerId, messageAttemptStartedAt);
      if (recoveredTaskId) {
        if (typeof docker.pollA2aTaskFromContainer === 'function') {
          const recoveredRaw = await docker.pollA2aTaskFromContainer(
            fromContainerId,
            a2aUrl,
            recoveredTaskId,
            {
              timeoutMs: 30000,
              waitMs: 120000,
              pollIntervalMs: 2000
            }
          );
          normalized = normalizeTopologyMessageResult({
            ...recoveredRaw,
            taskId: recoveredRaw?.taskId || recoveredTaskId
          });
        } else {
          normalized = normalizeTopologyMessageResult({
            ok: true,
            statusCode: null,
            elapsedMs: raw?.elapsedMs,
            taskId: recoveredTaskId,
            state: 'working',
            pending: true
          });
        }
      } else {
        normalized.error = 'Target A2A worker did not accept the message before timeout. It may already be busy.';
      }
    }
    if (!normalized.ok && normalized.state === 'failed') {
      const runtimeError = await topologyRuntimeErrorFromTargetLogs(docker, toContainerId, normalized.taskId);
      if (runtimeError) normalized.error = runtimeError;
    }
    return {
      direction,
      protocol: 'a2a',
      sourceNodeId,
      targetNodeId,
      edgeId: edge.id,
      sentAt: now,
      message,
      ...normalized
    };
  }

  const result = await askAgentZero(await openAgentZero(targetNodeId), message, payload?.contextId);
  return {
    direction,
    protocol: 'message',
    sourceNodeId: '',
    targetNodeId,
    edgeId: edgeId || '',
    sentAt: now,
    message,
    ...result
  };
}

async function remoteAgentZeroTarget(id) {
  const remote = await getRemoteInstance(id);
  return {
    kind: 'remote',
    instanceId: remote.id,
    url: remote.url,
    label: remote.name || 'This Instance',
    credentials: () => getRemoteInstanceCredentials(remote.id)
  };
}

// Not queued: a reply can take minutes and must not hold up edits to the graph.
async function sendTopologyMessage(payload = {}) {
  return sendTopologyMessageNow(payload);
}

function topologyNodeStillNeeded(topology, nodeId, ignoredEdgeId = '') {
  return (Array.isArray(topology?.edges) ? topology.edges : []).some((edge) => {
    if (edge?.id === ignoredEdgeId) return false;
    if (!edge?.connection?.networkName) return false;
    return edge.source === nodeId || edge.target === nodeId;
  });
}

async function disconnectTopologyEdgeNow(edgeId) {
  const current = await stateStore.readTopology();
  const edge = findTopologyEdge(current, edgeId);
  if (!edge) throw topologyOperationError('Topology link not found.', 'TOPOLOGY_EDGE_NOT_FOUND');

  if (edge.connection && topologyEdgeNeedsLocalNetwork(edge)) {
    const sourceContainerId = topologyContainerIdFromNodeId(edge.source);
    const targetContainerId = topologyContainerIdFromNodeId(edge.target);
    const imageRepo = getBackendImageRepo();
    const docker = await getManagedDocker(imageRepo);
    const network = await inspectOwnedTopologyNetworkIfPresent(docker);
    const sourceStillNeeded = topologyNodeStillNeeded(current, edge.source, edge.id);
    const targetStillNeeded = topologyNodeStillNeeded(current, edge.target, edge.id);
    if (network && !sourceStillNeeded && topologyNetworkAttachment(network, sourceContainerId)) {
      await docker.disconnectContainerFromNetwork(TOPOLOGY_NETWORK_NAME, sourceContainerId, { force: true });
    }
    if (network && !targetStillNeeded && topologyNetworkAttachment(network, targetContainerId)) {
      await docker.disconnectContainerFromNetwork(TOPOLOGY_NETWORK_NAME, targetContainerId, { force: true });
    }
  }

  const now = nowIso();
  const edges = current.edges.map((item) => {
    if (item.id !== edge.id) return item;
    const next = { ...item, updatedAt: now };
    delete next.connection;
    return next;
  });
  await stateStore.writeTopology({ ...current, edges });
  const topology = await refreshTopologyState(true);
  if (edge.connection) {
    const present = [edge.source, edge.target].filter((id) => topology.nodes.some((node) => node.id === id && !node.missing));
    await refreshTeamSkills(topology, present);
    await releaseTeamAccess(topology, edge, present);
  }
  return topology;
}

async function disconnectTopologyEdge(edgeId) {
  return enqueueTopologyOperation(() => disconnectTopologyEdgeNow(edgeId));
}

async function deleteTopologyEdgeNow(edgeId) {
  const current = await stateStore.readTopology();
  const edge = findTopologyEdge(current, edgeId);
  if (!edge) throw topologyOperationError('Topology link not found.', 'TOPOLOGY_EDGE_NOT_FOUND');
  if (edge.connection) {
    await disconnectTopologyEdgeNow(edge.id);
  }
  const next = await stateStore.readTopology();
  await stateStore.writeTopology({
    ...next,
    edges: next.edges.filter((item) => item.id !== edge.id)
  });
  return await refreshTopologyState(true);
}

async function deleteTopologyEdge(edgeId) {
  return enqueueTopologyOperation(() => deleteTopologyEdgeNow(edgeId));
}

async function createAndStartActiveContainer(docker, imageRepo, tag, portPreferences, activationOptions = null, storagePreferences = null) {
  const activeName = retention.getActiveContainerName(imageRepo);
  const imageRef = imageRefForTag(imageRepo, tag);

  const prefs = portPreferences && typeof portPreferences === 'object'
    ? portPreferences
    : await stateStore.readPortPreferences();

  const toPort = (v, fallback) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    const p = Math.floor(n);
    if (p <= 0 || p > 65535) return fallback;
    return p;
  };

  const hostPortUi = toPort(prefs?.ui, 8880);
  const hostPortSsh = toPort(prefs?.ssh, 55022);

  const requestedMappings = Array.isArray(activationOptions?.portMappings) && activationOptions.portMappings.length
    ? activationOptions.portMappings
    : [
        { hostPort: hostPortUi, containerPort: 80, key: '80/tcp' },
        { hostPort: hostPortSsh, containerPort: 22, key: '22/tcp' }
      ];
  const mappings = await settlePortMappings(requestedMappings, { hostIp: '0.0.0.0' });

  const { exposedPorts, portBindings } = buildPortExposure(mappings);

  const instanceName = sanitizeInstanceName(activationOptions?.instanceName, defaultManagedInstanceName());
  const uiMapping = preferredUiMapping(mappings);
  const sshMapping = mappings.find((m) => Number(m.containerPort) === 22) || null;
  const portMapLabel = mappings.map((m) => `${m.hostPort}:${m.containerPort}`).join(',');

  const createOptions = {
    name: activeName,
    Image: imageRef,
    ExposedPorts: exposedPorts,
    Labels: {
      'a0.launcher.managed': 'true',
      'a0.launcher.role': 'active',
      'a0.launcher.versionTag': tag,
      'a0.launcher.instanceName': instanceName,
      'a0.launcher.port.map': portMapLabel,
      'a0.launcher.port.ui': String(uiMapping?.hostPort ?? ''),
      'a0.launcher.port.ssh': String(sshMapping?.hostPort ?? '')
    },
    HostConfig: {
      PortBindings: portBindings
    }
  };

  const workspaceStorage = await resolveWorkspaceStorage({
    preferences: storagePreferences || await stateStore.readStoragePreferences(),
    override: activationOptions?.storage || null,
    instanceName,
    containerName: activeName
  });
  applyWorkspaceStorage(createOptions, workspaceStorage, { docker });

  if (Array.isArray(activationOptions?.env) && activationOptions.env.length) {
    createOptions.Env = activationOptions.env;
  }

  const created = await docker.createContainer(createOptions);
  const containerId = created?.containerId;
  if (!containerId) {
    const err = new Error('Failed to create container');
    err.code = 'CREATE_FAILED';
    throw err;
  }

  await docker.startContainer(containerId);
  return { containerId, name: activeName };
}

function buildPortExposure(mappings) {
  const exposedPorts = {};
  const portBindings = portBindingsFromMappings(mappings);
  for (const key of Object.keys(portBindings)) {
    exposedPorts[key] = {};
  }
  return { exposedPorts, portBindings };
}

function preferredUiMapping(mappings) {
  const candidates = Array.isArray(mappings) ? mappings : [];
  const preferredContainerPorts = [80, 7860, 3000, 8080, 5000, 9000, 9001, 9002];
  for (const port of preferredContainerPorts) {
    const found = candidates.find((mapping) => Number(mapping.containerPort) === port);
    if (found) return found;
  }
  return candidates.find((mapping) => Number(mapping.containerPort) !== 22) || candidates[0] || null;
}

function developerContainerName(instanceName) {
  return sanitizeInstanceName(instanceName, 'agent-zero-dev');
}

function managedInstanceContainerName(tag, instanceName) {
  const suffix = Date.now().toString(36);
  const baseName = instanceName || defaultManagedInstanceName();
  const base = sanitizeInstanceName(`a0-inst-${baseName}`, 'a0-inst').slice(0, 48);
  return sanitizeInstanceName(`${base}-${suffix}`, `a0-inst-${suffix}`);
}

function shouldKeepCreatedManagedInstanceOnError(error, createdNew) {
  return error?.code === 'UI_NOT_READY' && !!createdNew?.containerId;
}

async function createAndStartManagedInstanceContainer(docker, imageRepo, tag, activationOptions = null, storagePreferences = null) {
  const imageRef = imageRefForTag(imageRepo, tag);
  const requestedMappings = Array.isArray(activationOptions?.portMappings) && activationOptions.portMappings.length
    ? activationOptions.portMappings
    : parsePortMappings('0:80');
  const mappings = await settlePortMappings(requestedMappings, { hostIp: '0.0.0.0' });
  const { exposedPorts, portBindings } = buildPortExposure(mappings);
  const uiMapping = preferredUiMapping(mappings);
  const sshMapping = mappings.find((mapping) => Number(mapping.containerPort) === 22) || null;
  const instanceName = sanitizeInstanceName(activationOptions?.instanceName, defaultManagedInstanceName());
  const containerName = managedInstanceContainerName(tag, instanceName);
  const portMapLabel = mappings.map((m) => `${m.hostPort}:${m.containerPort}`).join(',');

  const createOptions = {
    name: containerName,
    Image: imageRef,
    ExposedPorts: exposedPorts,
    Labels: {
      'a0.launcher.managed': 'true',
      'a0.launcher.role': 'instance',
      'a0.launcher.versionTag': tag,
      'a0.launcher.instanceName': instanceName,
      'a0.launcher.imageRepo': imageRepo,
      'a0.launcher.imageRef': imageRef,
      'a0.launcher.port.map': portMapLabel,
      'a0.launcher.port.ui': String(uiMapping?.hostPort ?? ''),
      'a0.launcher.port.ssh': String(sshMapping?.hostPort ?? '')
    },
    HostConfig: {
      PortBindings: portBindings
    }
  };

  const workspaceStorage = await resolveWorkspaceStorage({
    preferences: storagePreferences || await stateStore.readStoragePreferences(),
    override: activationOptions?.storage || null,
    instanceName,
    containerName
  });
  applyWorkspaceStorage(createOptions, workspaceStorage, { docker });

  if (Array.isArray(activationOptions?.env) && activationOptions.env.length) {
    createOptions.Env = activationOptions.env;
  }

  const created = await docker.createContainer(createOptions);
  const containerId = created?.containerId;
  if (!containerId) {
    const err = new Error('Failed to create container');
    err.code = 'CREATE_FAILED';
    throw err;
  }

  await docker.startContainer(containerId);
  return { containerId, name: containerName };
}

async function createAndStartDeveloperContainer(docker, options, storagePreferences = null) {
  const requestedMappings = Array.isArray(options?.portMappings) ? options.portMappings : parsePortMappings('0:80');
  const mappings = await settlePortMappings(requestedMappings);
  const { exposedPorts, portBindings } = buildPortExposure(mappings);
  const uiMapping = preferredUiMapping(mappings);
  const sshMapping = mappings.find((mapping) => Number(mapping.containerPort) === 22) || null;
  const containerName = developerContainerName(options?.instanceName);
  const portMapLabel = mappings.map((m) => `${m.hostPort}:${m.containerPort}`).join(',');

  const createOptions = {
    name: containerName,
    Image: options.imageRef,
    ExposedPorts: exposedPorts,
    Labels: {
      'a0.launcher.managed': 'true',
      'a0.launcher.role': 'developer',
      'a0.launcher.versionTag': options.tag,
      'a0.launcher.instanceName': options.instanceName,
      'a0.launcher.imageRepo': options.imageRepo,
      'a0.launcher.imageRef': options.imageRef,
      'a0.launcher.port.map': portMapLabel,
      'a0.launcher.port.ui': String(uiMapping?.hostPort ?? ''),
      'a0.launcher.port.ssh': String(sshMapping?.hostPort ?? '')
    },
    HostConfig: {
      PortBindings: portBindings
    }
  };

  if (Array.isArray(options?.env) && options.env.length) {
    createOptions.Env = options.env;
  }
  if (Array.isArray(options?.binds) && options.binds.length) {
    createOptions.HostConfig.Binds = options.binds;
  }

  const workspaceStorage = await resolveWorkspaceStorage({
    preferences: storagePreferences || await stateStore.readStoragePreferences(),
    override: options?.storage || null,
    instanceName: options.instanceName,
    containerName
  });
  applyWorkspaceStorage(createOptions, workspaceStorage, { skipIfCustom: true, docker });

  const created = await docker.createContainer(createOptions);
  const containerId = created?.containerId;
  if (!containerId) {
    const err = new Error('Failed to create container');
    err.code = 'CREATE_FAILED';
    throw err;
  }

  await docker.startContainer(containerId);
  return { containerId, name: containerName };
}

async function enforceRetention(docker, imageRepo, policy) {
  const keep = effectiveRetentionCount(policy);
  const containers = await docker.listContainers(imageRepo);

  const retained = [];
  for (const c of containers || []) {
    const name = c?.containerName || '';
    const parsed = retention.parseRetainedContainerName(name);
    if (!parsed) continue;
    retained.push({ containerId: c?.containerId || '', retainedAt: parsed.retainedAt });
  }

  retained.sort((a, b) => {
    const ams = isoToMs(a.retainedAt);
    const bms = isoToMs(b.retainedAt);
    if (Number.isFinite(bms) && Number.isFinite(ams)) return bms - ams;
    return String(b.retainedAt).localeCompare(String(a.retainedAt));
  });

  const toDelete = retained.slice(keep);
  for (const r of toDelete) {
    if (!r.containerId) continue;
    try {
      await docker.deleteContainer(r.containerId, { force: true });
    } catch {
      // best-effort retention cleanup
    }
  }
}

async function installOrSync(tag, options = {}) {
  const imageRepo = getBackendImageRepo();
  const t = assertTagAllowedForInstall(tag);
  const operationType = options?.operationType === 'update' ? 'update' : 'install';
  const presentation = options?.presentation === 'toast' ? 'toast' : 'modal';

  requireNoRunningOperation();
  const opId = beginOperation(operationType, t, { presentation });

  (async () => {
    let docker;
    try {
      updateOperationProgress({
        message: operationType === 'update' ? 'Checking for a newer image' : 'Checking availability',
        progress: null
      });

      docker = await getManagedDocker(imageRepo);
      const cache = await stateStore.readInstallabilityCache();
      const entries = cache?.entries && typeof cache.entries === 'object' ? cache.entries : {};

      const nowMs = Date.now();
      const existing = entries[t];
      const status = existing?.status || 'unknown';
      const checkedAtMs = isoToMs(existing?.checkedAt);
      const recheckAfterMs = isoToMs(existing?.recheckAfter);

      let needCheck = true;
      if (status === 'installable' && Number.isFinite(checkedAtMs) && nowMs - checkedAtMs < 24 * 60 * 60 * 1000) {
        needCheck = false;
      }
      if (status === 'not_yet_available' && Number.isFinite(recheckAfterMs) && nowMs < recheckAfterMs) {
        const err = new Error('Not yet available');
        err.code = 'NOT_YET_AVAILABLE';
        throw err;
      }

      if (needCheck) {
        const digestInfo = await docker.getRemoteDigest(imageRepo, t);
        const exists = !!digestInfo?.exists;
        if (!exists) {
          entries[t] = {
            status: 'not_yet_available',
            checkedAt: nowIso(),
            recheckAfter: new Date(nowMs + 15 * 60 * 1000).toISOString(),
            digest: null,
            contentType: null
          };
          await stateStore.writeInstallabilityCache({ ...cache, entries, updatedAt: nowIso() });
          const err = new Error('Not yet available');
          err.code = 'NOT_YET_AVAILABLE';
          throw err;
        }

        entries[t] = {
          status: 'installable',
          checkedAt: nowIso(),
          recheckAfter: null,
          digest: digestInfo?.digest || null,
          contentType: digestInfo?.contentType || null
        };
        await stateStore.writeInstallabilityCache({ ...cache, entries, updatedAt: nowIso() });
      }

      const controller = new AbortController();
      _abortControllers.set(opId, controller);
      updateOperationProgress({ message: 'Downloading', progress: null, downloadProgress: 0, extractProgress: 0, canCancel: true });

      const imageRef = imageRefForTag(imageRepo, t);
      const previousImageId = await localImageIdForTag(docker, imageRepo, t);
      const result = await docker.pullImage(imageRef, {
        signal: controller.signal,
        onProgress: (evt) => {
          updateOperationProgress(imagePullProgressPatch(evt, _currentOperation));
        }
      });
      _abortControllers.delete(opId);

      if (result?.status === 'aborted_client') {
        finishOperation('canceled', 'Canceled');
      } else {
        await removeReplacedLocalImage(docker, imageRepo, t, previousImageId);
        finishOperation('completed', null);
        updateOperationProgress({ progress: 100, downloadProgress: 100, extractProgress: 100, message: 'Completed' });
      }
    } catch (error) {
      const message =
        mapDockerInterfaceErrorToUiMessage(error) ||
        (error && typeof error === 'object' && error.code === 'NOT_YET_AVAILABLE'
          ? 'This version is not available yet. Please try again later.'
          : '') ||
        (operationType === 'update' ? 'Download failed' : 'Install failed');
      finishOperation('failed', message, error?.code || null);
    } finally {
      _abortControllers.delete(opId);
      await refreshDockerManager({ forceRefresh: false }).catch(() => {});
    }
  })().catch(() => {});

  return { opId };
}

async function removeInstalledImage(tag) {
  const imageRepo = getBackendImageRepo();
  const t = assertTagAllowedForActivate(tag);
  requireNoRunningOperation();

  const docker = await getManagedDocker(imageRepo);
  const localImages = await docker.listLocalImages(imageRepo);
  const target = localImageForTagFromList(localImages, t);
  if (!target?.imageRef) {
    throw makeDockerManagerError('NOT_INSTALLED', 'This version is not available locally.');
  }

  try {
    await docker.removeLocalImage(target.imageRef, { force: false });
    await refreshDockerManager({ forceRefresh: false }).catch(() => {});
    return { removed: true, tag: t };
  } catch (error) {
    if (error?.code === 'CONFLICT') {
      throw makeDockerManagerError('IMAGE_IN_USE', 'This version is still used by an Instance. Delete the Instance first, then remove the version.');
    }
    throw error;
  }
}

async function stopActiveInstance() {
  const imageRepo = getBackendImageRepo();

  requireNoRunningOperation();
  const opId = beginOperation('stop', null);

  (async () => {
    try {
      updateOperationProgress({ message: 'Stopping', progress: null });
      const docker = await getManagedDocker(imageRepo);
      const containers = await docker.listContainers(imageRepo);
      const activeName = retention.getActiveContainerName(imageRepo);
      const active = (containers || []).find((c) => c && c.containerName === activeName) || null;

      if (!active || !active.containerId) {
        const err = new Error('No active instance');
        err.code = 'NO_ACTIVE_INSTANCE';
        throw err;
      }

      const state = (active.state || '').toLowerCase();
      if (state === 'running') {
        await docker.stopContainer(active.containerId, { t: 10 });
      }

      finishOperation('completed', null);
      updateOperationProgress({ progress: 100, message: 'Stopped' });
    } catch (error) {
      const message = mapDockerInterfaceErrorToUiMessage(error) || 'Stop failed';
      finishOperation('failed', message);
    } finally {
      await refreshDockerManager({ forceRefresh: false }).catch(() => {});
    }
  })().catch(() => {});

  return { opId };
}

async function stopLocalInstance(containerId) {
  const imageRepo = getBackendImageRepo();
  const id = assertContainerId(containerId);
  const existingStop = activeBackgroundOperationForContainer(id, 'stop');
  if (existingStop) {
    return { opId: existingStop.opId, queued: existingStop.status === 'queued', background: true };
  }
  abortRunningBackgroundOperationForContainer(id, 'start');
  abortRunningBackgroundOperationForContainer(id, 'restart');

  return enqueueContainerOperation({
    type: 'stop',
    containerId: id,
    message: 'Stopping',
    run: async (targetId) => {
      const docker = await getManagedDocker(imageRepo);
      const containers = await docker.listContainers(imageRepo);
      const target = (containers || []).find((c) => c && c.containerId === targetId) || null;

      if (!target || !target.containerId) {
        const err = new Error('Instance not found');
        err.code = 'INSTANCE_NOT_FOUND';
        throw err;
      }

      const state = (target.state || '').toLowerCase();
      if (state === 'running') {
        await docker.stopContainer(target.containerId, { t: 10 });
      }
    }
  });
}

async function restartLocalInstance(containerId) {
  const imageRepo = getBackendImageRepo();
  const id = assertContainerId(containerId);

  return enqueueContainerOperation({
    type: 'restart',
    containerId: id,
    message: 'Restarting',
    run: async (targetId, opId, runOptions = {}) => {
      const docker = await getManagedDocker(imageRepo);
      const containers = await docker.listContainers(imageRepo);
      const target = (containers || []).find((c) => c && c.containerId === targetId) || null;

      if (!target || !target.containerId) {
        const err = new Error('Instance not found');
        err.code = 'INSTANCE_NOT_FOUND';
        throw err;
      }

      await docker.restartContainer(target.containerId, { t: 0 });
      await waitForStartedLocalInstanceUi(docker, target.containerId, {
        onStatus: (patch) => updateBackgroundOperation(opId, patch),
        signal: runOptions.signal
      });
    }
  });
}

async function startLocalInstance(containerId) {
  const imageRepo = getBackendImageRepo();
  const id = assertContainerId(containerId);

  return enqueueContainerOperation({
    type: 'start',
    containerId: id,
    message: 'Starting',
    run: async (targetId, opId, runOptions = {}) => {
      const docker = await getManagedDocker(imageRepo);
      const containers = await docker.listContainers(imageRepo);
      const target = (containers || []).find((c) => c && c.containerId === targetId) || null;

      if (!target || !target.containerId) {
        const err = new Error('Instance not found');
        err.code = 'INSTANCE_NOT_FOUND';
        throw err;
      }

      const state = (target.state || '').toLowerCase();
      if (state !== 'running') {
        await docker.startContainer(target.containerId);
      }

      await waitForStartedLocalInstanceUi(docker, target.containerId, {
        onStatus: (patch) => updateBackgroundOperation(opId, patch),
        signal: runOptions.signal
      });
    }
  });
}

// A clone is a new Instance: it starts without the links and tokens of its source.
async function dropClonedTeam(docker, containerId) {
  await writeTeamFiles(docker, containerId, null);
  const secretsPath = `${WORKSPACE_MOUNT_TARGET}/secrets.env`;
  const secrets = await docker.readContainerTextFile(containerId, secretsPath, { maxBytes: 1024 * 1024 });
  const merged = teamBrief.mergeTeamSecrets(secrets);
  if (merged.changed) await docker.writeContainerTextFile(containerId, secretsPath, merged.text);
}

async function cloneLocalInstance(containerId, options = {}) {
  const imageRepo = getBackendImageRepo();
  const id = assertContainerId(containerId);
  const workspaceSelection = normalizeCloneWorkspaceSelection(options?.workspaceCategories);

  requireNoRunningOperation();
  const opId = beginOperation('clone_instance', null);

  (async () => {
    /** @type {any} */
    let docker = null;
    let sourceImageRef = '';
    let createdContainerId = '';
    let cloneHeadline = cloneOperationHeadline('');

    try {
      updateOperationProgress({ headline: cloneHeadline, message: 'Preparing clone', progress: null });
      docker = await getManagedDocker(imageRepo);
      const containers = await docker.listContainers(imageRepo);
      const target = (containers || []).find((c) => c && c.containerId === id) || null;

      if (!target || !target.containerId) {
        const err = new Error('Instance not found');
        err.code = 'INSTANCE_NOT_FOUND';
        throw err;
      }

      const targetName = target.instanceName || target.containerName || String(target.containerId || '').slice(0, 12) || 'instance';
      cloneHeadline = cloneOperationHeadline(targetName);
      updateOperationProgress({ headline: cloneHeadline, message: 'Preparing clone', progress: null });
      const inspect = await docker.inspectContainer(target.containerId);
      cloneHeadline = cloneOperationHeadline(sourceInstanceNameFromInspect(inspect, targetName));
      sourceImageRef = sourceCloneImageRef(inspect);

      updateOperationProgress({ headline: cloneHeadline, message: 'Creating clone on open ports', progress: null });
      const createOptions = await buildCloneCreateOptions(
        inspect,
        target.containerId,
        sourceImageRef,
        await stateStore.readStoragePreferences(),
        {
          workspaceCategories: workspaceSelection,
          docker
        }
      );
      const created = await docker.createContainer(createOptions);
      createdContainerId = created?.containerId || '';
      if (!createdContainerId) {
        const err = new Error('Failed to create container');
        err.code = 'CREATE_FAILED';
        throw err;
      }

      if (!cloneWorkspaceSelectionIsEmpty(workspaceSelection)) {
        const categoryCount = selectedCloneWorkspaceCategoryIds(workspaceSelection).length;
        const message = cloneWorkspaceSelectionIsAll(workspaceSelection)
          ? 'Copying /a0/usr data'
          : `Copying selected /a0/usr data (${categoryCount})`;
        updateOperationProgress({ headline: cloneHeadline, message, progress: null });
        await copySelectedWorkspaceData(
          docker,
          target.containerId,
          createdContainerId,
          workspaceSelection,
          (copyMessage) => updateOperationProgress({ headline: cloneHeadline, message: copyMessage, progress: null })
        );
        await dropClonedTeam(docker, createdContainerId);
      }

      updateOperationProgress({ headline: cloneHeadline, message: 'Starting clone', progress: null });
      await docker.startContainer(createdContainerId);

      finishOperation('completed', null);
      updateOperationProgress({ headline: cloneHeadline, progress: 100, message: 'Cloned' });
    } catch (error) {
      logDockerManagerError('cloneLocalInstance', error, { opId, containerId: id, sourceImageRef });
      try {
        if (docker && createdContainerId) {
          await docker.deleteContainer(createdContainerId, { force: true });
        }
      } catch {
        // ignore cleanup failure
      }
      const message = mapDockerInterfaceErrorToUiMessage(error) || error?.message || 'Clone failed';
      finishOperation('failed', message, error?.code || null);
    } finally {
      await refreshDockerManager({ forceRefresh: false }).catch(() => {});
    }
  })().catch((error) => {
    logDockerManagerError('cloneLocalInstance.unhandled', error, { opId, containerId: id });
  });

  return { opId };
}

async function migrateLocalInstanceStorage(containerId, options = {}) {
  const imageRepo = getBackendImageRepo();
  const id = assertContainerId(containerId);
  const storageOverride = normalizeStorageOverride(options);
  if (storageOverride?.mode === STORAGE_MODE_EPHEMERAL) {
    const err = new Error('Persisting /a0/usr data requires persistent storage.');
    err.code = 'INVALID_STORAGE_MODE';
    throw err;
  }

  requireNoRunningOperation();
  const opId = beginOperation('migrate_workspace', null);

  (async () => {
    /** @type {any} */
    let docker = null;
    let cloneImageRef = '';
    let createdContainerId = '';
    let migrationHeadline = 'Persisting /a0/usr data';

    try {
      updateOperationProgress({ headline: migrationHeadline, message: 'Preparing migration', progress: null });
      docker = await getManagedDocker(imageRepo);
      const containers = await docker.listContainers(imageRepo);
      const target = (containers || []).find((c) => c && c.containerId === id) || null;

      if (!target || !target.containerId) {
        const err = new Error('Instance not found');
        err.code = 'INSTANCE_NOT_FOUND';
        throw err;
      }

      const targetName = target.instanceName || target.containerName || String(target.containerId || '').slice(0, 12) || 'instance';
      const inspect = await docker.inspectContainer(target.containerId);
      const sourceStorage = workspaceStorageFromInspect(inspect);
      if (sourceStorage?.persistent) {
        const err = new Error('This instance already has persistent workspace storage.');
        err.code = 'WORKSPACE_ALREADY_PERSISTENT';
        throw err;
      }

      const friendlyName = sourceInstanceNameFromInspect(inspect, targetName);
      const sourceContainerName = target.containerName || containerNameFromInspect(inspect) || targetName;
      migrationHeadline = `Persisting ${friendlyName || 'instance'}`;
      cloneImageRef = cloneImageRefForContainer(target.containerId);

      updateOperationProgress({ headline: migrationHeadline, message: 'Snapshotting legacy instance', progress: null });
      await docker.commitContainer(target.containerId, cloneImageRef, {
        pause: true,
        comment: 'Agent Zero Launcher workspace migration',
        author: 'Agent Zero Launcher'
      });

      updateOperationProgress({ headline: migrationHeadline, message: 'Creating persistent replacement', progress: null });
      const createOptions = await buildCloneCreateOptions(
        inspect,
        target.containerId,
        cloneImageRef,
        await stateStore.readStoragePreferences(),
        {
          role: 'instance',
          instanceName: friendlyName,
          containerName: migratedInstanceContainerName(friendlyName),
          migrationSource: true,
          preserveSettledPorts: true,
          storage: storageOverride,
          docker
        }
      );
      const replacementContainerName = createOptions.name || migratedInstanceContainerName(friendlyName);
      const created = await docker.createContainer(createOptions);
      createdContainerId = created?.containerId || '';
      if (!createdContainerId) {
        const err = new Error('Failed to create persistent replacement');
        err.code = 'CREATE_FAILED';
        throw err;
      }

      if (typeof docker.copyContainerPathToContainer === 'function') {
        updateOperationProgress({ headline: migrationHeadline, message: 'Copying workspace data', progress: null });
        const copied = await docker.copyContainerPathToContainer(
          target.containerId,
          WORKSPACE_MOUNT_TARGET,
          createdContainerId,
          '/a0'
        );
        if (copied?.copied === false) {
          updateOperationProgress({ headline: migrationHeadline, message: 'No legacy workspace files found', progress: null });
        }
      }

      updateOperationProgress({ headline: migrationHeadline, message: 'Starting persistent replacement', progress: null });
      await docker.startContainer(createdContainerId);

      updateOperationProgress({ headline: migrationHeadline, message: 'Waiting for replacement UI', progress: null });
      const waitRes = await waitForUiReachable(docker, createdContainerId, {
        timeoutMs: UI_READY_TIMEOUT_MS,
        intervalMs: 450,
        attemptTimeoutMs: UI_READY_ATTEMPT_TIMEOUT_MS,
        onTick: (seconds) => {
          const s = Number.isFinite(Number(seconds)) && seconds > 0 ? ` - ${Math.floor(seconds)}s` : '';
          updateOperationProgress({ headline: migrationHeadline, message: `Waiting for replacement UI${s}`, progress: null });
        }
      });
      if (!waitRes.ok) {
        const err = new Error('Persistent replacement started, but the Agent Zero UI is not reachable yet.');
        err.code = 'UI_NOT_READY';
        throw err;
      }

      updateOperationProgress({
        workspaceMigration: {
          sourceName: friendlyName || sourceContainerName || 'legacy instance',
          sourceContainerName,
          replacementName: friendlyName || replacementContainerName || 'persistent instance',
          replacementContainerName,
          mountTarget: WORKSPACE_MOUNT_TARGET
        }
      });
      finishOperation('completed', null);
      updateOperationProgress({ headline: migrationHeadline, progress: 100, message: 'Persisted' });
    } catch (error) {
      logDockerManagerError('migrateLocalInstanceStorage', error, { opId, containerId: id, cloneImageRef });
      try {
        if (docker && createdContainerId) {
          await docker.deleteContainer(createdContainerId, { force: true });
        }
      } catch {
        // ignore cleanup failure
      }
      try {
        if (docker && cloneImageRef) {
          await docker.removeLocalImage(cloneImageRef);
        }
      } catch {
        // ignore cleanup failure
      }

      const message =
        (error && typeof error === 'object' && error.code === 'WORKSPACE_ALREADY_PERSISTENT' && error.message) ||
        (error && typeof error === 'object' && error.code === 'UI_NOT_READY' && error.message) ||
        mapDockerInterfaceErrorToUiMessage(error) ||
        error?.message ||
        'Persisting /a0/usr data failed';
      finishOperation('failed', message, error?.code || null);
    } finally {
      await refreshDockerManager({ forceRefresh: false }).catch(() => {});
    }
  })().catch((error) => {
    logDockerManagerError('migrateLocalInstanceStorage.unhandled', error, { opId, containerId: id });
  });

  return { opId };
}

async function backupLocalInstance(containerId, outputPath) {
  const imageRepo = getBackendImageRepo();
  const id = assertContainerId(containerId);
  const targetPath = assertHostZipPath(outputPath, 'write');

  requireNoRunningOperation();
  const opId = beginOperation('backup_workspace', null);

  (async () => {
    try {
      updateOperationProgress({ headline: 'Backing up /a0/usr', message: 'Preparing backup', progress: null });
      const docker = await getManagedDocker(imageRepo);
      const containers = await docker.listContainers(imageRepo);
      const target = (containers || []).find((c) => c && c.containerId === id) || null;

      if (!target || !target.containerId) {
        const err = new Error('Instance not found');
        err.code = 'INSTANCE_NOT_FOUND';
        throw err;
      }

      const sourceName = target.instanceName || target.containerName || id.slice(0, 12);
      updateOperationProgress({ headline: `Backing up ${sourceName || 'instance'}`, message: 'Reading /a0/usr data', progress: null });
      const result = await createAgentZeroBackupZip(docker, id, targetPath, { sourceName });

      finishOperation('completed', null);
      updateOperationProgress({
        headline: `Backed up ${sourceName || 'instance'}`,
        message: `Saved ${result.fileCount} file${result.fileCount === 1 ? '' : 's'}`,
        progress: 100
      });
    } catch (error) {
      logDockerManagerError('backupLocalInstance', error, { opId, containerId: id, outputPath: targetPath });
      const message =
        (error && typeof error === 'object' && error.code === 'BACKUP_EMPTY' && error.message) ||
        (error && typeof error === 'object' && error.code === 'BACKUP_TOO_LARGE' && error.message) ||
        mapDockerInterfaceErrorToUiMessage(error) ||
        error?.message ||
        'Backup failed';
      finishOperation('failed', message, error?.code || null);
    } finally {
      await refreshDockerManager({ forceRefresh: false }).catch(() => {});
    }
  })().catch((error) => {
    logDockerManagerError('backupLocalInstance.unhandled', error, { opId, containerId: id });
  });

  return { opId };
}

async function restoreLocalInstance(containerId, inputPath) {
  const imageRepo = getBackendImageRepo();
  const id = assertContainerId(containerId);
  const sourcePath = assertHostZipPath(inputPath, 'read');

  requireNoRunningOperation();
  const opId = beginOperation('restore_workspace', null);

  (async () => {
    try {
      updateOperationProgress({ headline: 'Restoring /a0/usr', message: 'Preparing restore', progress: null });
      const docker = await getManagedDocker(imageRepo);
      const containers = await docker.listContainers(imageRepo);
      const target = (containers || []).find((c) => c && c.containerId === id) || null;

      if (!target || !target.containerId) {
        const err = new Error('Instance not found');
        err.code = 'INSTANCE_NOT_FOUND';
        throw err;
      }

      const targetName = target.instanceName || target.containerName || id.slice(0, 12);
      updateOperationProgress({ headline: `Restoring ${targetName || 'instance'}`, message: 'Ensuring /a0/usr exists', progress: null });
      if (typeof docker.ensureContainerDirectory === 'function') {
        await docker.ensureContainerDirectory(id, WORKSPACE_MOUNT_TARGET);
      }

      updateOperationProgress({ headline: `Restoring ${targetName || 'instance'}`, message: 'Writing /a0/usr data', progress: null });
      const result = await restoreAgentZeroBackupZip(
        docker,
        id,
        sourcePath,
        (message) => updateOperationProgress({ headline: `Restoring ${targetName || 'instance'}`, message, progress: null })
      );

      finishOperation('completed', null);
      updateOperationProgress({
        headline: `Restored ${targetName || 'instance'}`,
        message: `Restored ${result.restoredFiles} file${result.restoredFiles === 1 ? '' : 's'}`,
        progress: 100
      });
    } catch (error) {
      logDockerManagerError('restoreLocalInstance', error, { opId, containerId: id, inputPath: sourcePath });
      const message =
        (error && typeof error === 'object' && error.code === 'INVALID_BACKUP_ARCHIVE' && error.message) ||
        mapDockerInterfaceErrorToUiMessage(error) ||
        error?.message ||
        'Restore failed';
      finishOperation('failed', message, error?.code || null);
    } finally {
      await refreshDockerManager({ forceRefresh: false }).catch(() => {});
    }
  })().catch((error) => {
    logDockerManagerError('restoreLocalInstance.unhandled', error, { opId, containerId: id });
  });

  return { opId };
}

async function renameLocalInstance(containerId, name) {
  const id = await requireLocalInstanceId(containerId);
  const saved = await stateStore.writeLocalInstanceName(id, name);
  const result = { containerId: id, instanceName: saved.name };
  patchCachedLocalInstance(id, { instanceName: result.instanceName });
  updateTeamsAround(topologyNodeIdForLocal(id));
  return result;
}

async function setLocalInstanceAppearance(containerId, appearance = {}) {
  const id = await requireLocalInstanceId(containerId);
  const saved = await stateStore.writeLocalInstanceAppearance(id, appearance);
  const result = { containerId: id, color: saved.color || '', icon: saved.icon || '' };
  patchCachedLocalInstance(id, { instanceColor: result.color, instanceIcon: result.icon });
  return result;
}

async function setLocalInstanceCredentials(containerId, credentials = {}) {
  const id = await requireLocalInstanceId(containerId);
  const saved = await stateStore.writeLocalInstanceCredentials(id, credentials);
  patchCachedLocalInstance(id, { launcherCredentials: saved });
  return saved;
}

async function clearLocalInstanceCredentials(containerId) {
  const id = await requireLocalInstanceId(containerId);
  await stateStore.deleteLocalInstanceCredentials(id);
  patchCachedLocalInstance(id, { launcherCredentials: null });
  return { containerId: id, cleared: true };
}

async function getLocalInstanceCredentials(containerId) {
  const id = assertContainerId(containerId);
  return await stateStore.readLocalInstanceCredentials(id);
}

async function startActiveInstance() {
  const imageRepo = getBackendImageRepo();

  requireNoRunningOperation();
  const opId = beginOperation('start', null);

  (async () => {
    try {
      updateOperationProgress({ message: 'Starting', progress: null });
      const docker = await getManagedDocker(imageRepo);
      const containers = await docker.listContainers(imageRepo);
      const activeName = retention.getActiveContainerName(imageRepo);
      const active = (containers || []).find((c) => c && c.containerName === activeName) || null;

      if (!active || !active.containerId) {
        const err = new Error('No active instance');
        err.code = 'NO_ACTIVE_INSTANCE';
        throw err;
      }

      const state = (active.state || '').toLowerCase();
      if (state !== 'running') {
        await docker.startContainer(active.containerId);
      }

      updateOperationProgress({ message: 'Starting (waiting for UI)', progress: null });
      const waitRes = await waitForUiReachable(docker, active.containerId, {
        timeoutMs: UI_READY_TIMEOUT_MS,
        intervalMs: 450,
        attemptTimeoutMs: UI_READY_ATTEMPT_TIMEOUT_MS,
        onTick: (seconds) => {
          const s = Number.isFinite(Number(seconds)) && seconds > 0 ? ` - ${Math.floor(seconds)}s` : '';
          updateOperationProgress({ message: `Starting (waiting for UI${s})`, progress: null });
        }
      });
      if (!waitRes.ok) {
        const err = new Error('Agent Zero UI is not reachable yet. Please wait and try Refresh.');
        err.code = 'UI_NOT_READY';
        throw err;
      }

      finishOperation('completed', null);
      updateOperationProgress({ progress: 100, message: 'Started' });
    } catch (error) {
      const message =
        (error && typeof error === 'object' && error.code === 'UI_NOT_READY' && error.message) ||
        mapDockerInterfaceErrorToUiMessage(error) ||
        'Start failed';
      finishOperation('failed', message);
    } finally {
      await refreshDockerManager({ forceRefresh: false }).catch(() => {});
    }
  })().catch(() => {});

  return { opId };
}

async function deleteRetainedInstance(containerId) {
  const imageRepo = getBackendImageRepo();
  const id = assertContainerId(containerId);

  requireNoRunningOperation();
  const opId = beginOperation('delete_instance', null);

  (async () => {
    try {
      const docker = await getManagedDocker(imageRepo);
      const containers = await docker.listContainers(imageRepo);
      const activeName = retention.getActiveContainerName(imageRepo);
      const active = (containers || []).find((c) => c && c.containerName === activeName) || null;

      if (active && active.containerId === id) {
        const err = new Error('Cannot delete active instance');
        err.code = 'CANNOT_DELETE_ACTIVE';
        throw err;
      }

      const target = (containers || []).find((c) => c && c.containerId === id) || null;
      if (!target || !retention.parseRetainedContainerName(target.containerName || '')) {
        const err = new Error('Instance not found');
        err.code = 'INSTANCE_NOT_FOUND';
        throw err;
      }

      await docker.deleteContainer(id, { force: true });
      await stateStore.deleteLocalInstanceName(id).catch(() => {});
      await stateStore.deleteLocalInstanceAppearance(id).catch(() => {});
      await stateStore.deleteLocalInstanceCredentials(id).catch(() => {});
      await forgetTopologyInstance(id);
      finishOperation('completed', null);
      updateOperationProgress({ progress: 100, message: 'Deleted' });
    } catch (error) {
      const message =
        mapDockerInterfaceErrorToUiMessage(error) ||
        (error && typeof error === 'object' && error.code === 'CANNOT_DELETE_ACTIVE'
          ? 'You cannot delete the active instance.'
          : '') ||
        'Delete failed';
      finishOperation('failed', message);
    } finally {
      await refreshDockerManager({ forceRefresh: false }).catch(() => {});
    }
  })().catch(() => {});

  return { opId };
}

function normalizeDeleteLocalInstanceOptions(options = {}) {
  const raw = options && typeof options === 'object' ? options : {};
  return {
    removeStorage: raw.removeStorage === true
  };
}

async function deleteLocalInstance(containerId, options = {}) {
  const imageRepo = getBackendImageRepo();
  const id = assertContainerId(containerId);
  const deleteOptions = normalizeDeleteLocalInstanceOptions(options);

  return enqueueContainerOperation({
    type: 'delete_instance',
    containerId: id,
    message: 'Deleting',
    run: async (targetId) => {
      const docker = await getManagedDocker(imageRepo);
      const containers = await docker.listContainers(imageRepo);
      const target = (containers || []).find((c) => c && c.containerId === targetId) || null;

      if (!target || !target.containerId) {
        const err = new Error('Instance not found');
        err.code = 'INSTANCE_NOT_FOUND';
        throw err;
      }

      const cloneImageRef = typeof target?.labels?.['a0.launcher.cloneImageRef'] === 'string'
        ? target.labels['a0.launcher.cloneImageRef']
        : '';
      const inspect = deleteOptions.removeStorage ? await docker.inspectContainer(target.containerId) : null;

      await docker.deleteContainer(target.containerId, { force: true });
      let storageError = null;
      if (inspect) {
        try {
          await removeWorkspaceStorageAfterContainerDelete(docker, inspect);
        } catch (error) {
          storageError = error;
        }
      }
      if (cloneImageRef && cloneImageRef.startsWith(`${CLONE_IMAGE_REPO}:`)) {
        await docker.removeLocalImage(cloneImageRef).catch(() => {});
      }
      await stateStore.deleteLocalInstanceName(target.containerId).catch(() => {});
      await stateStore.deleteLocalInstanceAppearance(target.containerId).catch(() => {});
      await stateStore.deleteLocalInstanceCredentials(target.containerId).catch(() => {});
      await forgetTopologyInstance(target.containerId);
      if (storageError) {
        const error = new Error('Instance deleted, but its /a0/usr folder could not be removed.');
        error.code = 'INSTANCE_DELETED_STORAGE_REMAINS';
        error.cause = storageError;
        throw error;
      }
    }
  });
}

async function updateToLatest(dataLossAck) {
  const imageRepo = getBackendImageRepo();
  const githubRepo = getBackendGithubRepo();
  const ack = assertDataLossAck(dataLossAck);

  requireNoRunningOperation();
  const opId = beginOperation('update', null);

  (async () => {
    /** @type {any} */
    let docker = null;
    let policy = null;
    let keep = 0;
    let portPreferences = null;

    let retainedFromActive = null;
    let createdNew = null;

    try {
      docker = await getManagedDocker(imageRepo);
      policy = await stateStore.readRetentionPolicy();
      keep = effectiveRetentionCount(policy);
      portPreferences = await stateStore.readPortPreferences();

      updateOperationProgress({ message: 'Checking for updates', progress: null });

      const releasesResult = await releasesClient.listOfficialReleases({ githubRepo, forceRefresh: false });
      const releases = Array.isArray(releasesResult?.releases) ? releasesResult.releases : [];
      const latest = releases.length ? releases[0].tag : '';
      if (!latest) {
        const err = new Error('No official releases available');
        err.code = 'NO_RELEASES';
        throw err;
      }

      _currentOperation = { ..._currentOperation, targetTag: latest };
      events.emit('progress', { ..._currentOperation });

      // Verify installability before any destructive step.
      updateOperationProgress({ message: 'Verifying availability', progress: null });
      const digestInfo = await docker.getRemoteDigest(imageRepo, latest);
      if (!digestInfo?.exists) {
        const err = new Error('Not yet available');
        err.code = 'NOT_YET_AVAILABLE';
        throw err;
      }

      // Pull image first (fail-safe ordering).
      const controller = new AbortController();
      _abortControllers.set(opId, controller);
      updateOperationProgress({ message: 'Downloading', progress: null, downloadProgress: 0, extractProgress: 0, canCancel: true });
      const previousImageId = await localImageIdForTag(docker, imageRepo, latest);
      const pullResult = await docker.pullImage(imageRefForTag(imageRepo, latest), {
        signal: controller.signal,
        onProgress: (evt) => {
          updateOperationProgress(imagePullProgressPatch(evt, _currentOperation));
        }
      });
      _abortControllers.delete(opId);

      if (pullResult?.status === 'aborted_client') {
        finishOperation('canceled', 'Canceled');
        return;
      }

      await removeReplacedLocalImage(docker, imageRepo, latest, previousImageId);
      updateOperationProgress({ message: 'Switching versions', progress: null, canCancel: false });

      const containers = await docker.listContainers(imageRepo);
      const activeName = retention.getActiveContainerName(imageRepo);
      const active = (containers || []).find((c) => c && c.containerName === activeName) || null;
      let activePortMappings = null;
      if (active && active.containerId) {
        try {
          const activeInspect = await docker.inspectContainer(active.containerId);
          activePortMappings = replacementPortMappingsFromInspect(activeInspect);
        } catch {
          activePortMappings = null;
        }
      }

      if (active && active.containerId) {
        // Stop and retain current active.
        updateOperationProgress({ message: 'Stopping current version', progress: null });
        const state = (active.state || '').toLowerCase();
        if (!state || state === 'running') {
          try {
            await docker.stopContainer(active.containerId, { t: 10 });
          } catch (e) {
            const m = typeof e?.message === 'string' ? e.message : '';
            if (!m || !/is not running/i.test(m)) throw e;
          }
        }

        const retainedAt = nowIso();
        const retainedName = retention.makeRetainedContainerName(imageRepo, active.tag || 'unknown', retainedAt);
        await docker.renameContainer(active.containerId, retainedName);
        retainedFromActive = { containerId: active.containerId, name: retainedName, retainedAt };
      }

      // Create and start new active.
      updateOperationProgress({ message: 'Starting new version', progress: null });
      createdNew = await createAndStartActiveContainer(
        docker,
        imageRepo,
        latest,
        portPreferences,
        {
          instanceName: active?.instanceName || undefined,
          portMappings: Array.isArray(activePortMappings) && activePortMappings.length ? activePortMappings : undefined
        },
        await stateStore.readStoragePreferences()
      );

      updateOperationProgress({ message: 'Starting new version (waiting for UI)', progress: null });
      if (createdNew && createdNew.containerId) {
        const waitRes = await waitForUiReachable(docker, createdNew.containerId, {
          timeoutMs: UI_READY_TIMEOUT_MS,
          intervalMs: 450,
          attemptTimeoutMs: UI_READY_ATTEMPT_TIMEOUT_MS,
          onTick: (seconds) => {
            const s = Number.isFinite(Number(seconds)) && seconds > 0 ? ` - ${Math.floor(seconds)}s` : '';
            updateOperationProgress({ message: `Starting new version (waiting for UI${s})`, progress: null });
          }
        });
        if (!waitRes.ok) {
          const err = new Error('Agent Zero UI is not reachable yet after switching versions.');
          err.code = 'UI_NOT_READY';
          throw err;
        }
      }

      // Enforce retention after success.
      if (keep > 0) {
        await enforceRetention(docker, imageRepo, policy);
      }

      finishOperation('completed', null);
      updateOperationProgress({ progress: 100, message: 'Completed' });
    } catch (error) {
      logDockerManagerError('updateToLatest', error, { opId });
      // Best-effort rollback if a previous active was retained and new start failed.
      try {
        if (createdNew && createdNew.containerId) {
          await docker.deleteContainer(createdNew.containerId, { force: true });
        }
      } catch {
        // ignore
      }

      try {
        if (retainedFromActive && retainedFromActive.containerId) {
          const activeName = retention.getActiveContainerName(imageRepo);
          await docker.renameContainer(retainedFromActive.containerId, activeName);
          await docker.startContainer(retainedFromActive.containerId);
        }
      } catch {
        // ignore
      }

      const message =
        (error && typeof error === 'object' && error.code === 'UI_NOT_READY' && error.message) ||
        mapDockerInterfaceErrorToUiMessage(error) ||
        (error && typeof error === 'object' && error.code === 'NOT_YET_AVAILABLE'
          ? 'The newest version is not available yet. Please try again later.'
          : '') ||
        'Update failed';
      finishOperation('failed', message);
    } finally {
      _abortControllers.delete(opId);
      await refreshDockerManager({ forceRefresh: false }).catch(() => {});
    }
  })().catch((error) => {
    logDockerManagerError('updateToLatest.unhandled', error, { opId });
  });

  return { opId, ack };
}

async function activateRetainedInstance(containerId, dataLossAck) {
  const imageRepo = getBackendImageRepo();
  const ack = assertDataLossAck(dataLossAck);
  const id = assertContainerId(containerId);

  requireNoRunningOperation();
  const opId = beginOperation('rollback', null);

  (async () => {
    /** @type {any} */
    let docker = null;
    let policy = null;
    let retainedFromActive = null;
    let target = null;

    try {
      docker = await getManagedDocker(imageRepo);
      policy = await stateStore.readRetentionPolicy();

      updateOperationProgress({ message: 'Preparing rollback', progress: null });

      const containers = await docker.listContainers(imageRepo);
      const activeName = retention.getActiveContainerName(imageRepo);
      const active = (containers || []).find((c) => c && c.containerName === activeName) || null;
      target = (containers || []).find((c) => c && c.containerId === id) || null;

      if (!target || !retention.parseRetainedContainerName(target.containerName || '')) {
        const err = new Error('Instance not found');
        err.code = 'INSTANCE_NOT_FOUND';
        throw err;
      }

      _currentOperation = { ..._currentOperation, targetTag: target.tag || null };
      events.emit('progress', { ..._currentOperation });

      if (active && active.containerId) {
        updateOperationProgress({ message: 'Stopping current version', progress: null });
        const state = (active.state || '').toLowerCase();
        if (!state || state === 'running') {
          try {
            await docker.stopContainer(active.containerId, { t: 10 });
          } catch (e) {
            const m = typeof e?.message === 'string' ? e.message : '';
            if (!m || !/is not running/i.test(m)) throw e;
          }
        }

        const retainedAt = nowIso();
        const retainedName = retention.makeRetainedContainerName(imageRepo, active.tag || 'unknown', retainedAt);
        await docker.renameContainer(active.containerId, retainedName);
        retainedFromActive = { containerId: active.containerId };
      }

      updateOperationProgress({ message: 'Starting selected version', progress: null });
      await docker.renameContainer(id, activeName);
      await docker.startContainer(id);

      updateOperationProgress({ message: 'Starting selected version (waiting for UI)', progress: null });
      const waitRes = await waitForUiReachable(docker, id, {
        timeoutMs: UI_READY_TIMEOUT_MS,
        intervalMs: 450,
        attemptTimeoutMs: UI_READY_ATTEMPT_TIMEOUT_MS,
        onTick: (seconds) => {
          const s = Number.isFinite(Number(seconds)) && seconds > 0 ? ` - ${Math.floor(seconds)}s` : '';
          updateOperationProgress({ message: `Starting selected version (waiting for UI${s})`, progress: null });
        }
      });
      if (!waitRes.ok) {
        const err = new Error('Agent Zero UI is not reachable yet after starting this version.');
        err.code = 'UI_NOT_READY';
        throw err;
      }

      await enforceRetention(docker, imageRepo, policy);

      finishOperation('completed', null);
      updateOperationProgress({ progress: 100, message: 'Completed' });
    } catch (error) {
      logDockerManagerError('activateRetainedInstance', error, { opId, containerId: id });
      // Best-effort revert: if we stopped/retained active, try to restore it.
      try {
        if (retainedFromActive && retainedFromActive.containerId) {
          const activeName = retention.getActiveContainerName(imageRepo);
          await docker.renameContainer(retainedFromActive.containerId, activeName);
          await docker.startContainer(retainedFromActive.containerId);
        }
      } catch {
        // ignore
      }

      const message =
        (error && typeof error === 'object' && error.code === 'UI_NOT_READY' && error.message) ||
        mapDockerInterfaceErrorToUiMessage(error) ||
        (error && typeof error === 'object' && error.code === 'INSTANCE_NOT_FOUND' ? 'Instance not found.' : '') ||
        'Rollback failed';
      finishOperation('failed', message);
    } finally {
      await refreshDockerManager({ forceRefresh: false }).catch(() => {});
    }
  })().catch((error) => {
    logDockerManagerError('activateRetainedInstance.unhandled', error, { opId, containerId: id });
  });

  return { opId, ack };
}

async function activateTag(tag, dataLossAck, options = {}) {
  const { imageRepo, tag: t } = activationImageSpec(tag, options?.imageRef);
  const ack = dataLossAck ? assertDataLossAck(dataLossAck) : 'proceed_without_backup';
  const activationOptions = normalizeActivationOptions(options, t);
  const shouldRememberCredentials =
    activationOptions.credentials?.remember &&
    !!activationOptions.credentials?.username &&
    !!activationOptions.credentials?.password;

  requireNoRunningOperation();
  const opId = beginOperation('activate', t);

  (async () => {
    /** @type {any} */
    let docker = null;
    let createdNew = null;

    try {
      docker = await getManagedDocker(imageRepo);

      updateOperationProgress({ message: 'Preparing instance', progress: null });
      if (shouldRememberCredentials) {
        stateStore.assertLocalInstanceCredentialStorageAvailable();
      }

      const localImages = await docker.listLocalImages(imageRepo);
      const hasTag = !!localImageForTagFromList(localImages, t);
      if (!hasTag) {
        const err = new Error('Version is not installed');
        err.code = 'NOT_INSTALLED';
        throw err;
      }

      updateOperationProgress({ message: 'Starting instance', progress: null });
      createdNew = await createAndStartManagedInstanceContainer(
        docker,
        imageRepo,
        t,
        activationOptions,
        await stateStore.readStoragePreferences()
      );
      if (shouldRememberCredentials && createdNew?.containerId) {
        await stateStore.writeLocalInstanceCredentials(createdNew.containerId, activationOptions.credentials);
      }
      if (activationOptions.hostAccess && createdNew?.containerId) {
        await stateStore.writeInstanceHostAccess('local', createdNew.containerId, activationOptions.hostAccess);
        if (
          activationOptions.hostAccess.configured === true &&
          activationOptions.hostAccess.masterEnabled !== false &&
          activationOptions.hostAccess.scopes?.computer_use === true
        ) {
          events.emit('host-access-computer-use-enabled', {
            kind: 'local',
            id: createdNew.containerId
          });
        }
      }

      updateOperationProgress({ message: 'Starting instance (waiting for UI)', progress: null });
      if (createdNew && createdNew.containerId) {
        const waitRes = await waitForUiReachable(docker, createdNew.containerId, {
          timeoutMs: UI_READY_TIMEOUT_MS,
          intervalMs: 450,
          attemptTimeoutMs: UI_READY_ATTEMPT_TIMEOUT_MS,
          onTick: (seconds) => {
            const s = Number.isFinite(Number(seconds)) && seconds > 0 ? ` - ${Math.floor(seconds)}s` : '';
            updateOperationProgress({ message: `Starting instance (waiting for UI${s})`, progress: null });
          }
        });
        if (!waitRes.ok) {
          const err = new Error('Agent Zero UI is not reachable yet after starting the instance.');
          err.code = 'UI_NOT_READY';
          throw err;
        }
      }

      finishOperation('completed', null);
      updateOperationProgress({ progress: 100, message: 'Completed', uiReady: true });
    } catch (error) {
      logDockerManagerError('activateTag', error, { opId, tag: t });
      if (shouldKeepCreatedManagedInstanceOnError(error, createdNew)) {
        finishOperation('completed', null);
        updateOperationProgress({
          progress: 100,
          message: 'Instance created. Agent Zero is still starting.',
          uiReady: false
        });
        return;
      }

      try {
        if (createdNew && createdNew.containerId) {
          await docker.deleteContainer(createdNew.containerId, { force: true });
        }
      } catch {
        // ignore
      }

      const message =
        (error && typeof error === 'object' && error.code === 'UI_NOT_READY' && error.message) ||
        mapDockerInterfaceErrorToUiMessage(error) ||
        (error && typeof error === 'object' && error.code === 'NOT_INSTALLED'
          ? 'This version is not installed yet.'
          : '') ||
        (error && typeof error === 'object' && typeof error.message === 'string' ? error.message : '') ||
        'Run failed';
      finishOperation('failed', message);
    } finally {
      await refreshDockerManager({ forceRefresh: false }).catch(() => {});
    }
  })().catch((error) => {
    logDockerManagerError('activateTag.unhandled', error, { opId, tag: t });
  });

  return { opId, ack };
}

async function runCustomImage(options = {}) {
  const imageRepo = getBackendImageRepo();
  const custom = normalizeCustomImageOptions(options);

  requireNoRunningOperation();
  const opId = beginOperation('developer_run', custom.imageRef);

  (async () => {
    /** @type {any} */
    let docker = null;
    try {
      docker = await getManagedDocker(imageRepo);

      if (custom.pull) {
        const controller = new AbortController();
        _abortControllers.set(opId, controller);
        updateOperationProgress({
          message: 'Downloading custom image',
          progress: null,
          downloadProgress: 0,
          extractProgress: 0,
          canCancel: true
        });
        const pullResult = await docker.pullImage(custom.imageRef, {
          signal: controller.signal,
          onProgress: (evt) => {
            updateOperationProgress(imagePullProgressPatch(evt, _currentOperation, ' custom image'));
          }
        });
        _abortControllers.delete(opId);
        if (pullResult?.status === 'aborted_client') {
          finishOperation('canceled', 'Canceled');
          return;
        }
      }

      updateOperationProgress({ message: 'Creating developer container', progress: null, canCancel: false });
      await createAndStartDeveloperContainer(docker, custom, await stateStore.readStoragePreferences());
      finishOperation('completed', null);
      updateOperationProgress({ progress: 100, message: 'Started' });
    } catch (error) {
      logDockerManagerError('runCustomImage', error, { opId, imageRef: custom.imageRef });
      const message = mapDockerInterfaceErrorToUiMessage(error) || error?.message || 'Custom image run failed';
      finishOperation('failed', message, error?.code || null);
    } finally {
      _abortControllers.delete(opId);
      await refreshDockerManager({ forceRefresh: false }).catch(() => {});
    }
  })().catch((error) => {
    logDockerManagerError('runCustomImage.unhandled', error, { opId, imageRef: custom.imageRef });
  });

  return { opId };
}

async function inspectDeveloperProject(options = {}) {
  const project = await normalizeDeveloperProjectOptions(options);
  if (!['validate', 'logs'].includes(project.action)) {
    const error = new Error('Unsupported developer project inspection.');
    error.code = 'INVALID_ACTION';
    throw error;
  }
  const docker = await getManagedDocker(getBackendImageRepo());
  const result = await docker.runDeveloperProject({
    ...project,
    timeoutMs: project.action === 'logs' ? 30_000 : 60_000
  });
  const output = boundedDeveloperOutput(result?.output);
  return {
    action: project.action,
    ok: true,
    output: output || (project.action === 'logs' ? 'No project logs.' : `${project.fileName} is valid.`)
  };
}

async function runDeveloperProject(options = {}) {
  const project = await normalizeDeveloperProjectOptions(options);
  if (!['build', 'up', 'stop', 'down'].includes(project.action)) {
    const error = new Error('Unsupported developer project operation.');
    error.code = 'INVALID_ACTION';
    throw error;
  }

  const labels = {
    build: { running: 'Building project', complete: 'Build complete' },
    up: { running: 'Starting project', complete: 'Project started' },
    stop: { running: 'Stopping project', complete: 'Project stopped' },
    down: { running: 'Taking project down', complete: 'Project removed' }
  };
  const label = labels[project.action];
  const opId = beginOperation('developer_project', project.action);
  const controller = new AbortController();
  _abortControllers.set(opId, controller);

  (async () => {
    let output = '';
    try {
      const docker = await getManagedDocker(getBackendImageRepo());
      updateOperationProgress({
        headline: label.running,
        message: label.running,
        detail: `Using ${project.fileName}`,
        developerOutput: '',
        progress: null,
        indeterminate: true,
        canCancel: true
      });
      const result = await docker.runDeveloperProject({
        ...project,
        signal: controller.signal,
        timeoutMs: 30 * 60_000,
        onOutput: (nextOutput) => {
          output = boundedDeveloperOutput(nextOutput);
          updateOperationProgress({
            detail: developerOutputLine(output, label.running),
            developerOutput: output
          });
        }
      });
      output = boundedDeveloperOutput(result?.output || output);
      finishOperation('completed', null);
      updateOperationProgress({
        progress: 100,
        message: label.complete,
        detail: developerOutputLine(output, label.complete),
        developerOutput: output || label.complete
      });
    } catch (error) {
      output = boundedDeveloperOutput(error?.output || output);
      if (error?.code === 'ABORT_ERR' || controller.signal.aborted) {
        finishOperation('canceled', 'Canceled');
        updateOperationProgress({ developerOutput: output || 'Canceled.' });
        return;
      }
      logDockerManagerError('runDeveloperProject', error, { opId, action: project.action, fileName: project.fileName });
      const message = mapDockerInterfaceErrorToUiMessage(error) || error?.message || 'Docker project action failed';
      finishOperation('failed', message, error?.code || null);
      updateOperationProgress({ developerOutput: output || message });
    } finally {
      _abortControllers.delete(opId);
      await refreshDockerManager({ forceRefresh: false }).catch(() => {});
    }
  })().catch((error) => {
    logDockerManagerError('runDeveloperProject.unhandled', error, { opId, action: project.action });
  });

  return { opId };
}

async function cancelOperation(opId) {
  const id = (opId || '').trim();
  if (!id) {
    const err = new Error('Invalid opId');
    err.code = 'INVALID_OP_ID';
    throw err;
  }

  if (!_currentOperation || _currentOperation.opId !== id) {
    const err = new Error('Operation not found');
    err.code = 'OP_NOT_FOUND';
    throw err;
  }

  if (_currentOperation.status !== 'running') {
    return { canceled: false };
  }

  const controller = _abortControllers.get(id);
  if (!controller) return { canceled: false };

  updateOperationProgress({
    message: 'Canceling',
    detail: _currentOperation.type === 'developer_project' ? 'Canceling Docker action...' : 'Canceling download...',
    progress: null,
    indeterminate: true,
    canCancel: false
  });

  try {
    controller.abort();
  } catch {
    // ignore
  }

  return { canceled: true };
}

async function getDockerInventory() {
  const imageRepo = getBackendImageRepo();
  await ensureRuntimeIdentityCacheLoaded();
  const [remoteInstances, remoteInstanceCredentials, localInstanceNames, localInstanceColors, localInstanceIcons, localInstanceCredentials, hostAccess, a0Tag] = await Promise.all([
    stateStore.readRemoteInstances(),
    stateStore.readRemoteInstanceCredentialsMetadata(),
    stateStore.readLocalInstanceNames(),
    stateStore.readLocalInstanceColors(),
    stateStore.readLocalInstanceIcons(),
    stateStore.readLocalInstanceCredentialsMetadata(),
    stateStore.readHostAccessSettings(),
    stateStore.readA0TagSettings()
  ]);
  const docker = await getManagedDocker(imageRepo);
  const env = await docker.getEnvironment();
  let runtime = await assessRuntime(env);
  const runtimeDiagnostics = await collectRuntimeDiagnostics(docker, env);

  // Even when the ping-based env detection reports unavailable, attempt listing
  // so that Docker setups where ping fails but operations work are not blocked.
  let images = [];
  let containers = [];
  let volumes = [];
  let listingSucceeded = false;

  try {
    const results = await Promise.all([
      docker.listLocalImages(),
      docker.listContainers(imageRepo),
      docker.listVolumes()
    ]);
    images = (Array.isArray(results[0]) ? results[0] : []).map((image) => ({
      ...image,
      isBackendImage: String(image?.imageRepo || '').trim() === imageRepo
    }));
    containers = enrichLocalInstancesWithHealth(applyLocalInstanceIdentity(
      await enrichContainersWithGitBranch(docker, await enrichContainersWithWorkspaceStorage(docker, Array.isArray(results[1]) ? results[1] : [])),
      localInstanceNames,
      localInstanceColors,
      localInstanceIcons,
      localInstanceCredentials
    ));
    volumes = Array.isArray(results[2]) ? results[2] : [];
    listingSucceeded = images.length > 0 || containers.length > 0 || volumes.length > 0;
  } catch {
    // Listing failed - Docker is genuinely unavailable.
  }

  const dockerAvailable = !!(env?.dockerAvailable || runtimeDiagnostics?.reachable || listingSucceeded);
  if (dockerAvailable && runtime?.state !== 'ready') {
    runtime = runtimeReadyAssessment(env);
  }

  return {
    dockerAvailable,
    onboarding: await stateStore.readOnboarding({ containers, remoteInstances }),
    environment: env || null,
    runtime,
    runtimeDiagnostics,
    images,
    containers,
    volumes,
    remoteInstances: enrichRemoteInstancesWithHealth(applyRemoteInstanceCredentials(remoteInstances, remoteInstanceCredentials)),
    hostAccess,
    a0Tag,
    backgroundOperations: backgroundOperationsSnapshot()
  };
}

async function getLocalInstanceLogs(containerId, options = {}) {
  const imageRepo = getBackendImageRepo();
  const id = assertContainerId(containerId);
  const maxLines = clampContainerLogLines(options?.maxLines);
  const docker = await getManagedDocker(imageRepo);
  const containers = await docker.listContainers(imageRepo);
  const target = (containers || []).find((c) => c && c.containerId === id) || null;

  if (!target || !target.containerId) {
    const err = new Error('Instance not found');
    err.code = 'INSTANCE_NOT_FOUND';
    throw err;
  }

  const result = await docker.readContainerLogs(id, {
    maxLines,
    timestamps: true,
    includeStderr: true
  });
  const lines = Array.isArray(result?.lines) ? result.lines.map(sanitizeContainerLogEvent) : [];

  return {
    containerId: id,
    containerName: target.containerName || '',
    instanceName: target.instanceName || target.containerName || id.slice(0, 12),
    fetchedAt: nowIso(),
    maxLines,
    aborted: !!result?.aborted,
    lines
  };
}

async function getLocalInstanceStorageFolder(containerId) {
  const imageRepo = getBackendImageRepo();
  const id = assertContainerId(containerId);
  const docker = await getManagedDocker(imageRepo);
  const containers = await docker.listContainers(imageRepo);
  const target = (containers || []).find((c) => c && c.containerId === id) || null;
  if (!target?.containerId) {
    const err = new Error('Instance not found');
    err.code = 'INSTANCE_NOT_FOUND';
    throw err;
  }

  const inspect = await docker.inspectContainer(target.containerId);
  const folderPath = workspaceHostPathFromInspect(inspect);
  if (!folderPath) {
    const err = new Error('This instance does not expose a host storage folder.');
    err.code = 'WORKSPACE_FOLDER_UNAVAILABLE';
    throw err;
  }
  return {
    path: folderPath,
    mountTarget: WORKSPACE_MOUNT_TARGET
  };
}

async function removeVolume(volumeName) {
  const name = (volumeName || '').trim();
  if (!name) {
    const err = new Error('Invalid volumeName');
    err.code = 'INVALID_VOLUME_NAME';
    throw err;
  }
  const imageRepo = getBackendImageRepo();
  const docker = await getManagedDocker(imageRepo);
  await docker.removeVolume(name);
  return { removed: true };
}

async function pruneVolumes() {
  const imageRepo = getBackendImageRepo();
  const docker = await getManagedDocker(imageRepo);
  const result = await docker.pruneVolumes();
  return result && typeof result === 'object' ? result : {};
}

async function getContainerUiUrl(containerId, options = {}) {
  const imageRepo = getBackendImageRepo();
  const id = assertContainerId(containerId);
  const docker = await getManagedDocker(imageRepo);
  const waitRes = await waitForUiReachable(docker, id, {
    timeoutMs: Number.isFinite(Number(options?.timeoutMs)) ? Number(options.timeoutMs) : UI_READY_ATTEMPT_TIMEOUT_MS,
    intervalMs: Number.isFinite(Number(options?.intervalMs)) ? Number(options.intervalMs) : 450,
    attemptTimeoutMs: Number.isFinite(Number(options?.attemptTimeoutMs))
      ? Number(options.attemptTimeoutMs)
      : UI_READY_ATTEMPT_TIMEOUT_MS
  });
  return waitRes.ok ? waitRes.uiUrl : null;
}

module.exports = {
  // Config
  getBackendImageRepo,
  getBackendGithubRepo,
  imageRefForTag,

  // Tag allowlist helpers (used by IPC boundary)
  isSafeTag,
  isSemverReleaseTag,
  isLatestTag,
  isTestingTag,
  isCanonicalLocalTag,
  assertTagAllowedForInstall,
  assertTagAllowedForActivate,

  // State + events
  prepareStartupRuntime,
  getDockerManagerState,
  refreshDockerManager,
  getCurrentOperation,
  events,

  // Operations (implemented in later tasks)
  installOrSync,
  removeInstalledImage,
  startActiveInstance,
  startLocalInstance,
  restartLocalInstance,
  cloneLocalInstance,
  migrateLocalInstanceStorage,
  backupLocalInstance,
  restoreLocalInstance,
  renameLocalInstance,
  setLocalInstanceAppearance,
  setLocalInstanceCredentials,
  clearLocalInstanceCredentials,
  getLocalInstanceCredentials,
  stopActiveInstance,
  stopLocalInstance,
  setRetentionPolicy,
  setPortPreferences,
  setStoragePreferences,
  setInstanceDefaults,
  getHostAccessSettings,
  getA0TagSettings,
  getInstanceTabSession,
  setInstanceTabSession,
  setHostAccessSettings,
  setSettings,
  setInstanceHostAccess,
  selectRuntimeEndpoint,
  beginLocalSetup,
  provisionRuntime,
  resumeRuntimeSetupIfPending,
  addRemoteInstance,
  deleteRemoteInstance,
  renameRemoteInstance,
  setRemoteInstanceAppearance,
  updateRemoteInstance,
  listRemoteInstances,
  setRemoteInstanceCredentials,
  clearRemoteInstanceCredentials,
  getRemoteInstanceCredentials,
  saveTopologyLayout,
  createTopologyEdge,
  deleteTopologyEdge,
  connectTopologyEdge,
  probeTopologyEdge,
  sendTopologyMessage,
  disconnectTopologyEdge,
  setTopologyNodeProfile,
  deleteLocalInstance,
  getRemoteInstance,
  deleteRetainedInstance,
  updateToLatest,
  activateRetainedInstance,
  activateTag,
  runCustomImage,
  inspectDeveloperProject,
  runDeveloperProject,
  cancelOperation,
  getDockerInventory,
  getLocalInstanceLogs,
  getLocalInstanceStorageFolder,
  removeVolume,
  pruneVolumes,
  getContainerUiUrl,

  _test: {
    WORKSPACE_MOUNT_TARGET,
    normalizeStorageOverride,
    resolveWorkspaceStorage,
    applyWorkspaceStorage,
    windowsPathToWslMountSource,
    dockerMountSourceForHostPath,
    workspaceStorageFromInspect,
    workspaceHostPathFromInspect,
    workspaceStorageRemovalPlanFromInspect,
    removeWorkspaceStorageAfterContainerDelete,
    normalizeDeleteLocalInstanceOptions,
    waitForUiReachable,
    waitForStartedLocalInstanceUi,
    instanceHealthUrl,
    requestInstanceHealth,
    runtimeSourceFromHealth,
    gitBranchFromHead,
    enrichContainersWithGitBranch,
    parsePortMappings,
    settlePortMappings,
    replacementPortMappingsFromInspect,
    shouldKeepCreatedManagedInstanceOnError,
    buildCloneCreateOptions,
    sourceCloneImageRef,
    normalizeCloneWorkspaceSelection,
    selectedCloneWorkspaceCategoryIds,
    cloneWorkspaceSelectionIsAll,
    filterEnvTextForClone,
    filterSettingsJsonForClone,
    copySelectedWorkspaceData,
    workspaceTarEntryFromBackupEntry,
    buildAgentZeroBackupMetadata,
    createAgentZeroBackupZip,
    restoreAgentZeroBackupZip,
    defaultManagedInstanceName,
    normalizeActivationOptions,
    activationImageSpec,
    normalizeCustomImageOptions,
    developerContainerName,
    localImageForTagFromList,
    localImageIdForTag,
    removeReplacedLocalImage,
    releaseTagLabel,
    matchedSemverReleaseTagForDigest,
    matchedReleaseTagForLocalTag,
    imageTagForContainer,
    applyContainerMatchedReleaseTags,
    deriveTopology,
    topologyAliasForContainer,
    openAgentZeroSession,
    runTopologyProbeRequest,
    topologyWithInstances,
    assertTeamAddress,
    dropClonedTeam,
    writeRemoteTeamSkill,
    writeTeamSkill,
    askAgentZero,
    normalizeTopologyMessageResult,
    topologyRuntimeErrorFromLogLines,
    topologyLatestRunningA2aTaskIdFromLogLines,
    topologyNodeIdForLocal,
    topologyNodeIdForRemote
  },

  // Error helpers for IPC handlers
  toErrorResponse
};
