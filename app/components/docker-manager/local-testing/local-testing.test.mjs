import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

globalThis.document = {
  body: { dataset: {} },
  addEventListener: () => {},
  createElement: (tag) => {
    const styles = new Map();
    return {
      tagName: String(tag || '').toUpperCase(),
      children: [],
      className: '',
      textContent: '',
      style: {
        setProperty: (name, value) => styles.set(name, String(value)),
        getPropertyValue: (name) => styles.get(name) || ''
      },
      append(...children) {
        this.children.push(...children);
      },
      appendChild(child) {
        this.children.push(child);
        return child;
      },
      setAttribute(name, value) {
        this[name] = String(value);
      }
    };
  },
  getElementById: () => null
};

globalThis.window = {
  __dmLastState: null,
  addEventListener: () => {},
  dockerManagerActions: {}
};

const {
  bindOpenableCardHeader,
  backgroundOperationCanStop,
  backgroundOperationLabel,
  computeCardMenuPlacement,
  deleteInstanceStorageModel,
  dockerInstanceRuntimeSummary,
  emptyInstancesStateModel,
  instancePowerMenuConfig,
  instanceUpdateModel,
  isBlockingOperationRunning,
  latestAvailableReleaseTag,
  remoteInstanceStatusModel,
  remoteCliMenuConfig,
  instanceVersionModel,
  lastRanText,
  localCardsRenderKey,
  openCardMenu,
  storageOpenButtonLabel,
  workspaceStorageFolderAvailable
} = await import('./local-testing.js');
const { createInstanceVisual } = await import('../card-visuals.js');

function fakeClassList(initial = []) {
  const values = new Set(initial);
  return {
    add: (...names) => names.forEach((name) => values.add(name)),
    remove: (...names) => names.forEach((name) => values.delete(name)),
    toggle: (name, force) => {
      const shouldAdd = typeof force === 'boolean' ? force : !values.has(name);
      if (shouldAdd) values.add(name);
      else values.delete(name);
      return shouldAdd;
    },
    contains: (name) => values.has(name)
  };
}

test('an Instance shows its health runtime identity before image provenance', () => {
  assert.deepEqual(
    instanceVersionModel({
      versionTag: 'ready',
      runtimeTag: 'v2.4',
      runtimeVersion: 'v2.4+18',
      runtimeBranch: 'ready',
      matchedReleaseTag: 'v2.0'
    }),
    { version: '2.4+18', branch: 'ready' }
  );

  assert.equal(
    dockerInstanceRuntimeSummary({
      runtimeSource: { tag: 'v2.4', version: 'v2.4+18', branch: 'ready' },
      runtimeShortCommit: '6a7178af91c6'
    }),
    'ready @ 6a7178af91c6'
  );
});

test('custom Agent Zero images use health identity when available', () => {
  const instance = {
    imageRef: 'my-agent-zero:dev',
    versionTag: 'dev',
    isBackendImage: false,
    runtimeTag: 'v2.0',
    runtimeVersion: 'v2.0+3',
    runtimeBranch: 'ready',
    runtimeShortCommit: 'abcdef123456'
  };

  assert.deepEqual(instanceVersionModel(instance), { version: '2.0+3', branch: 'ready' });
  assert.equal(dockerInstanceRuntimeSummary(instance), 'ready @ abcdef123456');
});

test('custom images without Agent Zero health metadata retain image identity', () => {
  const instance = {
    imageRef: 'my-runtime:dev',
    versionTag: 'dev',
    isBackendImage: false
  };

  assert.deepEqual(instanceVersionModel(instance), { version: 'my-runtime:dev', branch: '' });
  assert.equal(dockerInstanceRuntimeSummary(instance), 'my-runtime:dev');
});

test('an Instance on a channel shows the concrete release without channel text', () => {
  assert.deepEqual(
    instanceVersionModel({
      versionTag: 'ready',
      runtimeBranch: 'ready',
      matchedReleaseTag: 'v1.20'
    }),
    { version: '1.20', branch: '' }
  );

  assert.deepEqual(
    instanceVersionModel({
      versionTag: 'latest',
      runtimeBranch: 'ready',
      matchedReleaseTag: 'v1.20'
    }),
    { version: '1.20', branch: '' }
  );
});

