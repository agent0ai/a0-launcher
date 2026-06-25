const path = require('node:path');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { app, safeStorage } = require('electron');
const { normalizeInstanceColor, normalizeInstanceIcon, normalizeTabSession } = require('../instance_tabs');
const {
  hostAccessInstanceKey,
  normalizeHostAccessDefaults,
  normalizeHostAccessInstance,
  normalizeHostAccessSettings
} = require('../host_access');

function baseDir() {
  return path.join(app.getPath('userData'), 'docker_manager');
}

function cacheDir() {
  return path.join(baseDir(), 'cache');
}

function stateFile() {
  return path.join(baseDir(), 'state.json');
}

function releasesCacheFile() {
  return path.join(cacheDir(), 'releases.json');
}

function installabilityCacheFile() {
  return path.join(cacheDir(), 'installability.json');
}

function runtimeIdentityCacheFile() {
  return path.join(cacheDir(), 'runtime-identities.json');
}

async function readJson(filePath, fallbackValue) {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    return JSON.parse(raw);
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      return fallbackValue;
    }
    throw error;
  }
}

let stateWrite = Promise.resolve();

async function writeJson(filePath, value) {
  const isState = filePath === stateFile();
  const write = async () => {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    if (isState) {
      const current = await readJson(filePath, {});
      if (typeof value === 'function') value = value(current);
      // Settings writes may have read state before onboarding advanced.
      if (current.onboarding === 'complete' || (current.onboarding === 'local' && value.onboarding !== 'complete')) {
        value = { ...value, onboarding: current.onboarding };
      }
    }
    const target = isState ? `${filePath}.tmp` : filePath;
    await fs.writeFile(target, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
    if (isState) await fs.rename(target, filePath);
  };
  if (!isState) return write();
  const pending = stateWrite.then(write);
  stateWrite = pending.catch(() => {});
  return pending;
}

async function readOnboarding({ containers = [], remoteInstances = [] } = {}) {
  await stateWrite;
  const state = await readJson(stateFile(), {});
  if (state.onboarding === 'complete') return 'complete';
  const hasInstances = containers.some((item) => item?.containerId || item?.containerName)
    || remoteInstances.some((item) => normalizeRemoteInstanceForRead(item))
    || (Array.isArray(state.remoteInstances) && state.remoteInstances.some((item) => normalizeRemoteInstanceForRead(item)))
    || Object.keys(normalizeLocalInstanceNames(state.localInstanceNames)).length > 0
    || Object.keys(normalizeHostAccessSettings(state.hostAccess).instances).length > 0;
  if (hasInstances) return writeOnboarding('complete');
  const history = await readRuntimeIdentityCache();
  const hasHistory = Object.entries(history.entries).some(([key, value]) =>
    /^(local|remote):\S+$/.test(key) && value?.runtimeSource
  );
  if (hasHistory) return writeOnboarding('complete');
  return state.onboarding === 'local' || state.runtimeSetupResume?.pending === true ? 'local' : 'new';
}

async function writeOnboarding(onboarding) {
  if (!['local', 'complete'].includes(onboarding)) throw new Error('Invalid onboarding state');
  await writeJson(stateFile(), (state) => ({ ...state, onboarding, updatedAt: new Date().toISOString() }));
  return (await readJson(stateFile(), {})).onboarding;
}

async function readRetentionPolicy() {
  const state = await readJson(stateFile(), {});
  const keepCount = Number.isFinite(Number(state?.retentionPolicy?.keepCount))
    ? Number(state.retentionPolicy.keepCount)
    : 1;
  return { keepCount: Math.max(0, Math.min(20, Math.floor(keepCount))) };
}

async function writeRetentionPolicy(retentionPolicy) {
  const keepCount = Number.isFinite(Number(retentionPolicy?.keepCount))
    ? Number(retentionPolicy.keepCount)
    : 1;
  const policy = { keepCount: Math.max(0, Math.min(20, Math.floor(keepCount))) };
  const state = await readJson(stateFile(), {});
  await writeJson(stateFile(), { ...state, retentionPolicy: policy, updatedAt: new Date().toISOString() });
  return policy;
}

async function readInstallabilityCache() {
  const cache = await readJson(installabilityCacheFile(), { entries: {} });
  const entries = cache && typeof cache.entries === 'object' ? cache.entries : {};
  return { ...cache, entries };
}

async function writeInstallabilityCache(cache) {
  const payload = cache && typeof cache === 'object' ? cache : { entries: {} };
  const entries = payload && typeof payload.entries === 'object' ? payload.entries : {};
  await writeJson(installabilityCacheFile(), { ...payload, entries });
}

async function readRuntimeIdentityCache() {
  const cache = await readJson(runtimeIdentityCacheFile(), { entries: {} });
  const entries = cache && typeof cache.entries === 'object' && !Array.isArray(cache.entries) ? cache.entries : {};
  return { ...cache, entries };
}

async function writeRuntimeIdentityCache(cache) {
  const payload = cache && typeof cache === 'object' ? cache : { entries: {} };
  const entries = payload && typeof payload.entries === 'object' && !Array.isArray(payload.entries) ? payload.entries : {};
  await writeJson(runtimeIdentityCacheFile(), { ...payload, entries });
}

const DEFAULT_PORT_PREFERENCES = Object.freeze({
  ui: 8880,
  ssh: 55022
});

const DEFAULT_STORAGE_PREFERENCES = Object.freeze({
  mode: 'host_directory',
  hostRoot: '~/agent-zero',
  hostPathMode: 'per_instance',
  volumePrefix: 'a0-launcher'
});

const DEFAULT_A0_TAG_SETTINGS = Object.freeze({
  version: 1,
  enabled: false,
  instanceKey: '',
  defaultProfile: ''
});

const MAX_REMOTE_INSTANCES = 64;
const MAX_LOCAL_INSTANCE_NAMES = 256;
const MAX_LOCAL_INSTANCE_COLORS = 256;
const MAX_LOCAL_INSTANCE_ICONS = 256;
const MAX_LOCAL_INSTANCE_CREDENTIALS = 256;
const MAX_REMOTE_INSTANCE_CREDENTIALS = 256;
const LOCAL_CREDENTIALS_VERSION = 1;
const MAX_TOPOLOGY_NODES = 512;
const MAX_TOPOLOGY_EDGES = 512;
const TOPOLOGY_NODE_ROLES = Object.freeze(['peer', 'coordinator', 'worker', 'tool']);
const TOPOLOGY_NODE_ROLE_SET = new Set(TOPOLOGY_NODE_ROLES);

const INSTANCE_DEFAULT_SLOT_IDS = Object.freeze(['Main', 'Utility', 'Embedding']);
const DEFAULT_INSTANCE_PROVIDERS = Object.freeze({
  Main: 'openrouter',
  Utility: 'openrouter',
  Embedding: 'huggingface'
});

function normalizePort(value, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  const p = Math.floor(n);
  if (p <= 0 || p > 65535) return fallback;
  return p;
}

function isDistinctPorts(prefs) {
  const a = prefs.ui;
  const b = prefs.ssh;
  return a !== b;
}

function normalizePortPreferences(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    ui: normalizePort(source.ui, DEFAULT_PORT_PREFERENCES.ui),
    ssh: normalizePort(source.ssh, DEFAULT_PORT_PREFERENCES.ssh)
  };
}

