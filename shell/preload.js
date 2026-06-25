const { contextBridge, ipcRenderer } = require('electron');

// Store listener references for cleanup
let statusListener = null;
let errorListener = null;
let launcherUpdateListener = null;
let launcherUpdateStatusListener = null;
let launcherOpeningAppListener = null;

contextBridge.exposeInMainWorld('electronAPI', {
  onStatusUpdate: (callback) => {
    // Remove existing listener before adding new one
    if (statusListener) {
      ipcRenderer.removeListener('update-status', statusListener);
    }
    statusListener = (_event, message) => callback(message);
    ipcRenderer.on('update-status', statusListener);
  },
  onError: (callback) => {
    // Remove existing listener before adding new one
    if (errorListener) {
      ipcRenderer.removeListener('update-error', errorListener);
    }
    errorListener = (_event, message) => callback(message);
    ipcRenderer.on('update-error', errorListener);
  },
  removeAllListeners: () => {
    if (statusListener) {
      ipcRenderer.removeListener('update-status', statusListener);
      statusListener = null;
    }
    if (errorListener) {
      ipcRenderer.removeListener('update-error', errorListener);
      errorListener = null;
    }
    if (launcherUpdateListener) {
      ipcRenderer.removeListener('launcher-update-available', launcherUpdateListener);
      launcherUpdateListener = null;
    }
    if (launcherUpdateStatusListener) {
      ipcRenderer.removeListener('launcher-update-status', launcherUpdateStatusListener);
      launcherUpdateStatusListener = null;
    }
    if (launcherOpeningAppListener) {
      ipcRenderer.removeListener('launcher-opening-app', launcherOpeningAppListener);
      launcherOpeningAppListener = null;
    }
  },
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  getContentVersion: () => ipcRenderer.invoke('get-content-version'),
  getShellIconDataUrl: () => ipcRenderer.invoke('get-shell-icon-data-url'),
  onLauncherUpdateAvailable: (callback) => {
    if (launcherUpdateListener) {
      ipcRenderer.removeListener('launcher-update-available', launcherUpdateListener);
    }
    launcherUpdateListener = (_event, info) => callback(info);
    ipcRenderer.on('launcher-update-available', launcherUpdateListener);
  },
  onLauncherUpdateStatus: (callback) => {
    if (launcherUpdateStatusListener) {
      ipcRenderer.removeListener('launcher-update-status', launcherUpdateStatusListener);
    }
    launcherUpdateStatusListener = (_event, info) => callback(info);
    ipcRenderer.on('launcher-update-status', launcherUpdateStatusListener);
  },
  onLauncherOpeningApp: (callback) => {
    if (launcherOpeningAppListener) {
      ipcRenderer.removeListener('launcher-opening-app', launcherOpeningAppListener);
    }
    launcherOpeningAppListener = (_event) => callback();
    ipcRenderer.on('launcher-opening-app', launcherOpeningAppListener);
  },
  checkLauncherUpdate: () => ipcRenderer.invoke('check-launcher-update'),
  beginLauncherUpdate: () => ipcRenderer.invoke('begin-launcher-update'),
  downloadLauncherUpdate: () => ipcRenderer.invoke('download-launcher-update'),
  installLauncherUpdate: () => ipcRenderer.invoke('install-launcher-update'),
  debugLauncherReinstall: (version = '') => ipcRenderer.invoke('launcher-debug-reinstall', { version }),
  continueAfterLauncherUpdate: () => ipcRenderer.invoke('continue-after-launcher-update')
});

ipcRenderer.on('launcher-update-status', (_event, payload) => {
  window.dispatchEvent(new CustomEvent('launcher-update-status', {
    detail: payload
  }));
});

const launcherUpdaterDebugAPI = {
  platform: process.platform,
  arch: process.arch,
  checkForUpdates: () => ipcRenderer.invoke('check-launcher-update'),
  downloadUpdate: () => ipcRenderer.invoke('download-launcher-update'),
  installUpdate: () => ipcRenderer.invoke('install-launcher-update'),
  debugReinstall: (version = '') => ipcRenderer.invoke('launcher-debug-reinstall', { version })
};