test('an Instance keeps its colour while its name changes', () => {
  const tone = (name, seed) => createInstanceVisual(name, { seed }).style.getPropertyValue('--dm-version-fg');
  assert.equal(tone('RFC', 'abc123'), tone('Renamed', 'abc123'));
});

test('the card artwork carries the version, with its branch apart', () => {
  const badge = (options) => createInstanceVisual('a0', options).children.find((child) => child.className === 'dm-card-version');
  const full = badge({ version: '2.16', branch: 'main', source: 'main @ 1234567' });
  assert.deepEqual([full.textContent, full.children[0].textContent, full.title], ['2.16', 'main', 'main @ 1234567']);
  assert.equal(badge({ version: '2.16' }).children.length, 0);
  assert.equal(badge({}), undefined);
});

test('a long address in the artwork breaks after a dot', () => {
  const parts = createInstanceVisual('agent.example.com').children[0].children;
  assert.deepEqual(parts.map((part) => part.tagName || part), ['agent.', 'WBR', 'example.', 'WBR', 'com']);
});

test('a stopped Instance says when it last ran, without Docker wording', () => {
  assert.equal(lastRanText({ status: 'Exited (0) 3 weeks ago' }), 'Last ran 3 weeks ago');
  assert.equal(lastRanText({ status: 'Exited (137) About an hour ago' }), 'Last ran about an hour ago');
  assert.equal(lastRanText({ status: 'Created' }), '');
});

test('instance names share one visual size whatever their length', () => {
  assert.equal(
    createInstanceVisual('a0').className,
    createInstanceVisual('agent-zero-memory-episodes').className
  );
});

test('instances without a health version retain image provenance as fallback', () => {
  assert.deepEqual(
    instanceVersionModel({
      imageRef: 'agent0ai/agent-zero:v2.0',
      runtimeBranch: 'ready'
    }),
    { version: '2.0', branch: '' }
  );

  assert.equal(
    dockerInstanceRuntimeSummary({
      imageRef: 'agent0ai/agent-zero:v2.0',
      runtimeBranch: 'ready',
      runtimeShortCommit: '5c914bc49ebd'
    }),
    'ready @ 5c914bc49ebd'
  );
});

test('an Instance falls back to its branch without a concrete release', () => {
  assert.deepEqual(
    instanceVersionModel({
      versionTag: 'latest',
      runtimeBranch: 'ready'
    }),
    { version: 'ready', branch: '' }
  );
});

test('instance update model compares runtime version with latest available release', () => {
  const state = {
    versions: [
      { id: 'latest', displayVersion: 'latest' },
      { id: 'v2.1', displayVersion: '2.1' },
      { id: 'v2.2', displayVersion: '2.2' },
      { id: 'ready', displayVersion: 'ready' }
    ]
  };

  assert.equal(latestAvailableReleaseTag(state), 'v2.2');
  assert.deepEqual(
    instanceUpdateModel({
      runtimeTag: 'v2.0',
      matchedReleaseTag: 'v1.20',
      versionTag: 'ready'
    }, state),
    {
      available: true,
      currentTag: 'v2.0',
      latestTag: 'v2.2',
      latestLabel: '2.2'
    }
  );
  assert.equal(instanceUpdateModel({ runtimeTag: 'v2.2' }, state).available, false);
});

test('instance update model uses matched channel release when runtime tag is missing', () => {
  assert.equal(
    instanceUpdateModel({
      versionTag: 'latest',
      matchedReleaseTag: 'v2.0'
    }, {
      versions: [{ id: 'v2.2', displayVersion: '2.2' }]
    }).available,
    true
  );
});

test('health runtime release prevents stale image provenance from offering an update', () => {
  assert.equal(
    instanceUpdateModel({
      versionTag: 'ready',
      matchedReleaseTag: 'v2.0',
      runtimeTag: 'v2.4',
      runtimeVersion: 'v2.4+18',
      runtimeBranch: 'ready'
    }, {
      versions: [{ id: 'v2.4', displayVersion: '2.4' }]
    }).available,
    false
  );
});