function portPreferencesForWrite(value) {
  const prefs = normalizePortPreferences(value);
  if (isDistinctPorts(prefs)) return prefs;
  const error = new Error('Invalid port preferences');
  error.code = 'INVALID_PORT_PREFERENCES';
  throw error;
}

async function readPortPreferences() {
  const state = await readJson(stateFile(), {});
  const prefs = normalizePortPreferences(state?.portPreferences);

  if (!isDistinctPorts(prefs)) {
    return { ...DEFAULT_PORT_PREFERENCES };
  }
  return prefs;
}

async function writePortPreferences(portPreferences) {
  const prefs = portPreferencesForWrite(portPreferences);
  const state = await readJson(stateFile(), {});
  await writeJson(stateFile(), { ...state, portPreferences: prefs, updatedAt: new Date().toISOString() });
  return prefs;
}

function normalizePreferenceText(value, maxLength) {
  return String(value || '')
    .trim()
    .replace(/[^\x20-\x7E]/g, '')
    .slice(0, maxLength);
}

function normalizeStorageMode(value, fallback = DEFAULT_STORAGE_PREFERENCES.mode) {
  const mode = String(value || '').trim();
  if (mode === 'host_directory' || mode === 'named_volume') return mode;
  return fallback === 'named_volume' ? 'named_volume' : 'host_directory';
}

function normalizeHostRoot(value) {
  const text = normalizePreferenceText(value, 512);
  if (!text || /[\0\r\n]/.test(text)) return DEFAULT_STORAGE_PREFERENCES.hostRoot;
  return text;
}

function normalizeHostPathMode(value) {
  return String(value || '').trim() === 'exact' ? 'exact' : DEFAULT_STORAGE_PREFERENCES.hostPathMode;
}

function normalizeVolumePrefix(value) {
  const text = normalizePreferenceText(value, 120)
    .replace(/[^A-Za-z0-9_.-]+/g, '-')
    .replace(/^-+/, '')
    .replace(/-+$/, '');
  if (/^[A-Za-z0-9][A-Za-z0-9_.-]{0,119}$/.test(text)) return text;
  return DEFAULT_STORAGE_PREFERENCES.volumePrefix;
}

function normalizeStoragePreferences(value) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return {
    mode: normalizeStorageMode(input.mode),
    hostRoot: normalizeHostRoot(input.hostRoot),
    hostPathMode: normalizeHostPathMode(input.hostPathMode),
    volumePrefix: normalizeVolumePrefix(input.volumePrefix)
  };
}

async function readStoragePreferences() {
  const state = await readJson(stateFile(), {});
  return normalizeStoragePreferences(state?.storagePreferences);
}

async function writeStoragePreferences(storagePreferences) {
  const prefs = normalizeStoragePreferences(storagePreferences);
  const state = await readJson(stateFile(), {});
  await writeJson(stateFile(), { ...state, storagePreferences: prefs, updatedAt: new Date().toISOString() });
  return prefs;
}

function normalizeInstanceDefaults(value) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const sourceModels = input.models && typeof input.models === 'object' && !Array.isArray(input.models) ? input.models : {};
  const models = {};

  for (const id of INSTANCE_DEFAULT_SLOT_IDS) {
    const source = sourceModels[id] && typeof sourceModels[id] === 'object' && !Array.isArray(sourceModels[id])
      ? sourceModels[id]
      : {};
    models[id] = {
      provider: normalizePreferenceText(source.provider, 96) || DEFAULT_INSTANCE_PROVIDERS[id],
      model: normalizePreferenceText(source.model, 256),
      apiKey: normalizePreferenceText(source.apiKey, 4096)
    };
  }

  return { models };
}

async function readInstanceDefaults() {
  const state = await readJson(stateFile(), {});
  return normalizeInstanceDefaults(state?.instanceDefaults);
}

async function writeInstanceDefaults(instanceDefaults) {
  const defaults = normalizeInstanceDefaults(instanceDefaults);
  const state = await readJson(stateFile(), {});
  await writeJson(stateFile(), { ...state, instanceDefaults: defaults, updatedAt: new Date().toISOString() });
  return defaults;
}

function normalizeA0TagSettings(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const rawInstanceKey = normalizePreferenceText(source.instanceKey, 263);
  const separator = rawInstanceKey.indexOf(':');
  const kind = rawInstanceKey.slice(0, separator);
  const id = rawInstanceKey.slice(separator + 1);
  const instanceKey = separator > 0 && ['local', 'remote'].includes(kind)
    ? hostAccessInstanceKey(kind, id)
    : '';
  const rawProfile = normalizePreferenceText(source.defaultProfile, 64);
  return {
    version: 1,
    enabled: source.enabled === true,
    instanceKey: instanceKey === rawInstanceKey ? instanceKey : '',
    defaultProfile: /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(rawProfile) ? rawProfile : ''
  };
}

async function readA0TagSettings() {
  const state = await readJson(stateFile(), {});
  return normalizeA0TagSettings(state?.a0Tag);
}

// The Settings switch for reopening tabs at launch. On unless explicitly turned off.
async function readRestoreInstanceTabs() {
  const state = await readJson(stateFile(), {});
  return state?.restoreInstanceTabs !== false;
}

// While the switch is off no tab session is read or kept.
async function readInstanceTabSession() {
  const state = await readJson(stateFile(), {});
  return state?.restoreInstanceTabs === false ? [] : normalizeTabSession(state?.instanceTabSession);
}

async function writeInstanceTabSession(value) {
  if (!(await readRestoreInstanceTabs())) return [];
  let instanceTabSession = [];
  await writeJson(stateFile(), (state) => {
    instanceTabSession = state?.restoreInstanceTabs === false ? [] : normalizeTabSession(value);
    return { ...state, instanceTabSession, updatedAt: new Date().toISOString() };
  });
  return instanceTabSession;
}