contextBridge.exposeInMainWorld('space', launcherUpdaterDebugAPI);
contextBridge.exposeInMainWorld('launcherUpdater', launcherUpdaterDebugAPI);

contextBridge.exposeInMainWorld('dockerManagerAPI', {
  getState: () => ipcRenderer.invoke('docker-manager:getState'),
  refresh: (options = {}) => {
    const opts = options && typeof options === 'object' ? options : {};
    return ipcRenderer.invoke('docker-manager:refresh', {
      forceRefresh: opts.forceRefresh !== false,
      recheckRuntime: opts.recheckRuntime === true
    });
  },
  installOrSync: (tag, options) => {
    const opts = options && typeof options === 'object' ? options : {};
    return ipcRenderer.invoke('docker-manager:install', {
      tag,
      operationType: typeof opts.operationType === 'string' ? opts.operationType : '',
      presentation: typeof opts.presentation === 'string' ? opts.presentation : ''
    });
  },
  removeInstalledImage: (tag) => ipcRenderer.invoke('docker-manager:removeInstalledImage', { tag }),
  startActive: () => ipcRenderer.invoke('docker-manager:startActive'),
  startLocalInstance: (containerId) => ipcRenderer.invoke('docker-manager:startLocalInstance', { containerId }),
  restartLocalInstance: (containerId) => ipcRenderer.invoke('docker-manager:restartLocalInstance', { containerId }),
  cloneLocalInstance: (containerId, options) => {
    const opts = options && typeof options === 'object' ? options : {};
    const hasWorkspaceCategories = Object.prototype.hasOwnProperty.call(opts, 'workspaceCategories');
    return ipcRenderer.invoke('docker-manager:cloneLocalInstance', {
      containerId,
      workspaceCategories: hasWorkspaceCategories && (
        Array.isArray(opts.workspaceCategories) ||
        (opts.workspaceCategories && typeof opts.workspaceCategories === 'object')
      )
        ? opts.workspaceCategories
        : null
    });
  },
  openLocalInstanceStorageFolder: (containerId) =>
    ipcRenderer.invoke('docker-manager:openLocalInstanceStorageFolder', { containerId }),
  backupLocalInstance: (containerId) =>
    ipcRenderer.invoke('docker-manager:backupLocalInstance', { containerId }),
  restoreLocalInstance: (containerId) =>
    ipcRenderer.invoke('docker-manager:restoreLocalInstance', { containerId }),
  migrateLocalInstanceStorage: (containerId, options) => {
    const opts = options && typeof options === 'object' ? options : {};
    return ipcRenderer.invoke('docker-manager:migrateLocalInstanceStorage', {
      containerId,
      storageMode: typeof opts.storageMode === 'string' ? opts.storageMode : '',
      hostRoot: typeof opts.hostRoot === 'string' ? opts.hostRoot : '',
      hostPathMode: typeof opts.hostPathMode === 'string' ? opts.hostPathMode : '',
      volumeName: typeof opts.volumeName === 'string' ? opts.volumeName : ''
    });
  },
  stopActive: () => ipcRenderer.invoke('docker-manager:stopActive'),
  stopLocalInstance: (containerId) => ipcRenderer.invoke('docker-manager:stopLocalInstance', { containerId }),
  setRetentionPolicy: (keepCount) => ipcRenderer.invoke('docker-manager:setRetentionPolicy', { keepCount }),
  setPortPreferences: (prefs) => {
    const p = prefs && typeof prefs === 'object' ? prefs : {};
    return ipcRenderer.invoke('docker-manager:setPortPreferences', { ui: p.ui, ssh: p.ssh });
  },
  setStoragePreferences: (prefs) => {
    const p = prefs && typeof prefs === 'object' ? prefs : {};
    return ipcRenderer.invoke('docker-manager:setStoragePreferences', {
      mode: typeof p.mode === 'string' ? p.mode : '',
      hostRoot: typeof p.hostRoot === 'string' ? p.hostRoot : '',
      hostPathMode: typeof p.hostPathMode === 'string' ? p.hostPathMode : '',
      volumePrefix: typeof p.volumePrefix === 'string' ? p.volumePrefix : ''
    });
  },
  setInstanceDefaults: (defaults) => {
    const d = defaults && typeof defaults === 'object' ? defaults : {};
    return ipcRenderer.invoke('docker-manager:setInstanceDefaults', {
      models: d.models && typeof d.models === 'object' ? d.models : {}
    });
  },
  setHostAccessSettings: (settings) => {
    const value = settings && typeof settings === 'object' ? settings : {};
    return ipcRenderer.invoke('docker-manager:setHostAccessSettings', {
      onboardingComplete: value.onboardingComplete === true,
      defaults: value.defaults && typeof value.defaults === 'object' ? value.defaults : {}
    });
  },
  saveSettings: (settings) => {
    const value = settings && typeof settings === 'object' ? settings : {};
    const ports = value.portPreferences && typeof value.portPreferences === 'object' ? value.portPreferences : {};
    const storage = value.storagePreferences && typeof value.storagePreferences === 'object' ? value.storagePreferences : {};
    const defaults = value.instanceDefaults && typeof value.instanceDefaults === 'object' ? value.instanceDefaults : {};
    const hostAccess = value.hostAccess && typeof value.hostAccess === 'object' ? value.hostAccess : {};
    const a0Tag = value.a0Tag && typeof value.a0Tag === 'object' ? value.a0Tag : {};
    return ipcRenderer.invoke('docker-manager:setSettings', {
      portPreferences: { ui: ports.ui, ssh: ports.ssh },
      storagePreferences: {
        mode: typeof storage.mode === 'string' ? storage.mode : '',
        hostRoot: typeof storage.hostRoot === 'string' ? storage.hostRoot : '',
        hostPathMode: typeof storage.hostPathMode === 'string' ? storage.hostPathMode : '',
        volumePrefix: typeof storage.volumePrefix === 'string' ? storage.volumePrefix : ''
      },
      instanceDefaults: {
        models: defaults.models && typeof defaults.models === 'object' ? defaults.models : {}
      },
      hostAccess: {
        onboardingComplete: hostAccess.onboardingComplete === true,
        defaults: hostAccess.defaults && typeof hostAccess.defaults === 'object' ? hostAccess.defaults : {}
      },
      a0Tag: {
        version: 1,
        enabled: a0Tag.enabled === true,
        instanceKey: typeof a0Tag.instanceKey === 'string' ? a0Tag.instanceKey : '',
        defaultProfile: typeof a0Tag.defaultProfile === 'string' ? a0Tag.defaultProfile : ''
      },
      // Absent stays absent, so content without this switch never changes the saved choice.
      ...(typeof value.restoreInstanceTabs === 'boolean' ? { restoreInstanceTabs: value.restoreInstanceTabs } : {})
    });
  },
  getA0TagProfiles: (instanceKey) => ipcRenderer.invoke('docker-manager:getA0TagProfiles', {
    instanceKey: typeof instanceKey === 'string' ? instanceKey : ''
  }),
  setInstanceHostAccess: (target, config) => {
    const value = target && typeof target === 'object' ? target : {};
    const settings = config && typeof config === 'object' ? config : {};
    return ipcRenderer.invoke('docker-manager:setInstanceHostAccess', {
      tabId: typeof value.tabId === 'string' ? value.tabId : '',
      kind: typeof value.kind === 'string' ? value.kind : '',
      id: typeof value.id === 'string' ? value.id : '',
      config: settings
    });
  },
  chooseHostAccessFolder: (defaultPath = '') => ipcRenderer.invoke('docker-manager:chooseHostAccessFolder', {
    defaultPath: typeof defaultPath === 'string' ? defaultPath : ''
  }),
  retryHostGateway: (tabId) => ipcRenderer.invoke('docker-manager:retryHostGateway', { tabId }),
  hostGatewayCommand: (tabId, action, options) => {
    const value = options && typeof options === 'object' ? options : {};
    return ipcRenderer.invoke('docker-manager:hostGatewayCommand', {
      tabId,
      action,
      prompt: value.prompt === true
    });
  },
  provisionRuntime: () => ipcRenderer.invoke('docker-manager:provisionRuntime'),
  beginLocalSetup: () => ipcRenderer.invoke('docker-manager:beginLocalSetup'),
  selectRuntimeEndpoint: (id) => ipcRenderer.invoke('docker-manager:selectRuntimeEndpoint', {
    id: typeof id === 'string' ? id : ''
  }),
  addRemoteInstance: (remote) => {
    const r = remote && typeof remote === 'object' ? remote : {};
    return ipcRenderer.invoke('docker-manager:addRemoteInstance', {
      name: typeof r.name === 'string' ? r.name : '',
      url: typeof r.url === 'string' ? r.url : '',
      allowUntrustedCertificate: r.allowUntrustedCertificate === true
    });
  },
  deleteRemoteInstance: (id) => ipcRenderer.invoke('docker-manager:deleteRemoteInstance', { id }),
  renameRemoteInstance: (id, name) => ipcRenderer.invoke('docker-manager:renameRemoteInstance', { id, name }),
  updateRemoteInstance: (id, patch) => {
    const value = patch && typeof patch === 'object' ? patch : {};
    const body = { id };
    if (typeof value.name === 'string') body.name = value.name;
    if (typeof value.url === 'string') body.url = value.url;
    if (typeof value.allowUntrustedCertificate === 'boolean') {
      body.allowUntrustedCertificate = value.allowUntrustedCertificate;
    }
    return ipcRenderer.invoke('docker-manager:updateRemoteInstance', body);
  },
  certificateTrustRestartRequired: (url) => ipcRenderer.invoke('docker-manager:certificateTrustRestartRequired', {
    url: typeof url === 'string' ? url : ''
  }),
  restartLauncher: () => ipcRenderer.invoke('docker-manager:restartLauncher'),
  renameLocalInstance: (containerId, name) => ipcRenderer.invoke('docker-manager:renameLocalInstance', { containerId, name }),
  chooseInstanceIcon: () => ipcRenderer.invoke('docker-manager:chooseInstanceIcon'),
  setRemoteInstanceAppearance: (id, appearance) => {
    const value = appearance && typeof appearance === 'object' ? appearance : {};
    return ipcRenderer.invoke('docker-manager:setRemoteInstanceAppearance', {
      id,
      color: typeof value.color === 'string' ? value.color : '',
      icon: typeof value.icon === 'string' ? value.icon : ''
    });
  },
  setLocalInstanceAppearance: (containerId, appearance) => {
    const value = appearance && typeof appearance === 'object' ? appearance : {};
    return ipcRenderer.invoke('docker-manager:setLocalInstanceAppearance', {
      containerId,
      color: typeof value.color === 'string' ? value.color : '',
      icon: typeof value.icon === 'string' ? value.icon : ''
    });
  },
  setRemoteInstanceColor: (id, color) => ipcRenderer.invoke('docker-manager:setRemoteInstanceAppearance', { id, color }),
  setLocalInstanceColor: (containerId, color) => ipcRenderer.invoke('docker-manager:setLocalInstanceAppearance', { containerId, color }),
  setLocalInstanceCredentials: (containerId, credentials) => {
    const c = credentials && typeof credentials === 'object' ? credentials : {};
    return ipcRenderer.invoke('docker-manager:setLocalInstanceCredentials', {
      containerId,
      credentials: {
        username: typeof c.username === 'string' ? c.username : '',
        password: typeof c.password === 'string' ? c.password : ''
      }
    });
  },
  clearLocalInstanceCredentials: (containerId) =>
    ipcRenderer.invoke('docker-manager:clearLocalInstanceCredentials', { containerId }),
  setRemoteInstanceCredentials: (id, credentials) => {
    const c = credentials && typeof credentials === 'object' ? credentials : {};
    return ipcRenderer.invoke('docker-manager:setRemoteInstanceCredentials', {
      id,
      credentials: {
        username: typeof c.username === 'string' ? c.username : '',
        password: typeof c.password === 'string' ? c.password : ''
      }
    });
  },
  clearRemoteInstanceCredentials: (id) =>
    ipcRenderer.invoke('docker-manager:clearRemoteInstanceCredentials', { id }),
  deleteLocalInstance: (containerId, options = {}) => {
    const opts = options && typeof options === 'object' ? options : {};
    return ipcRenderer.invoke('docker-manager:deleteLocalInstance', {
      containerId,
      removeStorage: opts.removeStorage === true
    });
  },
  saveTopologyLayout: (layout) => {
    const l = layout && typeof layout === 'object' ? layout : {};
    const nodes = Array.isArray(l.nodes) ? l.nodes.map((node) => {
      const n = node && typeof node === 'object' ? node : {};
      const position = n.position && typeof n.position === 'object' ? n.position : {};
      return {
        id: typeof n.id === 'string' ? n.id : '',
        role: typeof n.role === 'string' ? n.role : '',
        position: {
          x: position.x,
          y: position.y
        }
      };
    }) : [];
    return ipcRenderer.invoke('docker-manager:saveTopologyLayout', { nodes });
  },
  createTopologyEdge: (edge) => {
    const e = edge && typeof edge === 'object' ? edge : {};
    return ipcRenderer.invoke('docker-manager:createTopologyEdge', {
      source: typeof e.source === 'string' ? e.source : '',
      target: typeof e.target === 'string' ? e.target : '',
      label: typeof e.label === 'string' ? e.label : ''
    });
  },
  deleteTopologyEdge: (edgeId) => ipcRenderer.invoke('docker-manager:deleteTopologyEdge', {
    edgeId: typeof edgeId === 'string' ? edgeId : ''
  }),
  connectTopologyEdge: (edgeId) => ipcRenderer.invoke('docker-manager:connectTopologyEdge', {
    edgeId: typeof edgeId === 'string' ? edgeId : ''
  }),
  probeTopologyEdge: (edgeId) => ipcRenderer.invoke('docker-manager:probeTopologyEdge', {
    edgeId: typeof edgeId === 'string' ? edgeId : ''
  }),
  prepareTopologyA2aEdge: (edgeId) => ipcRenderer.invoke('docker-manager:prepareTopologyA2aEdge', {
    edgeId: typeof edgeId === 'string' ? edgeId : ''
  }),
  sendTopologyMessage: (payload) => {
    const p = payload && typeof payload === 'object' ? payload : {};
    return ipcRenderer.invoke('docker-manager:sendTopologyMessage', {
      edgeId: typeof p.edgeId === 'string' ? p.edgeId : '',
      sourceNodeId: typeof p.sourceNodeId === 'string' ? p.sourceNodeId : '',
      targetNodeId: typeof p.targetNodeId === 'string' ? p.targetNodeId : '',
      message: typeof p.message === 'string' ? p.message : '',
      contextId: typeof p.contextId === 'string' ? p.contextId : ''
    });
  },
  disconnectTopologyEdge: (edgeId) => ipcRenderer.invoke('docker-manager:disconnectTopologyEdge', {
    edgeId: typeof edgeId === 'string' ? edgeId : ''
  }),
  setTopologyNodeRole: (nodeId, role) => ipcRenderer.invoke('docker-manager:setTopologyNodeRole', {
    nodeId: typeof nodeId === 'string' ? nodeId : '',
    role: typeof role === 'string' ? role : ''
  }),
  deleteRetainedInstance: (containerId) =>
    ipcRenderer.invoke('docker-manager:deleteRetainedInstance', { containerId }),
  updateToLatest: (dataLossAck) => ipcRenderer.invoke('docker-manager:updateToLatest', { dataLossAck }),
  activateTag: (tag, dataLossAck, options) => {
    const opts = options && typeof options === 'object' ? options : {};
    return ipcRenderer.invoke('docker-manager:activate', {
      tag,
      dataLossAck,
      imageRef: typeof opts.imageRef === 'string' ? opts.imageRef : '',
      instanceName: typeof opts.instanceName === 'string' ? opts.instanceName : '',
      portMappings: typeof opts.portMappings === 'string' ? opts.portMappings : '',
      envText: typeof opts.envText === 'string' ? opts.envText : '',
      storageMode: typeof opts.storageMode === 'string' ? opts.storageMode : '',
      hostRoot: typeof opts.hostRoot === 'string' ? opts.hostRoot : '',
      hostPathMode: typeof opts.hostPathMode === 'string' ? opts.hostPathMode : '',
      volumeName: typeof opts.volumeName === 'string' ? opts.volumeName : '',
      credentials: opts.credentials && typeof opts.credentials === 'object'
        ? {
            username: typeof opts.credentials.username === 'string' ? opts.credentials.username : '',
            password: typeof opts.credentials.password === 'string' ? opts.credentials.password : '',
            remember: opts.credentials.remember === true
          }
        : null,
      hostAccess: opts.hostAccess && typeof opts.hostAccess === 'object' ? opts.hostAccess : null
    });
  },
  runCustomImage: (options) => {
    const opts = options && typeof options === 'object' ? options : {};
    return ipcRenderer.invoke('docker-manager:runCustomImage', {
      image: typeof opts.image === 'string' ? opts.image : '',
      tag: typeof opts.tag === 'string' ? opts.tag : '',
      instanceName: typeof opts.instanceName === 'string' ? opts.instanceName : '',
      portMappings: typeof opts.portMappings === 'string' ? opts.portMappings : '',
      envText: typeof opts.envText === 'string' ? opts.envText : '',
      mountsText: typeof opts.mountsText === 'string' ? opts.mountsText : '',
      storageMode: typeof opts.storageMode === 'string' ? opts.storageMode : '',
      hostRoot: typeof opts.hostRoot === 'string' ? opts.hostRoot : '',
      hostPathMode: typeof opts.hostPathMode === 'string' ? opts.hostPathMode : '',
      volumeName: typeof opts.volumeName === 'string' ? opts.volumeName : '',
      pull: opts.pull !== false
    });
  },
  openDeveloperProject: (mode = 'folder') => ipcRenderer.invoke('docker-manager:openDeveloperProject', {
    mode: mode === 'file' ? 'file' : 'folder'
  }),
  saveDeveloperProjectFile: (options) => {
    const opts = options && typeof options === 'object' ? options : {};
    return ipcRenderer.invoke('docker-manager:saveDeveloperProjectFile', {
      projectToken: typeof opts.projectToken === 'string' ? opts.projectToken : '',
      fileName: typeof opts.fileName === 'string' ? opts.fileName : '',
      content: typeof opts.content === 'string' ? opts.content : ''
    });
  },
  exportDeveloperFile: (options) => {
    const opts = options && typeof options === 'object' ? options : {};
    return ipcRenderer.invoke('docker-manager:exportDeveloperFile', {
      fileName: typeof opts.fileName === 'string' ? opts.fileName : '',
      content: typeof opts.content === 'string' ? opts.content : ''
    });
  },
  inspectDeveloperProject: (options) => {
    const opts = options && typeof options === 'object' ? options : {};
    return ipcRenderer.invoke('docker-manager:inspectDeveloperProject', {
      projectToken: typeof opts.projectToken === 'string' ? opts.projectToken : '',
      fileName: typeof opts.fileName === 'string' ? opts.fileName : '',
      action: typeof opts.action === 'string' ? opts.action : ''
    });
  },
  runDeveloperProject: (options) => {
    const opts = options && typeof options === 'object' ? options : {};
    return ipcRenderer.invoke('docker-manager:runDeveloperProject', {
      projectToken: typeof opts.projectToken === 'string' ? opts.projectToken : '',
      fileName: typeof opts.fileName === 'string' ? opts.fileName : '',
      action: typeof opts.action === 'string' ? opts.action : '',
      imageTag: typeof opts.imageTag === 'string' ? opts.imageTag : ''
    });
  },
  activateRetainedInstance: (containerId, dataLossAck) =>
    ipcRenderer.invoke('docker-manager:activateRetainedInstance', { containerId, dataLossAck }),
  cancel: (opId) => ipcRenderer.invoke('docker-manager:cancel', { opId }),
  getInventory: () => ipcRenderer.invoke('docker-manager:getInventory'),
  getLocalInstanceLogs: (containerId, options = {}) => {
    const opts = options && typeof options === 'object' ? options : {};
    return ipcRenderer.invoke('docker-manager:getLocalInstanceLogs', {
      containerId,
      maxLines: opts.maxLines
    });
  },
  removeVolume: (volumeName) => ipcRenderer.invoke('docker-manager:removeVolume', { volumeName }),
  pruneVolumes: () => ipcRenderer.invoke('docker-manager:pruneVolumes'),
  installDocker: () => ipcRenderer.invoke('docker-manager:installDocker'),
  openUi: () => ipcRenderer.invoke('docker-manager:openUi'),
  openContainerUi: (containerId) => ipcRenderer.invoke('docker-manager:openContainerUi', { containerId }),
  openRemoteInstance: (id) => ipcRenderer.invoke('docker-manager:openRemoteInstance', { id }),
  openHomepage: () => ipcRenderer.invoke('docker-manager:openHomepage'),
  openResourceLink: (id) => ipcRenderer.invoke('docker-manager:openResourceLink', {
    id: typeof id === 'string' ? id : ''
  }),
  openCliTerminal: (target) => {
    const t = target && typeof target === 'object' ? target : { host: target };
    return ipcRenderer.invoke('docker-manager:openCliTerminal', {
      kind: typeof t.kind === 'string' ? t.kind : '',
      host: typeof t.host === 'string' ? t.host : '',
      containerId: typeof t.containerId === 'string' ? t.containerId : '',
      instanceId: typeof t.instanceId === 'string' ? t.instanceId : ''
    });
  },
  installCli: () => ipcRenderer.invoke('docker-manager:installCli'),
  openDockerLoginTerminal: () => ipcRenderer.invoke('docker-manager:openDockerLoginTerminal'),
  getInstanceTabs: () => ipcRenderer.invoke('docker-manager:getInstanceTabs'),
  openInstanceUi: (target) => {
    const t = target && typeof target === 'object' ? target : {};
    return ipcRenderer.invoke('docker-manager:openInstanceUi', {
      kind: typeof t.kind === 'string' ? t.kind : '',
      containerId: typeof t.containerId === 'string' ? t.containerId : '',
      instanceId: typeof t.instanceId === 'string' ? t.instanceId : '',
      title: typeof t.title === 'string' ? t.title : '',
      color: typeof t.color === 'string' ? t.color : '',
      icon: typeof t.icon === 'string' ? t.icon : '',
      section: typeof t.section === 'string' ? t.section : ''
    });
  },
  selectInstanceHome: () => ipcRenderer.invoke('docker-manager:selectInstanceHome'),
  selectInstanceTab: (id) => ipcRenderer.invoke('docker-manager:selectInstanceTab', { id }),
  reorderInstanceTabs: (ids) => ipcRenderer.invoke('docker-manager:reorderInstanceTabs', {
    ids: Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : []
  }),
  closeInstanceTab: (id) => ipcRenderer.invoke('docker-manager:closeInstanceTab', { id }),
  reloadInstanceTab: (id) => ipcRenderer.invoke('docker-manager:reloadInstanceTab', { id }),
  navigateInstanceTab: (id, action) => ipcRenderer.invoke('docker-manager:navigateInstanceTab', { id, action }),
  detachInstanceTab: (id) => ipcRenderer.invoke('docker-manager:detachInstanceTab', { id }),
  reattachInstanceTab: (id) => ipcRenderer.invoke('docker-manager:reattachInstanceTab', { id }),
  setDetachedInstanceContentVisible: (id, visible) =>
    ipcRenderer.invoke('docker-manager:setDetachedInstanceContentVisible', {
      id,
      visible: visible !== false
    }),
  setInstanceTabBounds: (bounds) => {
    const b = bounds && typeof bounds === 'object' ? bounds : {};
    return ipcRenderer.invoke('docker-manager:setInstanceTabBounds', {
      x: b.x,
      y: b.y,
      width: b.width,
      height: b.height
    });
  },
  onInstanceTabsChange: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, snapshot) => callback(snapshot);
    ipcRenderer.on('docker-manager:instanceTabs', listener);
    return () => ipcRenderer.removeListener('docker-manager:instanceTabs', listener);
  },
  onStateChange: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, state) => callback(state);
    ipcRenderer.on('docker-manager:state', listener);
    return () => ipcRenderer.removeListener('docker-manager:state', listener);
  },
  onProgress: (callback) => {
    if (typeof callback !== 'function') return () => {};
    const listener = (_event, progress) => callback(progress);
    ipcRenderer.on('docker-manager:progress', listener);
    return () => ipcRenderer.removeListener('docker-manager:progress', listener);
  }
});
