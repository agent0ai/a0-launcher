import { createStore } from "/a0ui/js/AlpineStore.js";

export const dockerManagerStore = createStore("dockerManager", {
  loading: false,
  stateLoaded: false,
  onboarding: null,
  banner: { type: "", message: "" },
  meta: { appVersion: "", contentVersion: "" },
  dockerAvailable: false,
  uiUrl: "",
  error: "",
  environment: null,
  images: [],
  versions: [],
  containers: [],
  remoteInstances: [],
  topology: null,
  backgroundOperations: [],
  volumes: [],
  retainedInstances: [],
  storage: null,
  runtime: null,
  runtimeDiagnostics: null,
  progress: null,
  portPreferences: null,
  storagePreferences: null,
  instanceDefaults: null,
  hostAccess: null,
  a0Tag: null,
  cli: { installed: false, installing: false, command: "" },
  retentionPolicy: null,
  instanceTabs: { tabs: [], activeTabId: "" },
  setBanner(type, message) {
    this.banner = { type: type || "", message: message || "" };
  }
});