async function readHostAccessSettings() {
  const state = await readJson(stateFile(), {});
  const settings = normalizeHostAccessSettings(state?.hostAccess);
  if (settings.installationId) return settings;
  settings.installationId = randomUUID();
  await writeJson(stateFile(), {
    ...state,
    hostAccess: settings,
    updatedAt: new Date().toISOString()
  });
  return settings;
}

function mergeHostAccessSettings(currentValue, value = {}) {
  const current = normalizeHostAccessSettings(currentValue);
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  return normalizeHostAccessSettings({
    ...current,
    onboardingComplete: typeof source.onboardingComplete === 'boolean'
      ? source.onboardingComplete
      : current.onboardingComplete,
    installationId: current.installationId || randomUUID(),
    defaults: Object.prototype.hasOwnProperty.call(source, 'defaults')
      ? normalizeHostAccessDefaults({
          ...current.defaults,
          ...source.defaults,
          scopes: {
            ...current.defaults.scopes,
            ...(source.defaults?.scopes || {})
          }
        })
      : current.defaults,
    instances: current.instances
  });
}

async function writeHostAccessSettings(value = {}) {
  const state = await readJson(stateFile(), {});
  const next = mergeHostAccessSettings(state?.hostAccess, value);
  await writeJson(stateFile(), {
    ...state,
    hostAccess: next,
    updatedAt: new Date().toISOString()
  });
  return next;
}

async function writeSettings(value = {}) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const state = await readJson(stateFile(), {});
  let portPreferences;
  let portPreferencesSaved = true;
  try {
    portPreferences = portPreferencesForWrite(source.portPreferences);
  } catch (error) {
    if (error?.code !== 'INVALID_PORT_PREFERENCES') throw error;
    portPreferences = normalizePortPreferences(state?.portPreferences);
    if (!isDistinctPorts(portPreferences)) portPreferences = { ...DEFAULT_PORT_PREFERENCES };
    portPreferencesSaved = false;
  }
  const storagePreferences = normalizeStoragePreferences(source.storagePreferences);
  const instanceDefaults = normalizeInstanceDefaults(source.instanceDefaults);
  const hostAccess = mergeHostAccessSettings(state?.hostAccess, source.hostAccess);
  const currentA0Tag = normalizeA0TagSettings(state?.a0Tag);
  const hasA0Tag = Object.prototype.hasOwnProperty.call(source, 'a0Tag');
  const candidateA0Tag = hasA0Tag ? normalizeA0TagSettings(source.a0Tag) : currentA0Tag;
  const a0TagSaved = !candidateA0Tag.enabled || Boolean(candidateA0Tag.instanceKey && candidateA0Tag.defaultProfile);
  const a0Tag = a0TagSaved ? candidateA0Tag : currentA0Tag;
  const restoreInstanceTabs = typeof source.restoreInstanceTabs === 'boolean'
    ? source.restoreInstanceTabs
    : state?.restoreInstanceTabs !== false;

  // Merged into the latest state so a tab session saved meanwhile is not reverted.
  await writeJson(stateFile(), (latest) => ({
    ...latest,
    ...(portPreferencesSaved ? { portPreferences } : {}),
    storagePreferences,
    instanceDefaults,
    hostAccess,
    ...(a0TagSaved ? { a0Tag } : {}),
    restoreInstanceTabs,
    ...(restoreInstanceTabs ? {} : { instanceTabSession: [] }),
    updatedAt: new Date().toISOString()
  }));
  return {
    portPreferences,
    storagePreferences,
    instanceDefaults,
    hostAccess,
    a0Tag,
    restoreInstanceTabs,
    saved: {
      portPreferences: portPreferencesSaved,
      storagePreferences: true,
      instanceDefaults: true,
      hostAccess: true,
      a0Tag: a0TagSaved,
      restoreInstanceTabs: true
    }
  };
}

async function writeInstanceHostAccess(kind, id, value = {}) {
  const key = hostAccessInstanceKey(kind, id);
  if (!key) {
    const error = new Error('Invalid Host access Instance');
    error.code = 'INVALID_HOST_ACCESS_INSTANCE';
    throw error;
  }
  const state = await readJson(stateFile(), {});
  const current = normalizeHostAccessSettings(state?.hostAccess);
  if (!current.installationId) current.installationId = randomUUID();
  const normalizedKind = kind === 'remote' ? 'remote' : 'local';
  const existing = current.instances[key] || {};
  current.instances[key] = normalizeHostAccessInstance({
    ...existing,
    ...(value && typeof value === 'object' ? value : {}),
    scopes: {
      ...(existing.scopes || {}),
      ...(value?.scopes || {})
    }
  }, {
    kind: normalizedKind,
    defaults: current.defaults
  });
  await writeJson(stateFile(), {
    ...state,
    hostAccess: current,
    updatedAt: new Date().toISOString()
  });
  return { key, ...current.instances[key] };
}

function normalizeRuntimeSetupResume(value) {
  if (!value || typeof value !== 'object' || value.pending !== true) return null;
  return {
    pending: true,
    reason: typeof value.reason === 'string' ? value.reason : '',
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : '',
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : ''
  };
}

function normalizeRuntimeEndpointPreference(value) {
  if (!value || typeof value !== 'object') return null;
  const id = typeof value.id === 'string' ? value.id.trim() : '';
  const dockerHost = typeof value.dockerHost === 'string' ? value.dockerHost.trim() : '';
  if (!id || !dockerHost) return null;
  return {
    id,
    dockerHost,
    label: typeof value.label === 'string' ? value.label.trim() : '',
    provider: typeof value.provider === 'string' ? value.provider.trim() : '',
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : ''
  };
}

async function readRuntimeEndpointPreference() {
  const state = await readJson(stateFile(), {});
  return normalizeRuntimeEndpointPreference(state?.runtimeEndpointPreference);
}

async function writeRuntimeEndpointPreference(runtimeEndpointPreference) {
  const input = runtimeEndpointPreference && typeof runtimeEndpointPreference === 'object' ? runtimeEndpointPreference : {};
  const id = typeof input.id === 'string' ? input.id.trim() : '';
  const dockerHost = typeof input.dockerHost === 'string' ? input.dockerHost.trim() : '';
  if (!id || !dockerHost) {
    const err = new Error('Invalid runtime endpoint');
    err.code = 'INVALID_RUNTIME_ENDPOINT';
    throw err;
  }
  const now = new Date().toISOString();
  const preference = {
    id,
    dockerHost,
    label: typeof input.label === 'string' ? input.label.trim() : '',
    provider: typeof input.provider === 'string' ? input.provider.trim() : '',
    updatedAt: now
  };
  const state = await readJson(stateFile(), {});
  await writeJson(stateFile(), { ...state, runtimeEndpointPreference: preference, updatedAt: now });
  return preference;
}