test('instance power menu switches between stop and start', () => {
  assert.deepEqual(
    instancePowerMenuConfig({
      isRunning: true,
      canStart: false,
      containerId: 'abc123',
      containerOperationRunning: false
    }),
    {
      action: 'stop',
      icon: 'stop_circle',
      label: 'Stop',
      disabled: false,
      title: 'Stop this instance'
    }
  );

  assert.deepEqual(
    instancePowerMenuConfig({
      isRunning: false,
      canStart: true,
      canStop: false,
      containerId: 'abc123',
      containerOperationRunning: false
    }),
    {
      action: 'start',
      icon: 'play_arrow',
      label: 'Start',
      disabled: false,
      title: 'Start this instance'
    }
  );
});

test('instance power menu allows stop while start is waiting for UI', () => {
  assert.deepEqual(
    instancePowerMenuConfig({
      isRunning: false,
      canStart: true,
      canStop: true,
      containerId: 'abc123',
      containerOperationRunning: true
    }),
    {
      action: 'stop',
      icon: 'stop_circle',
      label: 'Stop',
      disabled: false,
      title: 'Stop this starting instance'
    }
  );
});

test('instance power menu allows stop while restart is waiting for UI', () => {
  assert.equal(backgroundOperationCanStop({ type: 'restart', status: 'running' }), true);
  assert.equal(backgroundOperationCanStop({ type: 'restart', status: 'queued' }), false);
});

test('background operation labels use running progress messages', () => {
  assert.equal(
    backgroundOperationLabel({ type: 'start', status: 'running', message: 'Waiting for UI' }),
    'Waiting for UI'
  );
  assert.equal(
    backgroundOperationLabel({ type: 'start', status: 'queued', message: 'Waiting for UI' }),
    'Queued start'
  );
  assert.equal(
    backgroundOperationLabel({ type: 'start', status: 'running', message: '' }),
    'Starting'
  );
  assert.equal(backgroundOperationLabel({ type: 'restart', status: 'queued' }), 'Queued restart');
  assert.equal(backgroundOperationLabel({ type: 'restart', status: 'running' }), 'Restarting');
});