async function readRuntimeSetupResume() {
  const state = await readJson(stateFile(), {});
  return normalizeRuntimeSetupResume(state?.runtimeSetupResume);
}

async function writeRuntimeSetupResume(runtimeSetupResume) {
  const now = new Date().toISOString();
  const state = await readJson(stateFile(), {});
  const current = normalizeRuntimeSetupResume(state?.runtimeSetupResume);
  const reason = typeof runtimeSetupResume?.reason === 'string' ? runtimeSetupResume.reason : '';
  const marker = {
    pending: true,
    reason,
    createdAt: current?.createdAt || now,
    updatedAt: now
  };
  await writeJson(stateFile(), { ...state, runtimeSetupResume: marker, updatedAt: now });
  return marker;
}

async function clearRuntimeSetupResume() {
  const state = await readJson(stateFile(), {});
  if (!state || typeof state !== 'object' || !('runtimeSetupResume' in state)) return false;
  const next = { ...state };
  delete next.runtimeSetupResume;
  next.updatedAt = new Date().toISOString();
  await writeJson(stateFile(), next);
  return true;
}

function remoteInstanceError(message = 'Invalid remote instance') {
  const err = new Error(message);
  err.code = 'INVALID_REMOTE_INSTANCE';
  return err;
}

function normalizeRemoteInstanceId(value) {
  const v = String(value || '').trim();
  if (!v) return '';
  if (v.length > 96) return '';
  return /^[A-Za-z0-9_.:-]+$/.test(v) ? v : '';
}

function createRemoteInstanceId() {
  return `remote_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
}

function normalizeRemoteInstanceUrl(value) {
  let raw = String(value || '').trim();
  if (!raw) throw remoteInstanceError('Missing remote instance URL');
  if (raw.length > 2048) throw remoteInstanceError('Remote instance URL is too long');

  if (!/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(raw)) {
    raw = `http://${raw}`;
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw remoteInstanceError('Invalid remote instance URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw remoteInstanceError('Unsupported remote instance URL');
  }
  if (!parsed.hostname) throw remoteInstanceError('Invalid remote instance URL');
  if (parsed.username || parsed.password) throw remoteInstanceError('Invalid remote instance URL');

  return parsed.href;
}

function normalizeRemoteInstanceName(value, url) {
  const raw = String(value || '').trim();
  let fallback = 'Remote instance';
  try {
    const parsed = new URL(url);
    fallback = parsed.hostname || fallback;
  } catch {
    // ignore
  }

  const cleaned = raw
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 80);
  return cleaned || fallback;
}

function localInstanceNameError(message = 'Invalid instance name') {
  const err = new Error(message);
  err.code = 'INVALID_INSTANCE_NAME';
  return err;
}

function localInstanceCredentialError(message, code = 'INVALID_INSTANCE_CREDENTIALS') {
  const err = new Error(message);
  err.code = code;
  return err;
}

function normalizeLocalInstanceId(value) {
  const v = String(value || '').trim();
  if (!v || v.length > 128) return '';
  return /^[a-f0-9]+$/i.test(v) ? v : '';
}

function normalizeLocalInstanceName(value) {
  const cleaned = String(value || '')
    .trim()
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 80);
  if (!cleaned) throw localInstanceNameError('Instance name is required');
  return cleaned;
}

function normalizeCredentialText(value, maxLength, options = {}) {
  const cleaned = String(value || '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ');
  const trimmed = options?.trim === false ? cleaned : cleaned.trim();
  const normalized = options?.collapseWhitespace === false
    ? trimmed
    : trimmed.replace(/\s+/g, ' ');
  return normalized.slice(0, maxLength);
}

function normalizeEncryptedSecret(value) {
  const text = String(value || '').trim();
  if (!text || text.length > 32_768) return '';
  return /^[A-Za-z0-9+/=]+$/.test(text) ? text : '';
}

function normalizeLocalInstanceNames(value) {
  const out = {};
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  for (const [idRaw, nameRaw] of Object.entries(source)) {
    const id = normalizeLocalInstanceId(idRaw);
    if (!id) continue;
    try {
      const name = normalizeLocalInstanceName(nameRaw);
      out[id] = name;
    } catch {
      // Ignore stale invalid entries.
    }
    if (Object.keys(out).length >= MAX_LOCAL_INSTANCE_NAMES) break;
  }
  return out;
}

function normalizeLocalInstanceColors(value) {
  const out = {};
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  for (const [idRaw, colorRaw] of Object.entries(source)) {
    const id = normalizeLocalInstanceId(idRaw);
    const color = normalizeInstanceColor(colorRaw);
    if (!id || !color) continue;
    out[id] = color;
    if (Object.keys(out).length >= MAX_LOCAL_INSTANCE_COLORS) break;
  }
  return out;
}

function normalizeLocalInstanceIcons(value) {
  const out = {};
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  for (const [idRaw, iconRaw] of Object.entries(source)) {
    const id = normalizeLocalInstanceId(idRaw);
    const icon = normalizeInstanceIcon(iconRaw);
    if (!id || !icon) continue;
    out[id] = icon;
    if (Object.keys(out).length >= MAX_LOCAL_INSTANCE_ICONS) break;
  }
  return out;
}

function normalizeLocalInstanceCredentialRecord(value) {
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const username = normalizeCredentialText(source.username, 256);
  const encryptedPassword = normalizeEncryptedSecret(source.encryptedPassword);
  if (!username || !encryptedPassword) return null;
  return {
    version: LOCAL_CREDENTIALS_VERSION,
    username,
    encryptedPassword,
    updatedAt: typeof source.updatedAt === 'string' ? source.updatedAt : ''
  };
}

function normalizeLocalInstanceCredentials(value) {
  const out = {};
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  for (const [idRaw, recordRaw] of Object.entries(source)) {
    const id = normalizeLocalInstanceId(idRaw);
    const record = normalizeLocalInstanceCredentialRecord(recordRaw);
    if (!id || !record) continue;
    out[id] = record;
    if (Object.keys(out).length >= MAX_LOCAL_INSTANCE_CREDENTIALS) break;
  }
  return out;
}

function normalizeRemoteInstanceCredentials(value) {
  const out = {};
  const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  for (const [idRaw, recordRaw] of Object.entries(source)) {
    const id = normalizeRemoteInstanceId(idRaw);
    const record = normalizeLocalInstanceCredentialRecord(recordRaw);
    if (!id || !record) continue;
    out[id] = record;
    if (Object.keys(out).length >= MAX_REMOTE_INSTANCE_CREDENTIALS) break;
  }
  return out;
}

function localInstanceCredentialMetadata(containerId, record) {
  return {
    containerId,
    saved: !!record,
    username: record?.username || '',
    updatedAt: record?.updatedAt || ''
  };
}

function remoteInstanceCredentialMetadata(instanceId, record) {
  return {
    instanceId,
    saved: !!record,
    username: record?.username || '',
    updatedAt: record?.updatedAt || ''
  };
}

function requireSafeCredentialStorage() {
  if (!safeStorage || typeof safeStorage.encryptString !== 'function' || typeof safeStorage.decryptString !== 'function') {
    throw localInstanceCredentialError(
      'Secure credential storage is not available in this launcher runtime.',
      'CREDENTIAL_STORAGE_UNAVAILABLE'
    );
  }
  if (typeof safeStorage.isEncryptionAvailable === 'function' && !safeStorage.isEncryptionAvailable()) {
    throw localInstanceCredentialError(
      'Secure credential storage is not available on this system.',
      'CREDENTIAL_STORAGE_UNAVAILABLE'
    );
  }
  return safeStorage;
}

function encryptLocalInstancePassword(password) {
  const storage = requireSafeCredentialStorage();
  return storage.encryptString(password).toString('base64');
}

function decryptLocalInstancePassword(encryptedPassword) {
  const storage = requireSafeCredentialStorage();
  try {
    return storage.decryptString(Buffer.from(encryptedPassword, 'base64'));
  } catch {
    throw localInstanceCredentialError(
      'Saved credentials could not be read. Clear and save them again.',
      'CREDENTIALS_UNREADABLE'
    );
  }
}

function assertLocalInstanceCredentialStorageAvailable() {
  requireSafeCredentialStorage();
  return { available: true };
}

async function readLocalInstanceNames() {
  const state = await readJson(stateFile(), {});
  return normalizeLocalInstanceNames(state?.localInstanceNames);
}

async function readLocalInstanceColors() {
  const state = await readJson(stateFile(), {});
  return normalizeLocalInstanceColors(state?.localInstanceColors);
}

async function readLocalInstanceIcons() {
  const state = await readJson(stateFile(), {});
  return normalizeLocalInstanceIcons(state?.localInstanceIcons);
}

async function readLocalInstanceCredentialsMetadata() {
  const state = await readJson(stateFile(), {});
  const current = normalizeLocalInstanceCredentials(state?.localInstanceCredentials);
  return Object.fromEntries(
    Object.entries(current).map(([containerId, record]) => [containerId, localInstanceCredentialMetadata(containerId, record)])
  );
}

async function readLocalInstanceCredentials(containerId) {
  const id = normalizeLocalInstanceId(containerId);
  if (!id) throw localInstanceCredentialError('Invalid instance');
  const state = await readJson(stateFile(), {});
  const current = normalizeLocalInstanceCredentials(state?.localInstanceCredentials);
  const record = current[id] || null;
  if (!record) return null;
  return {
    containerId: id,
    username: record.username,
    password: decryptLocalInstancePassword(record.encryptedPassword),
    updatedAt: record.updatedAt || ''
  };
}

async function readRemoteInstanceCredentialsMetadata() {
  const state = await readJson(stateFile(), {});
  const current = normalizeRemoteInstanceCredentials(state?.remoteInstanceCredentials);
  return Object.fromEntries(
    Object.entries(current).map(([instanceId, record]) => [instanceId, remoteInstanceCredentialMetadata(instanceId, record)])
  );
}

async function readRemoteInstanceCredentials(instanceId) {
  const id = normalizeRemoteInstanceId(instanceId);
  if (!id) throw localInstanceCredentialError('Invalid remote instance');
  const state = await readJson(stateFile(), {});
  const current = normalizeRemoteInstanceCredentials(state?.remoteInstanceCredentials);
  const record = current[id] || null;
  if (!record) return null;
  return {
    instanceId: id,
    username: record.username,
    password: decryptLocalInstancePassword(record.encryptedPassword),
    updatedAt: record.updatedAt || ''
  };
}

async function writeLocalInstanceName(containerId, name) {
  const id = normalizeLocalInstanceId(containerId);
  if (!id) throw localInstanceNameError('Invalid instance');
  const displayName = normalizeLocalInstanceName(name);
  const state = await readJson(stateFile(), {});
  const current = normalizeLocalInstanceNames(state?.localInstanceNames);
  current[id] = displayName;
  await writeJson(stateFile(), { ...state, localInstanceNames: current, updatedAt: new Date().toISOString() });
  return { containerId: id, name: displayName };
}

async function deleteLocalInstanceName(containerId) {
  const id = normalizeLocalInstanceId(containerId);
  if (!id) return false;
  const state = await readJson(stateFile(), {});
  const current = normalizeLocalInstanceNames(state?.localInstanceNames);
  if (!Object.prototype.hasOwnProperty.call(current, id)) return false;
  delete current[id];
  await writeJson(stateFile(), { ...state, localInstanceNames: current, updatedAt: new Date().toISOString() });
  return true;
}

async function writeLocalInstanceAppearance(containerId, appearance = {}) {
  const id = normalizeLocalInstanceId(containerId);
  if (!id) throw localInstanceNameError('Invalid instance');
  const state = await readJson(stateFile(), {});
  const colors = normalizeLocalInstanceColors(state?.localInstanceColors);
  const icons = normalizeLocalInstanceIcons(state?.localInstanceIcons);
  if (Object.prototype.hasOwnProperty.call(appearance, 'color')) {
    const color = normalizeInstanceColor(appearance.color);
    if (color) colors[id] = color;
    else delete colors[id];
  }
  if (Object.prototype.hasOwnProperty.call(appearance, 'icon')) {
    const icon = normalizeInstanceIcon(appearance.icon);
    if (icon) icons[id] = icon;
    else delete icons[id];
  }
  await writeJson(stateFile(), {
    ...state,
    localInstanceColors: colors,
    localInstanceIcons: icons,
    updatedAt: new Date().toISOString()
  });
  return { containerId: id, color: colors[id] || '', icon: icons[id] || '' };
}