test('running Instance menu uses Docker native forced restart', async () => {
  const [rendererSource, managerSource] = await Promise.all([
    readFile(new URL('./local-testing.js', import.meta.url), 'utf8'),
    readFile(new URL('../../../../shell/docker_manager/index.js', import.meta.url), 'utf8')
  ]);
  assert.match(rendererSource, /menuButton\("restart_alt", "Restart"/);
  assert.match(rendererSource, /restartLocalInstance\?\.\(containerId\)/);
  assert.match(managerSource, /restartContainer\(target\.containerId, \{ t: 0 \}\)/);
});

test('delete dialog storage model exposes folder choices and platform opener labels', () => {
  assert.equal(storageOpenButtonLabel('darwin'), 'Open in Finder');
  assert.equal(storageOpenButtonLabel('win32'), 'Open in Explorer');
  assert.equal(storageOpenButtonLabel('linux'), 'Open folder');

  assert.deepEqual(
    deleteInstanceStorageModel({
      workspaceStorage: {
        persistent: true,
        hostPath: '/home/ada/agent-zero/brave-ada'
      }
    }, {
      runtime: { platform: 'darwin' }
    }),
    {
      hasStorageChoice: true,
      canOpenStorage: true,
      storageKind: 'folder',
      storageValue: '/home/ada/agent-zero/brave-ada',
      deleteStorageLabel: 'Also delete its workspace folder',
      openLabel: 'Open in Finder'
    }
  );
});

test('delete dialog storage model handles Docker volumes without file-manager action', () => {
  assert.deepEqual(
    deleteInstanceStorageModel({
      workspaceStorage: {
        persistent: true,
        volumeName: 'a0-launcher-brave-ada-usr'
      }
    }, {
      runtime: { platform: 'linux' }
    }),
    {
      hasStorageChoice: true,
      canOpenStorage: false,
      storageKind: 'volume',
      storageValue: 'a0-launcher-brave-ada-usr',
      deleteStorageLabel: 'Also delete its storage volume',
      openLabel: 'Open folder'
    }
  );

  assert.equal(deleteInstanceStorageModel({ workspaceStorage: { persistent: false } }).hasStorageChoice, false);
});

test('repo-mounted workspaces can open without offering destructive storage cleanup', () => {
  const instance = {
    workspaceStorage: {
      mode: 'custom_mount',
      persistent: true,
      hostPath: '/home/ada/agent-zero/usr'
    }
  };
  assert.equal(workspaceStorageFolderAvailable(instance), true);
  assert.equal(deleteInstanceStorageModel(instance).hasStorageChoice, false);
});

test('openable card header binds click and keyboard activation', () => {
  const attrs = {};
  const listeners = new Map();
  let opened = 0;
  let prevented = false;
  const header = {
    classList: fakeClassList(),
    setAttribute: (name, value) => { attrs[name] = String(value); },
    addEventListener: (type, handler) => { listeners.set(type, handler); }
  };

  bindOpenableCardHeader(header, () => { opened += 1; }, {
    title: 'Open this instance',
    ariaLabel: 'Open Main'
  });

  assert.equal(header.classList.contains('dm-card-open-header'), true);
  assert.equal(header.tabIndex, 0);
  assert.equal(header.title, 'Open this instance');
  assert.equal(attrs.role, 'button');
  assert.equal(attrs['aria-label'], 'Open Main');

  listeners.get('click')?.({});
  listeners.get('keydown')?.({ key: 'Enter', preventDefault: () => { prevented = true; } });
  listeners.get('keydown')?.({ key: 'Escape', preventDefault: () => { throw new Error('Escape should not open'); } });

  assert.equal(opened, 2);
  assert.equal(prevented, true);
});

test('empty Instances state opens local creation after first inventory', () => {
  assert.deepEqual(
    emptyInstancesStateModel({ stateLoaded: false, loading: true, containers: [], remoteInstances: [] }),
    {
      kind: 'checking',
      message: 'Checking Instances…'
    }
  );

  assert.deepEqual(
    emptyInstancesStateModel({
      stateLoaded: true,
      dockerAvailable: true,
      loading: false,
      containers: [],
      remoteInstances: [],
      versions: [{ id: 'latest', availability: 'available', installability: 'installable' }]
    }),
    {
      kind: 'create_local',
      title: 'No Instances yet',
      detail: 'Create a local or remote Agent Zero Instance.',
      actionLabel: 'Create local Instance',
      disabled: false,
      actionTitle: 'Create a local Instance'
    }
  );

  assert.equal(
    emptyInstancesStateModel({ stateLoaded: true, containers: [{ containerId: 'abc' }], remoteInstances: [] }),
    null
  );
  assert.equal(
    emptyInstancesStateModel({ stateLoaded: true, containers: [], remoteInstances: [{ id: 'remote' }] }),
    null
  );
  assert.equal(
    emptyInstancesStateModel({
      stateLoaded: true,
      dockerAvailable: true,
      containers: [],
      remoteInstances: [],
      progress: { status: 'running' },
      versions: [{ id: 'latest', availability: 'available', installability: 'installable' }]
    }).disabled,
    true
  );
  assert.equal(
    emptyInstancesStateModel({
      stateLoaded: true,
      dockerAvailable: true,
      containers: [],
      remoteInstances: [],
      progress: { status: 'running', presentation: 'toast' },
      versions: [{ id: 'latest', availability: 'available', installability: 'installable' }]
    }).disabled,
    false
  );

  for (const [state, title, actionLabel] of [
    ['not_provisioned', 'No Instances yet', 'Runtime Setup'],
    ['engine_stopped', 'The local runtime is stopped', 'Start runtime']
  ]) {
    const model = emptyInstancesStateModel({ stateLoaded: true, containers: [], remoteInstances: [], runtime: { state } });
    assert.deepEqual([model.kind, model.title, model.actionLabel], ['runtime_setup', title, actionLabel]);
  }
});

test('toast progress does not change the Instance card render key', () => {
  const baseState = {
    stateLoaded: true,
    loading: false,
    containers: [{ containerId: 'abc', state: 'running', instanceName: 'Main' }],
    remoteInstances: [],
    backgroundOperations: [],
    cli: { installed: true, command: 'a0' }
  };

  assert.equal(
    isBlockingOperationRunning({ progress: { status: 'running', presentation: 'toast' } }),
    false
  );
  assert.equal(
    isBlockingOperationRunning({ progress: { status: 'running' } }),
    true
  );
  assert.equal(
    localCardsRenderKey({ ...baseState, progress: { status: 'running', presentation: 'toast', progress: 10 } }),
    localCardsRenderKey({ ...baseState, progress: { status: 'running', presentation: 'toast', progress: 80 } })
  );
  assert.notEqual(
    localCardsRenderKey(baseState),
    localCardsRenderKey({ ...baseState, progress: { status: 'running' } })
  );
});

test('remote instance status labels health states', () => {
  assert.deepEqual(remoteInstanceStatusModel({ health: { status: 'online' } }), {
    className: 'status-online',
    label: 'Online',
    title: 'Remote health check is online'
  });
  assert.equal(remoteInstanceStatusModel({ health: { status: 'offline', error: 'ECONNREFUSED' } }).label, 'Offline');
  assert.equal(remoteInstanceStatusModel({ health: { status: 'checking' } }).label, 'Checking');
  assert.equal(remoteInstanceStatusModel({}).label, 'Checking');
});

test('remote CLI menu opens saved remote target when CLI is ready', async () => {
  const calls = [];
  window.dockerManagerActions = {
    openCliTerminal: (target) => calls.push(target),
    installCli: () => calls.push('install')
  };

  const config = remoteCliMenuConfig({ id: 'remote-1' }, { cli: { installed: true } });
  assert.equal(config.icon, 'terminal');
  assert.equal(config.label, 'Open A0 CLI');
  assert.equal(config.disabled, false);

  await config.onSelect();

  assert.deepEqual(calls, [{ kind: 'remote', instanceId: 'remote-1' }]);
});

test('remote CLI menu hides Open while CLI is not installed', () => {
  const calls = [];
  window.dockerManagerActions = {
    openCliTerminal: (target) => calls.push(target),
    installCli: () => calls.push('install')
  };

  const config = remoteCliMenuConfig({ id: 'remote-1' }, {
    cli: { installed: false, installing: true }
  });
  assert.equal(config, null);
  assert.deepEqual(calls, []);
});

test('remote CLI menu disables opening without a saved remote id or during blocking work', () => {
  assert.equal(
    remoteCliMenuConfig({ id: 'remote-1' }, { cli: { installed: true, installing: true } }).disabled,
    true
  );
  assert.equal(
    remoteCliMenuConfig({}, { cli: { installed: true } }).disabled,
    true
  );
  assert.equal(
    remoteCliMenuConfig({ id: 'remote-1' }, {
      cli: { installed: true },
      progress: { status: 'running' }
    }).disabled,
    true
  );
});

test('Instance menus replace Install with Open once the CLI is installed', async () => {
  const source = await readFile(new URL('./local-testing.js', import.meta.url), 'utf8');
  assert.match(source, /cliInstalled \? menuButton\("terminal", "Open A0 CLI"/);
  assert.equal(source.match(/"Install A0 CLI"/g)?.length, 2);
  assert.doesNotMatch(source, /Install \/ Update A0 CLI/);
});

test('first-Instance onboarding does not offer a CLI installer step', async () => {
  const source = await readFile(new URL('../first-instance-setup/first-instance-setup.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /Install A0 CLI|installCli|STEP_CLI/);
});

test('card menu placement reserves fixed bottom chrome in short windows', () => {
  const placement = computeCardMenuPlacement({
    triggerRect: { top: 500, right: 590, bottom: 532 },
    popoverWidth: 184,
    popoverHeight: 340,
    viewportWidth: 1024,
    viewportHeight: 650,
    footerHeight: 48
  });

  assert.equal(placement.openDown, false);
  assert.ok(placement.top >= 12);
  assert.ok(placement.top + placement.maxHeight <= 650 - 48 - 12);
});

test('card menu placement stays below the Instance tab strip', () => {
  const placement = computeCardMenuPlacement({
    triggerRect: { top: 440, right: 550, bottom: 472 },
    popoverWidth: 184,
    popoverHeight: 400,
    viewportWidth: 1280,
    viewportHeight: 800,
    headerHeight: 47
  });

  assert.equal(placement.openDown, false);
  assert.equal(placement.top, 47 + 12);
  assert.equal(placement.maxHeight, 400);
});

test('card menu placement clamps horizontal overflow', () => {
  const placement = computeCardMenuPlacement({
    triggerRect: { top: 120, right: 86, bottom: 152 },
    popoverWidth: 220,
    popoverHeight: 180,
    viewportWidth: 260,
    viewportHeight: 520,
    footerHeight: 0
  });

  assert.equal(placement.left, 12);
  assert.ok(placement.left + 220 <= 260 - 12);
});

test('card menu is positioned while hidden before it opens', () => {
  window.innerWidth = 720;
  window.innerHeight = 520;

  const menuClasses = fakeClassList(['dm-card-menu']);
  const cardClasses = fakeClassList(['dm-card']);
  const triggerAttributes = {};
  let measuredWhileHidden = false;

  const trigger = {
    setAttribute: (name, value) => { triggerAttributes[name] = String(value); },
    getBoundingClientRect: () => ({ top: 360, right: 620, bottom: 392 })
  };
  const popover = {
    style: {},
    scrollWidth: 184,
    scrollHeight: 260,
    getBoundingClientRect: () => {
      measuredWhileHidden = true;
      assert.equal(menuClasses.contains('measuring'), true);
      assert.equal(menuClasses.contains('open'), false);
      return { width: 184, height: 260 };
    }
  };
  const card = { classList: cardClasses };
  const menu = {
    classList: menuClasses,
    closest: (selector) => selector === '.dm-card' ? card : null,
    querySelector: (selector) => {
      if (selector === '.dm-card-menu-trigger') return trigger;
      if (selector === '.dm-card-menu-popover') return popover;
      return null;
    }
  };

  openCardMenu(menu, trigger);

  assert.equal(measuredWhileHidden, true);
  assert.equal(menuClasses.contains('measuring'), false);
  assert.equal(menuClasses.contains('open'), true);
  assert.equal(cardClasses.contains('menu-open'), true);
  assert.equal(triggerAttributes['aria-expanded'], 'true');
  assert.match(popover.style.left, /^\d+px$/);
  assert.match(popover.style.top, /^\d+px$/);
  assert.match(popover.style.maxHeight, /^\d+px$/);
});

test('card menu stays hidden until fixed coordinates settle', () => {
  window.innerWidth = 720;
  window.innerHeight = 520;

  const scheduledFrames = [];
  window.requestAnimationFrame = (callback) => {
    scheduledFrames.push(callback);
    return scheduledFrames.length;
  };

  try {
    const menuClasses = fakeClassList(['dm-card-menu']);
    const cardClasses = fakeClassList(['dm-card']);
    const triggerAttributes = {};
    const trigger = {
      setAttribute: (name, value) => { triggerAttributes[name] = String(value); },
      getBoundingClientRect: () => ({ top: 360, right: 620, bottom: 392 })
    };
    let settlingReads = 0;
    const popover = {
      style: {},
      scrollWidth: 184,
      scrollHeight: 260,
      getBoundingClientRect: () => {
        const left = Number.parseFloat(popover.style.left) || 0;
        const top = Number.parseFloat(popover.style.top) || 0;
        if (menuClasses.contains('settling')) {
          settlingReads += 1;
          if (settlingReads <= 2) return { left: left + 17, top: top - 211, width: 184, height: 260 };
          return { left, top, width: 184, height: 260 };
        }
        return { width: 184, height: 260 };
      }
    };
    const card = { classList: cardClasses };
    const menu = {
      classList: menuClasses,
      closest: (selector) => selector === '.dm-card' ? card : null,
      querySelector: (selector) => {
        if (selector === '.dm-card-menu-trigger') return trigger;
        if (selector === '.dm-card-menu-popover') return popover;
        return null;
      }
    };

    openCardMenu(menu, trigger);

    assert.equal(menuClasses.contains('measuring'), false);
    assert.equal(menuClasses.contains('settling'), true);
    assert.equal(menuClasses.contains('open'), true);
    assert.equal(cardClasses.contains('menu-open'), true);
    assert.equal(triggerAttributes['aria-expanded'], 'true');
    assert.equal(scheduledFrames.length, 1);

    scheduledFrames.shift()();

    assert.equal(menuClasses.contains('settling'), true);
    assert.equal(menuClasses.contains('open'), true);
    assert.equal(scheduledFrames.length, 1);

    scheduledFrames.shift()();

    assert.equal(menuClasses.contains('settling'), true);
    assert.equal(menuClasses.contains('open'), true);
    assert.equal(scheduledFrames.length, 1);

    scheduledFrames.shift()();

    assert.equal(menuClasses.contains('settling'), false);
    assert.equal(menuClasses.contains('measuring'), false);
    assert.equal(menuClasses.contains('open'), true);
    assert.equal(triggerAttributes['aria-expanded'], 'true');
  } finally {
    delete window.requestAnimationFrame;
  }
});