async function deleteLocalInstanceAppearance(containerId) {
  const id = normalizeLocalInstanceId(containerId);
  if (!id) return false;
  const state = await readJson(stateFile(), {});
  const colors = normalizeLocalInstanceColors(state?.localInstanceColors);
  const icons = normalizeLocalInstanceIcons(state?.localInstanceIcons);
  if (!Object.prototype.hasOwnProperty.call(colors, id) && !Object.prototype.hasOwnProperty.call(icons, id)) return false;
  delete colors[id];
  delete icons[id];
  await writeJson(stateFile(), {
    ...state,
    localInstanceColors: colors,
    localInstanceIcons: icons,
    updatedAt: new Date().toISOString()
  });
  return true;
}

async function writeLocalInstanceCredentials(containerId, credentials = {}) {
  const id = normalizeLocalInstanceId(containerId);
  if (!id) throw localInstanceCredentialError('Invalid instance');
  const username = normalizeCredentialText(credentials?.username, 256);
  const password = normalizeCredentialText(credentials?.password, 4096, { collapseWhitespace: false, trim: false });
  if (!username || !password) {
    throw localInstanceCredentialError('Username and password are required.');
  }

  const record = {
    version: LOCAL_CREDENTIALS_VERSION,
    username,
    encryptedPassword: encryptLocalInstancePassword(password),
    updatedAt: new Date().toISOString()
  };
  const state = await readJson(stateFile(), {});
  const current = normalizeLocalInstanceCredentials(state?.localInstanceCredentials);
  current[id] = record;
  await writeJson(stateFile(), { ...state, localInstanceCredentials: current, updatedAt: new Date().toISOString() });
  return localInstanceCredentialMetadata(id, record);
}

async function deleteLocalInstanceCredentials(containerId) {
  const id = normalizeLocalInstanceId(containerId);
  if (!id) return false;
  const state = await readJson(stateFile(), {});
  const current = normalizeLocalInstanceCredentials(state?.localInstanceCredentials);
  if (!Object.prototype.hasOwnProperty.call(current, id)) return false;
  delete current[id];
  await writeJson(stateFile(), { ...state, localInstanceCredentials: current, updatedAt: new Date().toISOString() });
  return true;
}

async function writeRemoteInstanceCredentials(instanceId, credentials = {}) {
  const id = normalizeRemoteInstanceId(instanceId);
  if (!id) throw localInstanceCredentialError('Invalid remote instance');
  const username = normalizeCredentialText(credentials?.username, 256);
  const password = normalizeCredentialText(credentials?.password, 4096, { collapseWhitespace: false, trim: false });
  if (!username || !password) {
    throw localInstanceCredentialError('Username and password are required.');
  }

  const record = {
    version: LOCAL_CREDENTIALS_VERSION,
    username,
    encryptedPassword: encryptLocalInstancePassword(password),
    updatedAt: new Date().toISOString()
  };
  const state = await readJson(stateFile(), {});
  const current = normalizeRemoteInstanceCredentials(state?.remoteInstanceCredentials);
  current[id] = record;
  await writeJson(stateFile(), { ...state, remoteInstanceCredentials: current, updatedAt: new Date().toISOString() });
  return remoteInstanceCredentialMetadata(id, record);
}

async function deleteRemoteInstanceCredentials(instanceId) {
  const id = normalizeRemoteInstanceId(instanceId);
  if (!id) return false;
  const state = await readJson(stateFile(), {});
  const current = normalizeRemoteInstanceCredentials(state?.remoteInstanceCredentials);
  if (!Object.prototype.hasOwnProperty.call(current, id)) return false;
  delete current[id];
  await writeJson(stateFile(), { ...state, remoteInstanceCredentials: current, updatedAt: new Date().toISOString() });
  return true;
}

function normalizeRemoteInstance(value, existing = null, options = {}) {
  const input = value && typeof value === 'object' ? value : {};
  const url = normalizeRemoteInstanceUrl(input.url);
  const existingId = normalizeRemoteInstanceId(existing?.id);
  const inputId = normalizeRemoteInstanceId(input.id);
  const id = existingId || inputId || createRemoteInstanceId();
  const createdAt = typeof existing?.createdAt === 'string' ? existing.createdAt : new Date().toISOString();
  const shouldTouch = options?.touch !== false;
  const updatedAt = shouldTouch
    ? new Date().toISOString()
    : (typeof existing?.updatedAt === 'string' ? existing.updatedAt : createdAt);
  const hasColorInput = Object.prototype.hasOwnProperty.call(input, 'color');
  const color = normalizeInstanceColor(hasColorInput ? input.color : existing?.color);
  const hasIconInput = Object.prototype.hasOwnProperty.call(input, 'icon');
  const icon = normalizeInstanceIcon(hasIconInput ? input.icon : existing?.icon);
  const hasCertificateTrustInput = Object.prototype.hasOwnProperty.call(input, 'allowUntrustedCertificate');
  const allowUntrustedCertificate = (hasCertificateTrustInput
    ? input.allowUntrustedCertificate
    : existing?.allowUntrustedCertificate) === true;

  const out = {
    id,
    name: normalizeRemoteInstanceName(input.name ?? existing?.name, url),
    url,
    createdAt,
    updatedAt
  };
  if (color) out.color = color;
  if (icon) out.icon = icon;
  if (allowUntrustedCertificate) out.allowUntrustedCertificate = true;
  return out;
}

function normalizeRemoteInstanceForRead(value) {
  try {
    return normalizeRemoteInstance(value, value, { touch: false });
  } catch {
    return null;
  }
}

async function readRemoteInstances() {
  const state = await readJson(stateFile(), {});
  const raw = Array.isArray(state?.remoteInstances) ? state.remoteInstances : [];
  return raw
    .map((item) => normalizeRemoteInstanceForRead(item))
    .filter(Boolean)
    .slice(0, MAX_REMOTE_INSTANCES);
}

async function writeRemoteInstance(remoteInstance) {
  const state = await readJson(stateFile(), {});
  const current = Array.isArray(state?.remoteInstances) ? state.remoteInstances : [];
  const list = current.map((item) => normalizeRemoteInstanceForRead(item)).filter(Boolean).slice(0, MAX_REMOTE_INSTANCES);
  const input = remoteInstance && typeof remoteInstance === 'object' ? remoteInstance : {};
  const requestedId = normalizeRemoteInstanceId(input.id);
  const normalizedUrl = normalizeRemoteInstanceUrl(input.url);
  let existingIndex = requestedId ? list.findIndex((item) => item.id === requestedId) : -1;
  if (existingIndex < 0) existingIndex = list.findIndex((item) => item.url === normalizedUrl);
  if (list.some((item, index) => index !== existingIndex && item.url === normalizedUrl)) {
    throw remoteInstanceError('Another remote Instance already uses this URL');
  }

  const existing = existingIndex >= 0 ? list[existingIndex] : null;
  const next = normalizeRemoteInstance({ ...input, url: normalizedUrl }, existing);

  if (existingIndex >= 0) {
    list[existingIndex] = next;
  } else {
    if (list.length >= MAX_REMOTE_INSTANCES) {
      throw remoteInstanceError('Too many remote instances');
    }
    list.push(next);
  }

  await writeJson(stateFile(), { ...state, onboarding: 'complete', remoteInstances: list, updatedAt: new Date().toISOString() });
  return next;
}

async function deleteRemoteInstance(id) {
  const cleanId = normalizeRemoteInstanceId(id);
  if (!cleanId) throw remoteInstanceError('Invalid remote instance');

  const state = await readJson(stateFile(), {});
  const list = Array.isArray(state?.remoteInstances)
    ? state.remoteInstances.map((item) => normalizeRemoteInstanceForRead(item)).filter(Boolean)
    : [];
  const next = list.filter((item) => item.id !== cleanId);

  if (next.length === list.length) {
    const err = new Error('Remote instance not found');
    err.code = 'INSTANCE_NOT_FOUND';
    throw err;
  }

  const topology = removeTopologyNodeRefsFromValue(state?.topology, [`remote:${cleanId}`]);
  const remoteInstanceCredentials = normalizeRemoteInstanceCredentials(state?.remoteInstanceCredentials);
  delete remoteInstanceCredentials[cleanId];
  await writeJson(stateFile(), { ...state, remoteInstances: next, remoteInstanceCredentials, topology, updatedAt: new Date().toISOString() });
  return { deleted: true };
}

function topologyError(message = 'Invalid topology') {
  const err = new Error(message);
  err.code = 'INVALID_TOPOLOGY';
  return err;
}

function normalizeTopologyIdText(value, maxLength = 160) {
  return String(value || '')
    .trim()
    .replace(/[^\x20-\x7E]/g, '')
    .slice(0, maxLength);
}

function normalizeTopologyNodeId(value) {
  const raw = normalizeTopologyIdText(value, 180);
  const index = raw.indexOf(':');
  if (index <= 0) return '';
  const kind = raw.slice(0, index);
  const id = raw.slice(index + 1);
  if (kind === 'local') {
    const localId = normalizeLocalInstanceId(id);
    return localId ? `local:${localId}` : '';
  }
  if (kind === 'remote') {
    const remoteId = normalizeRemoteInstanceId(id);
    return remoteId ? `remote:${remoteId}` : '';
  }
  return '';
}

function normalizeTopologyEdgeId(value) {
  const id = normalizeTopologyIdText(value, 120);
  if (!id || !/^[A-Za-z0-9_.:-]+$/.test(id)) return '';
  return id;
}

function createTopologyEdgeId() {
  return `edge_${Date.now()}_${Math.random().toString(16).slice(2, 10)}`;
}

function normalizeTopologyLabel(value, fallback = '') {
  const label = normalizeTopologyIdText(value, 80).replace(/\s+/g, ' ');
  return label || fallback;
}

function normalizeTopologyNodeRole(value) {
  const role = normalizeTopologyIdText(value, 40).toLowerCase();
  return TOPOLOGY_NODE_ROLE_SET.has(role) ? role : 'peer';
}

function normalizeTopologyCoordinate(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return null;
  return Math.max(-100000, Math.min(100000, Math.round(number)));
}

function normalizeTopologyPosition(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const x = normalizeTopologyCoordinate(value.x);
  const y = normalizeTopologyCoordinate(value.y);
  if (x === null || y === null) return null;
  return { x, y };
}

function topologyNodeKind(nodeId) {
  return String(nodeId || '').startsWith('local:') ? 'local'
    : String(nodeId || '').startsWith('remote:') ? 'remote'
      : '';
}

function normalizeTopologyEdgeMode(mode, source, target) {
  const requested = normalizeTopologyIdText(mode, 40).toLowerCase();
  const bothLocal = topologyNodeKind(source) === 'local' && topologyNodeKind(target) === 'local';
  if (requested === 'local_network' && bothLocal) return 'local_network';
  if (requested === 'metadata') return 'metadata';
  return bothLocal ? 'local_network' : 'metadata';
}

function normalizeTopologyConnection(value, source, target) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  if (!input) return null;

  const networkName = normalizeTopologyIdText(input.networkName, 120);
  if (!networkName) return null;

  const aliasesIn = input.aliases && typeof input.aliases === 'object' && !Array.isArray(input.aliases)
    ? input.aliases
    : {};
  const aliases = {};
  for (const nodeId of [source, target]) {
    const alias = normalizeTopologyIdText(aliasesIn[nodeId], 120)
      .toLowerCase()
      .replace(/[^a-z0-9_.-]+/g, '-')
      .replace(/^-+/, '')
      .replace(/-+$/, '');
    if (alias) aliases[nodeId] = alias;
  }

  const connection = { networkName };
  const networkId = normalizeTopologyIdText(input.networkId, 180);
  if (networkId) connection.networkId = networkId;
  if (Object.keys(aliases).length) connection.aliases = aliases;
  if (Array.isArray(input.hints)) {
    const hints = [];
    for (const hintIn of input.hints) {
      const hint = hintIn && typeof hintIn === 'object' && !Array.isArray(hintIn) ? hintIn : {};
      const nodeId = normalizeTopologyNodeId(hint.nodeId);
      const alias = normalizeTopologyIdText(hint.alias, 120)
        .toLowerCase()
        .replace(/[^a-z0-9_.-]+/g, '-')
        .replace(/^-+/, '')
        .replace(/-+$/, '');
      if (!nodeId || !alias) continue;
      const out = { nodeId, alias };
      const internalUrl = normalizeTopologyIdText(hint.internalUrl, 240);
      const a2aEndpoint = normalizeTopologyIdText(hint.a2aEndpoint, 240);
      if (/^https?:\/\/[A-Za-z0-9_.-]+(?::[0-9]{1,5})?\//.test(internalUrl)) out.internalUrl = internalUrl;
      if (/^https?:\/\/[A-Za-z0-9_.-]+(?::[0-9]{1,5})?\//.test(a2aEndpoint)) out.a2aEndpoint = a2aEndpoint;
      hints.push(out);
      if (hints.length >= 8) break;
    }
    if (hints.length) connection.hints = hints;
  }
  if (typeof input.connectedAt === 'string') connection.connectedAt = input.connectedAt;
  return connection;
}

function normalizeTopologyNode(value) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const id = normalizeTopologyNodeId(input.id);
  if (!id) return null;

  const node = {
    id,
    role: normalizeTopologyNodeRole(input.role)
  };

  const position = normalizeTopologyPosition(input.position);
  if (position) node.position = position;
  const label = normalizeTopologyLabel(input.label);
  if (label) node.label = label;
  return node;
}

function normalizeTopologyEdge(value, options = {}) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const source = normalizeTopologyNodeId(input.source);
  const target = normalizeTopologyNodeId(input.target);
  if (!source || !target || source === target) return null;

  const id = normalizeTopologyEdgeId(input.id) || (options.createIds === true ? createTopologyEdgeId() : '');
  if (!id) return null;

  const mode = normalizeTopologyEdgeMode(input.mode, source, target);
  const edge = {
    id,
    source,
    target,
    mode,
    label: normalizeTopologyLabel(input.label, mode === 'local_network' ? 'Local link' : 'Reference link')
  };

  const connection = mode === 'local_network'
    ? normalizeTopologyConnection(input.connection, source, target)
    : null;
  if (connection) edge.connection = connection;
  if (typeof input.createdAt === 'string') edge.createdAt = input.createdAt;
  if (typeof input.updatedAt === 'string') edge.updatedAt = input.updatedAt;
  return edge;
}

function normalizeTopology(value, options = {}) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const nodes = [];
  const seenNodes = new Set();
  for (const rawNode of Array.isArray(input.nodes) ? input.nodes : []) {
    const node = normalizeTopologyNode(rawNode);
    if (!node || seenNodes.has(node.id)) continue;
    seenNodes.add(node.id);
    nodes.push(node);
    if (nodes.length >= MAX_TOPOLOGY_NODES) break;
  }

  const edges = [];
  const seenEdges = new Set();
  for (const rawEdge of Array.isArray(input.edges) ? input.edges : []) {
    const edge = normalizeTopologyEdge(rawEdge, options);
    if (!edge || seenEdges.has(edge.id)) continue;
    seenEdges.add(edge.id);
    edges.push(edge);
    if (edges.length >= MAX_TOPOLOGY_EDGES) break;
  }

  return { version: 1, nodes, edges };
}

function removeTopologyNodeRefsFromValue(topology, nodeIds) {
  const remove = new Set((Array.isArray(nodeIds) ? nodeIds : [])
    .map((id) => normalizeTopologyNodeId(id))
    .filter(Boolean));
  const current = normalizeTopology(topology);
  if (!remove.size) return current;
  return {
    version: 1,
    nodes: current.nodes.filter((node) => !remove.has(node.id)),
    edges: current.edges.filter((edge) => !remove.has(edge.source) && !remove.has(edge.target))
  };
}

async function readTopology() {
  const state = await readJson(stateFile(), {});
  return normalizeTopology(state?.topology);
}

async function writeTopology(topology) {
  const normalized = normalizeTopology(topology, { createIds: true });
  const state = await readJson(stateFile(), {});
  await writeJson(stateFile(), { ...state, topology: normalized, updatedAt: new Date().toISOString() });
  return normalized;
}

async function deleteTopologyNodeRefs(nodeIds) {
  const state = await readJson(stateFile(), {});
  const before = normalizeTopology(state?.topology);
  const after = removeTopologyNodeRefsFromValue(before, nodeIds);
  if (JSON.stringify(before) === JSON.stringify(after)) return after;
  await writeJson(stateFile(), { ...state, topology: after, updatedAt: new Date().toISOString() });
  return after;
}

module.exports = {
  readOnboarding,
  writeOnboarding,
  // Paths (shared by other modules)
  baseDir,
  cacheDir,
  stateFile,
  releasesCacheFile,
  installabilityCacheFile,
  runtimeIdentityCacheFile,

  // JSON helpers
  readJson,
  writeJson,

  // Retention policy
  readRetentionPolicy,
  writeRetentionPolicy,

  // Port preferences
  readPortPreferences,
  writePortPreferences,

  // Workspace storage preferences
  DEFAULT_STORAGE_PREFERENCES,
  normalizeStoragePreferences,
  readStoragePreferences,
  writeStoragePreferences,

  // A0 Tag
  DEFAULT_A0_TAG_SETTINGS,
  normalizeA0TagSettings,
  readA0TagSettings,

  // Open Instance tabs
  readRestoreInstanceTabs,
  readInstanceTabSession,
  writeInstanceTabSession,

  // Instance defaults
  readInstanceDefaults,
  writeInstanceDefaults,

  // Launcher host access
  readHostAccessSettings,
  writeHostAccessSettings,
  writeSettings,
  writeInstanceHostAccess,

  // Remote instances
  readRemoteInstances,
  writeRemoteInstance,
  deleteRemoteInstance,

  // Instance topology metadata
  readTopology,
  writeTopology,
  deleteTopologyNodeRefs,
  normalizeTopology,
  normalizeTopologyNodeId,
  normalizeTopologyEdgeId,
  createTopologyEdgeId,

  // Local instance display names
  readLocalInstanceNames,
  writeLocalInstanceName,
  deleteLocalInstanceName,
  readLocalInstanceColors,
  readLocalInstanceIcons,
  writeLocalInstanceAppearance,
  deleteLocalInstanceAppearance,
  readLocalInstanceCredentialsMetadata,
  readLocalInstanceCredentials,
  writeLocalInstanceCredentials,
  deleteLocalInstanceCredentials,
  readRemoteInstanceCredentialsMetadata,
  readRemoteInstanceCredentials,
  writeRemoteInstanceCredentials,
  deleteRemoteInstanceCredentials,
  assertLocalInstanceCredentialStorageAvailable,

  // Runtime setup resume
  readRuntimeSetupResume,
  writeRuntimeSetupResume,
  clearRuntimeSetupResume,
  readRuntimeEndpointPreference,
  writeRuntimeEndpointPreference,

  // Installability cache
  readInstallabilityCache,
  writeInstallabilityCache,
  readRuntimeIdentityCache,
  writeRuntimeIdentityCache,

  _test: {
    normalizeTopology,
    normalizeTopologyNodeId,
    normalizeTopologyEdgeId,
    removeTopologyNodeRefsFromValue
  }
};
