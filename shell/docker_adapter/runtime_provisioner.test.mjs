import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { access, mkdir as mkdirp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import Dockerode from 'dockerode';

import { DockerInterface } from './DockerInterface.mjs';
import { RuntimeProvisioner, run } from './RuntimeProvisioner.mjs';
import { ColimaRuntime, selectLatestDockerCliAsset } from './impl/ColimaRuntime.mjs';
import { LinuxEngineRuntime } from './impl/LinuxEngineRuntime.mjs';
import { ensureWindowsWslDockerProxy, ensureWindowsWslKeepAlive, stopWindowsWslKeepAlive } from './impl/WindowsWslDockerProxy.mjs';
import { selectWindowsWslDistro } from './impl/WindowsWslDistros.mjs';
import { WindowsWslRuntime } from './impl/WindowsWslRuntime.mjs';
import { DockerodeDocker } from './impl/DockerodeDocker.mjs';
import progressHelpers from '../docker_manager/progress.js';

test('Colima startup logs keep one active step until the socket is reachable', { skip: process.platform === 'win32' }, async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-colima-progress-'));
  const socketPath = path.join(managedDir, 'docker.sock');
  const server = net.createServer((socket) => socket.end());
  const updates = [];
  try {
    await new Promise((resolve) => server.listen(socketPath, resolve));
    const runtime = new ColimaRuntime({
      managedDir,
      dockerDesktopAppPaths: [],
      runCommand: async (_cmd, args, options) => {
        if (args[0] === 'start') {
          for (const line of ['runtime: docker', 'starting colima', 'downloading disk', 'preparing VM', 'done', 'ready', 'booting VM']) {
            options.onLine(line);
          }
          assert.equal(updates.at(-1).phase, 'start_runtime');
          assert.ok(updates.every((patch) => patch.steps.some((step) => step.status === 'running')));
        }
        return { code: 0, stdout: '', stderr: '' };
      }
    });
    runtime.ensureBinaries = async () => {};
    runtime.endpoint = () => ({ socketPath });
    await runtime.provision({ onProgress: (message, progress, phase) => {
      updates.push(progressHelpers.runtimeSetupProgressPatch({ mode: 'colima' }, message, progress, 'running', { phase }));
    } });
    assert.deepEqual(updates.map((patch) => patch.phase), [
      'start_runtime', 'start_runtime', 'start_runtime', 'start_runtime', 'start_runtime', 'start_runtime', 'verify_runtime', 'ready'
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('RuntimeProvisioner.forPlatform selects runtime implementations by platform', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  try {
    const macRuntime = await RuntimeProvisioner.forPlatform({ managedDir, platform: 'darwin' });
    const linuxRuntime = await RuntimeProvisioner.forPlatform({ managedDir, platform: 'linux' });
    const windowsRuntime = await RuntimeProvisioner.forPlatform({ managedDir, platform: 'win32' });
    const unsupportedRuntime = await RuntimeProvisioner.forPlatform({ managedDir, platform: 'freebsd' });

    assert.ok(macRuntime instanceof ColimaRuntime);
    assert.ok(linuxRuntime instanceof LinuxEngineRuntime);
    assert.ok(windowsRuntime instanceof WindowsWslRuntime);
    assert.equal(unsupportedRuntime, null);
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('ColimaRuntime assess asks to start installed Docker Desktop before setup', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  try {
    const dockerApp = path.join(managedDir, 'Docker.app');
    await mkdirp(dockerApp);
    const runtime = new ColimaRuntime({
      managedDir,
      dockerDesktopAppPaths: [dockerApp],
      runCommand: async () => ({ code: 1, stdout: '', stderr: '' })
    });

    const assessment = await runtime.assess();

    assert.equal(assessment.state, 'engine_stopped');
    assert.equal(assessment.mode, 'docker_desktop');
    assert.match(assessment.detail, /Start Docker Desktop/i);
    assert.equal(assessment.manualUrl, undefined);
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('ColimaRuntime can detect stopped Docker Desktop while Colima is running', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  try {
    const dockerApp = path.join(managedDir, 'Docker.app');
    await mkdirp(dockerApp);
    const runtime = new ColimaRuntime({
      managedDir,
      dockerDesktopAppPaths: [dockerApp],
      runCommand: async (_cmd, args) => {
        if (args?.[0] === 'version') return { code: 0, stdout: 'colima version', stderr: '' };
        if (args?.[0] === 'list') return { code: 0, stdout: '{"name":"a0","status":"Running"}', stderr: '' };
        return { code: 1, stdout: '', stderr: '' };
      }
    });

    assert.equal((await runtime.assess()).state, 'ready');
    assert.equal((await runtime.assessDockerDesktop()).mode, 'docker_desktop');
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('WindowsWslRuntime assess directs Windows clients without WSL to runtime install guidance', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  try {
    const runtime = new WindowsWslRuntime({
      managedDir,
      isWindowsServer: false,
      runCommand: fakeWindowsCommandRunner()
    });

    const assessment = await runtime.assess();

    assert.equal(assessment.state, 'not_provisioned');
    assert.equal(assessment.mode, 'wsl_feature');
    assert.equal(assessment.requiresAdmin, true);
    assert.equal(assessment.requiresRestart, true);
    assert.equal(assessment.setupActionLabel, 'Setup Agent Zero');
    assert.match(assessment.detail, /Agent Zero runtime/i);
    assert.match(assessment.manualCommand, /wsl\.exe --install --no-distribution/i);
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('WindowsWslRuntime assess detects installed Docker Desktop on Windows clients', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  try {
    const runtime = new WindowsWslRuntime({
      managedDir,
      isWindowsServer: false,
      runCommand: fakeWindowsCommandRunner({
        dockerDesktopPath: 'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe'
      })
    });

    const assessment = await runtime.assess();

    assert.equal(assessment.state, 'engine_stopped');
    assert.equal(assessment.mode, 'docker_desktop');
    assert.match(assessment.detail, /Docker Desktop is installed/i);
    assert.match(assessment.detail, /Start Docker Desktop/i);
    assert.equal(assessment.manualUrl, undefined);
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('WindowsWslRuntime assess detects Docker Desktop when WSL2 is incomplete', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  try {
    const runtime = new WindowsWslRuntime({
      managedDir,
      isWindowsServer: false,
      runCommand: fakeWindowsCommandRunner({
        binaries: ['wsl.exe'],
        dockerDesktopPath: 'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe',
        features: {
          'Microsoft-Windows-Subsystem-Linux': 'Enabled',
          VirtualMachinePlatform: 'Disabled'
        }
      })
    });

    const assessment = await runtime.assess();

    assert.equal(assessment.state, 'engine_stopped');
    assert.equal(assessment.mode, 'docker_desktop');
    assert.match(assessment.detail, /Docker Desktop is installed/i);
    assert.match(assessment.detail, /Start Docker Desktop/i);
    assert.equal(assessment.manualUrl, undefined);
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('WindowsWslRuntime can detect stopped Docker Desktop beside a WSL runtime', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  try {
    const runtime = new WindowsWslRuntime({
      managedDir,
      isWindowsServer: false,
      runCommand: fakeWindowsCommandRunner({
        binaries: ['wsl.exe'],
        dockerDesktopPath: 'C:\\Program Files\\Docker\\Docker\\Docker Desktop.exe',
        wslList: '  NAME      STATE    VERSION\r\n* Ubuntu    Running  2\r\n',
        wslDockerInstalled: true
      })
    });

    assert.equal((await runtime.assess()).mode, 'wsl_engine');
    assert.equal((await runtime.assessDockerDesktop()).mode, 'docker_desktop');
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('WindowsWslRuntime discovers per-user Docker Desktop with Windows PowerShell', { skip: process.platform !== 'win32' }, async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  try {
    const localAppData = path.join(managedDir, "User's AppData");
    const desktopPath = path.join(localAppData, 'Programs', 'DockerDesktop', 'Docker Desktop.exe');
    await mkdirp(path.dirname(desktopPath), { recursive: true });
    await writeFile(desktopPath, '');
    const runtime = new WindowsWslRuntime({
      managedDir,
      isWindowsServer: false,
      runCommand: (cmd, args, options) => run(cmd, args, {
        ...options,
        env: { ...process.env, ProgramFiles: managedDir, 'ProgramFiles(x86)': managedDir, LOCALAPPDATA: localAppData }
      })
    });
    const assessment = await runtime.assessDockerDesktop();
    assert.equal(assessment?.state, 'engine_stopped');
    assert.equal(assessment?.mode, 'docker_desktop');
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('WindowsWslRuntime excludes Docker private distros while preserving Ubuntu selection', async () => {
  for (const ubuntu of [false, true]) {
    const calls = [];
    const runtime = new WindowsWslRuntime({
      managedDir: os.tmpdir(),
      isWindowsServer: false,
      runCommand: fakeWindowsCommandRunner({
        calls,
        binaries: ['wsl.exe'],
        wslList: '  NAME STATE VERSION\n* docker-desktop Stopped 2\n  docker-desktop-data Stopped 2\n'
          + (ubuntu ? '  Ubuntu Stopped 2\n' : '')
      })
    });
    const assessment = await runtime.assess();
    assert.equal(assessment.mode, ubuntu ? 'wsl_engine' : 'wsl_distribution');
    assert.equal(assessment.distro, ubuntu ? 'Ubuntu' : undefined);
    assert.ok(calls.every(({ cmd, args }) => cmd !== 'wsl.exe' || !args.includes('--exec') || args[1] === 'Ubuntu'));
  }
});

test('WSL selection never falls back to Docker private distros or WSL1', () => {
  const privateDistros = 'NAME STATE VERSION\n* docker-desktop Running 2\ndocker-desktop-data Stopped 2\n';
  const list = privateDistros + 'Ubuntu Stopped 2\nDebian Running 2\nLegacy Running 1\n';
  assert.equal(selectWindowsWslDistro(privateDistros), null);
  assert.equal(selectWindowsWslDistro('Default Version: 2\nLegacy Stopped 1\n'), null);
  assert.equal(selectWindowsWslDistro(list).name, 'Ubuntu');
  assert.equal(selectWindowsWslDistro(list.split('').join('\0')).name, 'Ubuntu');
  assert.equal(selectWindowsWslDistro(list, 'Debian').name, 'Debian');
  assert.equal(selectWindowsWslDistro(list, '', true).name, 'Debian');
  assert.equal(selectWindowsWslDistro(list, 'Ubuntu', true), null);
  for (const preferred of ['docker-desktop', 'docker-desktop-data', 'Legacy', 'Missing']) {
    assert.equal(selectWindowsWslDistro(list, preferred), null);
  }
});

test('WSL selection keeps the Launcher-managed distro available after the default changes', () => {
  const list = 'NAME STATE VERSION\n* Debian Running 2\nAgentZero-WSL Stopped 2\n';
  assert.equal(selectWindowsWslDistro(list).name, 'AgentZero-WSL');
  assert.equal(selectWindowsWslDistro(list, 'Debian').name, 'Debian');
  assert.equal(selectWindowsWslDistro(list, '', true).name, 'Debian');
});

test('WSL bridge requires an ordinary installed Engine before creating helpers', { skip: process.platform !== 'win32' }, async () => {
  const privateDistros = 'NAME STATE VERSION\n* docker-desktop Running 2\ndocker-desktop-data Stopped 2\n';
  for (const { list, distro, expectedProbe } of [
    { list: privateDistros },
    { list: privateDistros + 'Legacy Stopped 1\n' },
    { list: privateDistros + 'Ubuntu Stopped 2\n', distro: 'docker-desktop' },
    { list: privateDistros + 'Ubuntu Stopped 2\n', expectedProbe: 'Ubuntu' }
  ]) {
    const calls = [];
    const result = await ensureWindowsWslDockerProxy({
      distro,
      runCommand: async (cmd, args) => {
        calls.push({ cmd, args });
        return args[0] === '-l' ? { code: 0, stdout: list } : { code: 1 };
      },
      spawnCommand: () => assert.fail('No helper should start without a WSL Engine')
    });
    assert.deepEqual(result, { started: false, reason: 'no_wsl_engine' });
    assert.equal(calls.length, expectedProbe ? 2 : 1);
    if (expectedProbe) {
      assert.deepEqual(calls[1].args.slice(0, 6), ['-d', expectedProbe, '-u', 'root', '--exec', 'sh']);
      assert.match(calls[1].args[7], /command -v dockerd/);
    }
  }
  assert.deepEqual(ensureWindowsWslKeepAlive({ distro: 'docker-desktop' }), { started: false, reason: 'invalid_distro' });
});

test('WSL bridge allows cold boot time before checking Docker readiness', { skip: process.platform !== 'win32' }, async () => {
  for (const { state, runningOnly, expectedProbe } of [
    { state: 'Stopped', runningOnly: false, expectedProbe: { timeoutMs: 60000, socketWait: '15' } },
    { state: 'Running', runningOnly: false, expectedProbe: { timeoutMs: 15000, socketWait: '0' } },
    { state: 'Stopped', runningOnly: true, expectedProbe: null }
  ]) {
    let probe = null;
    const result = await ensureWindowsWslDockerProxy({
      runningOnly,
      runCommand: async (_cmd, args, { timeoutMs }) => {
        if (args[0] === '-l') return { code: 0, stdout: `NAME STATE VERSION\n* Ubuntu ${state} 2\n` };
        probe = { timeoutMs, socketWait: args.at(-1) };
        return { code: 1 };
      },
      spawnCommand: () => assert.fail('No helper should start unless Docker is ready')
    });
    assert.deepEqual(probe, expectedProbe);
    assert.equal(result.started, false);
  }
});

test('WindowsWslRuntime reports Desktop launch failures without waiting for its pipe', async () => {
  for (const desktopPath of ["C:\\Users\\O'Brien\\Docker Desktop.exe", '']) {
    const progress = [];
    const controller = new AbortController();
    controller.abort();
    const runtime = new WindowsWslRuntime({
      managedDir: os.tmpdir(),
      runCommand: async (_cmd, args) => {
        const script = args.at(-1);
        if (!script.startsWith('Start-Process')) return { code: 0, stdout: desktopPath, stderr: '' };
        assert.equal(script, `Start-Process -FilePath '${(desktopPath || 'docker-desktop:').replace(/'/g, "''")}' -WindowStyle Hidden -ErrorAction Stop`);
        return { code: 1, stdout: '', stderr: 'Launch denied' };
      }
    });
    await assert.rejects(runtime.start({
      mode: 'docker_desktop', signal: controller.signal, onProgress: (message) => progress.push(message)
    }), (error) => error.code === 'RUNTIME_START_FAILED' && error.details.stderr === 'Launch denied');
    assert.deepEqual(progress, []);
  }
});

test('WindowsWslRuntime provision requests UAC for WSL feature setup', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  const calls = [];
  const progress = [];
  try {
    const runtime = new WindowsWslRuntime({
      managedDir,
      isWindowsServer: false,
      runCommand: fakeWindowsCommandRunner({ calls })
    });

    const result = await runtime.provision({ onProgress: (message) => progress.push(message) });

    assert.equal(result.state, 'needs_followup');
    assert.match(result.detail, /Restart Windows/i);
    assert.ok(progress.includes('Requesting Windows approval'));
    const elevated = calls.find((call) => call.cmd === 'powershell.exe' && /Start-Process/.test(String(call.args.at(-1))));
    assert.ok(elevated, 'expected an elevated PowerShell launcher');
    assert.match(String(elevated.args.at(-1)), /-Verb RunAs/);
    assert.match(String(elevated.args.at(-1)), /-WindowStyle Normal/);
    assert.match(String(elevated.args.at(-1)), /RemoteSigned/);
    assert.doesNotMatch(String(elevated.args.at(-1)), /Bypass|-EncodedCommand|-Wait/);
    assert.match(String(elevated.args.at(-1)), /WaitForExit/);
    assert.ok(progress.includes('Enabling WSL features'));
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('Windows WSL feature failure includes elevated output and cleans up temporary files', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  const fakeRun = fakeWindowsCommandRunner();
  let scriptPath;
  const progress = [];
  try {
    const runtime = new WindowsWslRuntime({
      managedDir,
      isWindowsServer: false,
      runCommand: async (cmd, args, options) => {
        const launcher = String(args.at(-1));
        if (cmd !== 'powershell.exe' || !launcher.includes('-Verb RunAs')) return fakeRun(cmd, args, options);
        assert.deepEqual(progress, ['Requesting Windows approval']);
        scriptPath = launcher.match(/'-File', '"(.+)"'\)/)[1].replace(/''/g, "'");
        const script = await readFile(scriptPath, 'utf8');
        assert.match(script, /Tee-Object -FilePath \$setupLog -Append/);
        const logPath = script.match(/\$setupLog = '(.+)'/)[1].replace(/''/g, "'");
        await writeFile(logPath, '\uFEFFWindows reported: WSL_E_INSTALL_PROCESS_FAILED.\r\n', 'utf16le');
        options.onLine('A0_WSL_SETUP_STARTED');
        return { code: 1, stdout: '', stderr: '' };
      }
    });
    await assert.rejects(runtime.provision({ onProgress: (message) => progress.push(message) }), (error) => {
      assert.equal(error.code, 'RUNTIME_PROVISION_FAILED');
      assert.match(error.message, /WSL_E_INSTALL_PROCESS_FAILED/);
      assert.equal(error.details.exitCode, 1);
      return true;
    });
    assert.deepEqual(progress, ['Requesting Windows approval', 'Enabling WSL features']);
    await assert.rejects(access(scriptPath), { code: 'ENOENT' });
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('Windows WSL timeout and declined approval remain actionable', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  try {
    for (const code of ['TIMEOUT', 'UAC_DECLINED']) {
      const fakeRun = fakeWindowsCommandRunner();
      const progress = [];
      let setupDir;
      const runtime = new WindowsWslRuntime({
        managedDir,
        isWindowsServer: false,
        runCommand: async (cmd, args, options) => {
          if (cmd === 'powershell.exe' && String(args.at(-1)).includes('-Verb RunAs')) {
            setupDir = path.dirname(String(args.at(-1)).match(/'-File', '"(.+)"'\)/)[1].replace(/''/g, "'"));
            if (code === 'TIMEOUT') options.onLine('A0_WSL_SETUP_STARTED');
            throw Object.assign(new Error(code === 'TIMEOUT' ? 'powershell.exe timed out' : 'The operation was canceled by the user.'), { code });
          }
          return fakeRun(cmd, args, options);
        }
      });
      await assert.rejects(runtime.provision({ onProgress: (message) => progress.push(message) }), (error) => {
        assert.match(error.message, code === 'TIMEOUT' ? /timed out.*Windows setup window/s : /canceled by the user/);
        return true;
      });
      assert.equal(progress.includes('Enabling WSL features'), code === 'TIMEOUT');
      if (code === 'TIMEOUT') await access(setupDir);
      else await assert.rejects(access(setupDir), { code: 'ENOENT' });
      await rm(setupDir, { recursive: true, force: true });
    }
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

const powershellBinary = process.platform === 'win32' ? 'powershell.exe' : 'pwsh';
const powershellAvailable = await run(powershellBinary, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], { timeoutMs: 5000 })
  .then((result) => result.code === 0, () => false);

test('generated WSL setup scripts propagate native PowerShell exit codes and output', { skip: !powershellAvailable }, async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), "a0-runtime user's space-"));
  try {
    for (const exitCode of [0, 7]) {
      const fakeRun = fakeWindowsCommandRunner();
      const progress = [];
      const runtime = new WindowsWslRuntime({
        managedDir,
        isWindowsServer: false,
        runCommand: async (cmd, args, options) => {
          const launcher = String(args.at(-1));
          if (cmd !== 'powershell.exe' || !launcher.includes('-Verb RunAs')) return fakeRun(cmd, args, options);
          const scriptPath = launcher.match(/'-File', '"(.+)"'\)/)[1].replace(/''/g, "'");
          const bootstrapPath = path.join(managedDir, 'bootstrap.ps1');
          await writeFile(bootstrapPath, '\uFEFF' + [
            `function global:wsl.exe { Write-Error 'WSL_TEST_STDERR_${exitCode}'; 'WSL_TEST_OUTPUT_${exitCode}'; $global:LASTEXITCODE = ${exitCode} }`,
            `& '${scriptPath.replace(/'/g, "''")}'`,
            'exit $LASTEXITCODE'
          ].join('\n'), 'utf8');
          const parent = [
            'function Start-Process {',
            '  param($FilePath, $ArgumentList, $Verb, $WindowStyle, [switch]$PassThru)',
            `  Microsoft.PowerShell.Management\\Start-Process -FilePath '${powershellBinary}' -ArgumentList @('-NoProfile', '-File', '"${bootstrapPath.replace(/'/g, "''")}"') -PassThru`,
            '}',
            launcher
          ].join('\n');
          return run(powershellBinary, ['-NoProfile', '-NonInteractive', '-Command', parent], {
            timeoutMs: 10000,
            onLine: options.onLine
          });
        }
      });
      const operation = runtime.provision({ onProgress: (message) => progress.push(message) });
      if (exitCode === 0) assert.equal((await operation).state, 'needs_followup');
      else await assert.rejects(operation, (error) => {
        assert.equal(error.details.exitCode, exitCode);
        assert.match(error.message, /WSL_TEST_OUTPUT_7/);
        assert.match(error.message, /WSL_TEST_STDERR_7/);
        return true;
      });
      assert.deepEqual(progress, ['Requesting Windows approval', 'Enabling WSL features']);
    }
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('WindowsWslRuntime imports Debian and prepares its Engine when WSL2 has no distro', async (t) => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  const calls = [];
  const proxyCalls = [];
  try {
    const rootfs = path.join(managedDir, 'debian-trixie-slim.rootfs.tar.gz');
    await writeFile(rootfs, 'Debian rootfs fixture');
    const runtime = new WindowsWslRuntime({
      managedDir,
      isWindowsServer: false,
      ensureProxy: async (options) => {
        proxyCalls.push(options);
      },
      runCommand: fakeWindowsCommandRunner({
        binaries: ['wsl.exe'],
        calls,
        features: {
          'Microsoft-Windows-Subsystem-Linux': 'Enabled',
          VirtualMachinePlatform: 'Enabled'
        },
        wslList: '  NAME      STATE           VERSION\n'
      })
    });
    runtime.wslInstallDir = path.join(managedDir, "User's Agent Zero folder");
    t.mock.method(runtime, 'prepareDebianRootfs', async () => rootfs);

    const assessment = await runtime.assess();
    assert.equal(assessment.state, 'not_provisioned');
    assert.equal(assessment.mode, 'wsl_distribution');
    assert.equal(assessment.setupActionLabel, 'Setup Agent Zero');

    const progress = [];
    const result = await runtime.provision({ onProgress: (message) => progress.push(message) });

    assert.deepEqual(result, { endpoint: runtime.endpoint() });
    const install = calls.find((call) => call.cmd === 'wsl.exe' && call.args?.[0] === '--import');
    assert.deepEqual(install?.args, ['--import', 'AgentZero-WSL', runtime.wslInstallDir, rootfs, '--version', '2']);
    assert.deepEqual(progress.slice(0, 2), ['Installing Debian', 'Preparing Debian']);
    assert.ok(calls.every((call) => call.cmd !== 'wsl.exe' || call.args[0] !== '--install'));
    const engineInstall = calls.find((call) => /docker-ce docker-ce-cli containerd\.io/.test(String(call.args?.at(-1))));
    assert.equal(engineInstall.options.timeoutMs, 40 * 60 * 1000);
    assert.match(engineInstall.args.at(-1), /debian\) docker_distro=debian/);
    assert.match(engineInstall.args.at(-1), /apt-get upgrade -y --no-install-recommends/);
    assert.match(engineInstall.args.at(-1), /python3 procps systemd-sysv/);
    assert.match(engineInstall.args.at(-1), /systemctl enable docker\.service/);
    const restart = calls.findIndex((call) => call.args?.[0] === '--terminate');
    assert.deepEqual(calls[restart]?.args, ['--terminate', 'AgentZero-WSL']);
    assert.ok(restart > calls.indexOf(engineInstall));
    assert.deepEqual(proxyCalls, [{ distro: 'AgentZero-WSL' }]);
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('WindowsWslRuntime resumes to distro setup after WSL feature reboot', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  try {
    const runtime = new WindowsWslRuntime({
      managedDir,
      isWindowsServer: false,
      runCommand: fakeWindowsCommandRunner({
        binaries: ['wsl.exe'],
        wslList: [
          'Default Version: 2',
          'Windows Subsystem for Linux has no installed distributions.',
          'Error code: Wsl/WSL_E_DEFAULT_DISTRO_NOT_FOUND'
        ].join('\n')
      })
    });

    const assessment = await runtime.assess();

    assert.equal(assessment.state, 'not_provisioned');
    assert.equal(assessment.mode, 'wsl_distribution');
    assert.equal(assessment.setupActionLabel, 'Setup Agent Zero');
    assert.match(assessment.manualCommand, /wsl\.exe --install -d Debian --no-launch/i);
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('Debian import preserves existing folders and rejects mismatched checksums', async (t) => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  const calls = [];
  try {
    const runtime = new WindowsWslRuntime({
      managedDir,
      isWindowsServer: false,
      runCommand: fakeWindowsCommandRunner({
        binaries: ['wsl.exe'],
        calls,
        features: {
          'Microsoft-Windows-Subsystem-Linux': 'Enabled',
          VirtualMachinePlatform: 'Enabled'
        },
        wslList: 'Windows Subsystem for Linux has no installed distributions.'
      })
    });
    runtime.wslInstallDir = path.join(managedDir, 'AgentZero-WSL');
    await mkdirp(runtime.wslInstallDir);
    const preserved = path.join(runtime.wslInstallDir, 'keep.txt');
    await writeFile(preserved, 'user data');
    const download = t.mock.method(globalThis, 'fetch', async (url, options) => {
      if (new URL(url).origin === 'https://auth.docker.io') {
        assert.equal(new URL(url).searchParams.get('scope'), 'repository:library/debian:pull');
        assert.equal(options.headers.Authorization, undefined);
        return Response.json({ token: 'public-pull-token' });
      }
      assert.match(String(url), /^https:\/\/registry-1\.docker\.io\/v2\/library\/debian\/blobs\/sha256:[a-f0-9]{64}$/);
      assert.equal(options.headers.Authorization, 'Bearer public-pull-token');
      return new Response('unverified archive');
    });
    await assert.rejects(runtime.provision(), { code: 'RUNTIME_PROVISION_FAILED' });
    assert.equal(download.mock.callCount(), 0);
    assert.equal(await readFile(preserved, 'utf8'), 'user data');
    runtime.wslInstallDir = path.join(managedDir, 'fresh');
    await assert.rejects(runtime.provision(), { code: 'CHECKSUM_MISMATCH' });
    assert.equal(download.mock.callCount(), 2);
    assert.ok(calls.every((call) => call.cmd !== 'wsl.exe' || call.args[0] !== '--import'));
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('WindowsWslRuntime provision installs Docker Engine inside an existing WSL distro', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  const calls = [];
  const progress = [];
  const proxyCalls = [];
  try {
    const runtime = new WindowsWslRuntime({
      managedDir,
      isWindowsServer: false,
      ensureProxy: async (options) => {
        proxyCalls.push(options);
      },
      runCommand: fakeWindowsCommandRunner({
        binaries: ['wsl.exe'],
        calls,
        features: {
          'Microsoft-Windows-Subsystem-Linux': 'Enabled',
          VirtualMachinePlatform: 'Enabled'
        },
        wslList: '  NAME      STATE           VERSION\n* Ubuntu    Running         2\n',
        wslDockerInstalled: false
      })
    });

    const assessment = await runtime.assess();
    assert.equal(assessment.state, 'not_provisioned');
    assert.equal(assessment.mode, 'wsl_engine');
    assert.equal(assessment.setupActionLabel, 'Setup Agent Zero');

    await runtime.provision({ onProgress: (message) => progress.push(message) });

    assert.deepEqual(progress, ['Installing Docker Engine', 'Starting WSL Docker Engine', 'Starting local Docker bridge']);
    const dockerInstall = calls.find((call) => call.cmd === 'wsl.exe' && /docker-ce docker-ce-cli containerd\.io/.test(String(call.args?.at(-1))));
    assert.ok(dockerInstall, 'expected Docker Engine install script');
    assert.match(String(dockerInstall.args.at(-1)), /docker_distro=ubuntu; codename="\$\{UBUNTU_CODENAME/);
    assert.match(String(dockerInstall.args.at(-1)), /apt-get install -y ca-certificates curl python3/);
    assert.doesNotMatch(String(dockerInstall.args.at(-1)), /apt-get upgrade/);
    assert.doesNotMatch(String(dockerInstall.args.at(-1)), /\/etc\/wsl\.conf|systemd-sysv/);
    assert.ok(calls.every((call) => call.cmd !== 'wsl.exe' || !['--import', '--terminate'].includes(call.args[0])));
    assert.equal(dockerInstall.options.timeoutMs, 20 * 60 * 1000);
    assert.deepEqual(proxyCalls, [{ distro: 'Ubuntu' }]);
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('WindowsWslRuntime assess detects WSL Docker Engine on Windows clients', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  try {
    const runtime = new WindowsWslRuntime({
      managedDir,
      isWindowsServer: false,
      runCommand: fakeWindowsCommandRunner({
        binaries: ['wsl.exe'],
        features: {
          'Microsoft-Windows-Subsystem-Linux': 'Enabled',
          VirtualMachinePlatform: 'Enabled'
        },
        wslList: '  NAME      STATE           VERSION\n* Ubuntu    Running         2\n',
        wslDockerInstalled: true,
        wslDockerReady: true
      })
    });

    const assessment = await runtime.assess();

    assert.equal(assessment.state, 'engine_stopped');
    assert.equal(assessment.mode, 'wsl_engine');
    assert.equal(assessment.distro, 'Ubuntu');
    assert.match(assessment.detail, /Agent Zero local runtime/i);
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('WindowsWslRuntime assess explains WSL setup on Windows Server without features', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  try {
    const runtime = new WindowsWslRuntime({
      managedDir,
      isWindowsServer: true,
      runCommand: fakeWindowsCommandRunner({
        binaries: ['wsl.exe'],
        features: {
          'Microsoft-Windows-Subsystem-Linux': 'Disabled',
          VirtualMachinePlatform: 'Disabled'
        }
      })
    });

    const assessment = await runtime.assess();

    assert.equal(assessment.state, 'manual_install');
    assert.match(assessment.detail, /Docker Desktop is not supported on Windows Server/i);
    assert.match(assessment.detail, /wsl\.exe --install --no-distribution/i);
    assert.match(assessment.manualCommand, /wsl\.exe --install --no-distribution/i);
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('WindowsWslRuntime assess calls out nested virtualization when WSL has no distro', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  try {
    const runtime = new WindowsWslRuntime({
      managedDir,
      isWindowsServer: true,
      runCommand: fakeWindowsCommandRunner({
        binaries: ['wsl.exe'],
        features: {
          'Microsoft-Windows-Subsystem-Linux': 'Enabled',
          VirtualMachinePlatform: 'Enabled'
        },
        wslList: 'Windows Subsystem for Linux has no installed distributions.'
      })
    });

    const assessment = await runtime.assess();

    assert.equal(assessment.state, 'manual_install');
    assert.match(assessment.detail, /nested virtualization/i);
    assert.match(assessment.manualUrl, /learn\.microsoft\.com/);
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('DockerInterface classifies Windows npipe and loopback WSL endpoints', async () => {
  const dockerDesktop = await DockerInterface.detectEnvironment({
    dockerHost: 'npipe:////./pipe/docker_engine',
    timeoutMs: 250,
    enableWindowsWslProxy: false,
    discoverDockerContexts: false,
    candidateHosts: [],
    dockerodeClass: fakeDockerodeClass()
  });
  assert.equal(dockerDesktop.dockerHost.kind, 'npipe');
  assert.equal(dockerDesktop.dockerHost.socketPath, '//./pipe/docker_engine');
  assert.equal(dockerDesktop.dockerFlavor, 'docker_desktop');

  const wslEngine = await DockerInterface.detectEnvironment({
    dockerHost: 'tcp://127.0.0.1:23750',
    timeoutMs: 250,
    enableWindowsWslProxy: false,
    discoverDockerContexts: false,
    candidateHosts: [],
    dockerodeClass: fakeDockerodeClass()
  });
  assert.equal(wslEngine.dockerHost.kind, 'tcp');
  assert.equal(wslEngine.dockerHost.host, '127.0.0.1');
  assert.equal(wslEngine.dockerHost.port, 23750);
  assert.equal(wslEngine.dockerFlavor, 'wsl_engine');
});

test('DockerInterface prepares the built-in Windows WSL endpoint before probing', async () => {
  const preparedHosts = [];
  let prepared = false;
  class FakeDockerode {
    constructor(options = {}) {
      this.options = options;
    }

    async ping() {
      const tcpHost = this.options.host ? `${this.options.host}:${this.options.port || 2375}` : '';
      if (prepared && tcpHost === '127.0.0.1:23750') return true;
      const error = new Error('Docker endpoint is not reachable');
      error.code = 'ECONNREFUSED';
      throw error;
    }

    async version() {
      return { Version: 'test' };
    }
  }

  const env = await DockerInterface.detectEnvironment({
    platform: 'win32',
    timeoutMs: 250,
    discoverDockerContexts: false,
    candidateHosts: [
      { provider: 'wsl_engine', label: 'Agent Zero local runtime', dockerHost: 'tcp://127.0.0.1:23750', source: 'known_socket' }
    ],
    prepareDockerHost: async (hostInfo) => {
      prepared = true;
      preparedHosts.push(hostInfo.raw);
    },
    dockerodeClass: FakeDockerode
  });

  assert.deepEqual(preparedHosts, ['tcp://127.0.0.1:23750']);
  assert.equal(env.dockerAvailable, true);
  assert.equal(env.dockerFlavor, 'wsl_engine');
  assert.equal(env.runtimeCandidates[0].available, true);
});

test('DockerInterface checks only running WSL distros when another runtime is reachable', async () => {
  const preparedHosts = [];
  const env = await DockerInterface.detectEnvironment({
    platform: 'win32',
    timeoutMs: 250,
    discoverDockerContexts: false,
    candidateHosts: [
      { provider: 'docker_desktop', label: 'Docker Desktop', dockerHost: 'npipe:////./pipe/docker_engine', source: 'known_socket' },
      { provider: 'wsl_engine', label: 'Agent Zero local runtime', dockerHost: 'tcp://127.0.0.1:23750', source: 'known_socket' }
    ],
    prepareDockerHost: async (hostInfo, options) => {
      assert.equal(options.runningOnly, true);
      preparedHosts.push(hostInfo.raw);
    },
    dockerodeClass: fakeDockerodeClass(['//./pipe/docker_engine'])
  });

  assert.deepEqual(preparedHosts, ['tcp://127.0.0.1:23750']);
  assert.equal(env.dockerAvailable, true);
  assert.equal(env.dockerFlavor, 'docker_desktop');
});

test('explicit socket probes and operations ignore inherited TCP transport defaults', async () => {
  const keys = ['DOCKER_HOST', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH', 'DOCKER_PATH_PREFIX'];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    process.env.DOCKER_HOST = 'tcp://127.0.0.1:2376';
    process.env.DOCKER_TLS_VERIFY = '1';
    process.env.DOCKER_PATH_PREFIX = '/unrelated';
    delete process.env.DOCKER_CERT_PATH;
    for (const [kind, socketPath] of [['npipe', '//./pipe/docker_engine'], ['unix', '/var/run/docker.sock']]) {
      const adapter = new DockerodeDocker({ env: { dockerHost: { kind, socketPath } } });
      assert.equal(adapter.docker.modem.host, null);
      assert.equal(adapter.docker.modem.socketPath, socketPath);
      assert.equal(adapter.docker.modem.protocol, 'http');
      assert.equal(adapter.docker.modem.pathPrefix, '/');
    }
    class ProbeDockerode extends Dockerode {
      async ping() { assert.equal(this.modem.host, null); assert.equal(this.modem.protocol, 'http'); }
      async version() { return { Version: '29.0' }; }
      async info() { assert.equal(this.modem.socketPath, '//./pipe/docker_engine'); return { ID: 'desktop-daemon' }; }
    }
    const result = await DockerInterface.detectEnvironment({
      platform: 'win32', env: {}, discoverDockerContexts: false, enableWindowsWslProxy: false,
      candidateHosts: ['npipe:////./pipe/docker_engine'], dockerodeClass: ProbeDockerode
    });
    assert.equal(result.dockerAvailable, true);
    assert.equal(result.runtimeCandidates[0].daemonId, 'desktop-daemon');
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test('Desktop start waits for its Docker API before returning an endpoint', async (t) => {
  let probes = 0;
  t.mock.method(DockerInterface, 'detectEnvironment', async (options) => {
    assert.equal(options.dockerHost, 'npipe:////./pipe/docker_engine');
    assert.deepEqual(options.candidateHosts, []);
    assert.equal(options.discoverDockerContexts, false);
    assert.equal(options.enableWindowsWslProxy, false);
    return { dockerAvailable: ++probes > 1 };
  });
  const runtime = new WindowsWslRuntime({
    managedDir: os.tmpdir(), isWindowsServer: false,
    runCommand: fakeWindowsCommandRunner({ dockerDesktopPath: 'C:\\Docker Desktop.exe' })
  });
  const result = await runtime.start({ mode: 'docker_desktop' });
  assert.equal(probes, 2);
  assert.equal(result.endpoint.dockerHost, 'npipe:////./pipe/docker_engine');
});

test('DockerInterface discovers a running independent WSL Engine beside Desktop', async () => {
  let prepared = false;
  class FakeDockerode extends fakeDockerodeClass(['//./pipe/docker_engine', '127.0.0.1:23750']) {
    async ping() {
      if (this.options.host && !prepared) throw Object.assign(new Error('No bridge yet'), { code: 'ECONNREFUSED' });
      return super.ping();
    }
  }
  const env = await DockerInterface.detectEnvironment({
    platform: 'win32', timeoutMs: 250, discoverDockerContexts: false,
    candidateHosts: [
      { provider: 'docker_desktop', dockerHost: 'npipe:////./pipe/docker_engine', source: 'known_socket' },
      { provider: 'wsl_engine', dockerHost: 'tcp://127.0.0.1:23750', source: 'known_socket' }
    ],
    prepareDockerHost: async (_host, options) => { assert.equal(options.runningOnly, true); prepared = true; },
    dockerodeClass: FakeDockerode
  });
  assert.equal(new Set(env.runtimeCandidates.filter(c => c.available).map(c => c.daemonId)).size, 2);
  assert.equal(env.dockerFlavor, 'docker_desktop');
});

test('DockerInterface selects a single available native endpoint without extra choices', async () => {
  const env = await DockerInterface.detectEnvironment({
    platform: 'linux',
    homeDir: '/home/a0',
    runtimeDir: '/run/user/1000',
    discoverDockerContexts: false,
    candidateHosts: [
      { provider: 'docker_engine', label: 'Docker Engine', dockerHost: 'unix:///var/run/docker.sock' }
    ],
    dockerodeClass: fakeDockerodeClass(['/var/run/docker.sock'])
  });

  assert.equal(env.dockerAvailable, true);
  assert.equal(env.dockerHost.socketPath, '/var/run/docker.sock');
  assert.equal(env.runtimeCandidates.length, 1);
  assert.equal(env.runtimeCandidates[0].available, true);
  assert.equal(env.runtimeCandidates[0].isSelected, true);
});

test('DockerInterface dedupes endpoints and selects the highest-priority reachable runtime', async () => {
  const env = await DockerInterface.detectEnvironment({
    platform: 'darwin',
    homeDir: '/Users/a0',
    discoverDockerContexts: false,
    candidateHosts: [
      { provider: 'orbstack', label: 'OrbStack', dockerHost: 'unix:///Users/a0/.orbstack/run/docker.sock', priority: 50 },
      { provider: 'orbstack', label: 'OrbStack duplicate', dockerHost: 'unix:///Users/a0/.orbstack/run/docker.sock', priority: 70 },
      { provider: 'rancher_desktop', label: 'Rancher Desktop', dockerHost: 'unix:///Users/a0/.rd/docker.sock', priority: 60 }
    ],
    dockerodeClass: fakeDockerodeClass([
      '/Users/a0/.orbstack/run/docker.sock',
      '/Users/a0/.rd/docker.sock'
    ])
  });

  assert.equal(env.dockerAvailable, true);
  assert.equal(env.dockerFlavor, 'orbstack');
  assert.equal(env.runtimeCandidates.length, 2);
  assert.deepEqual(env.runtimeCandidates.filter((candidate) => candidate.available).map((candidate) => candidate.label), [
    'OrbStack',
    'Rancher Desktop'
  ]);
  assert.equal(env.runtimeCandidates.find((candidate) => candidate.label === 'OrbStack')?.isSelected, true);
});

test('DockerInterface preserves endpoint aliases while exposing their shared daemon identity', async () => {
  const desktopContext = '/Users/a0/.docker/context.sock';
  const desktopSocket = '/Users/a0/.docker/run/docker.sock';
  const orbStackSocket = '/Users/a0/.orbstack/run/docker.sock';
  const unidentifiedSocket = '/Users/a0/.docker/unknown.sock';
  const env = await DockerInterface.detectEnvironment({
    platform: 'darwin',
    homeDir: '/Users/a0',
    discoverDockerContexts: false,
    candidateHosts: [
      { provider: 'docker_desktop', label: 'desktop-linux', dockerHost: `unix://${desktopContext}`, priority: 20 },
      { provider: 'docker_desktop', label: 'Docker Desktop', dockerHost: `unix://${desktopSocket}`, priority: 50 },
      { provider: 'orbstack', label: 'OrbStack', dockerHost: `unix://${orbStackSocket}`, priority: 60 },
      { provider: 'docker_engine', label: 'Unknown runtime', dockerHost: `unix://${unidentifiedSocket}`, priority: 70 }
    ],
    dockerodeClass: fakeDockerodeClass(
      [desktopContext, desktopSocket, orbStackSocket, unidentifiedSocket],
      {
        [desktopContext]: 'desktop-daemon',
        [desktopSocket]: 'desktop-daemon',
        [orbStackSocket]: 'orbstack-daemon',
        [unidentifiedSocket]: null
      }
    )
  });

  assert.equal(env.runtimeCandidates.length, 4);
  assert.equal(env.runtimeCandidates[0].daemonId, 'desktop-daemon');
  assert.equal(env.runtimeCandidates[1].daemonId, 'desktop-daemon');
  assert.equal(env.runtimeCandidates[2].daemonId, 'orbstack-daemon');
  assert.equal(env.runtimeCandidates[3].daemonId, null);
});

test('DockerInterface falls back when a persisted runtime endpoint is stale', async () => {
  const env = await DockerInterface.detectEnvironment({
    platform: 'linux',
    runtimePreference: {
      id: 'runtime-stale',
      label: 'Old runtime',
      provider: 'docker_engine',
      dockerHost: 'unix:///tmp/missing-docker.sock'
    },
    discoverDockerContexts: false,
    candidateHosts: [
      { provider: 'docker_engine', label: 'Docker Engine', dockerHost: 'unix:///var/run/docker.sock' }
    ],
    dockerodeClass: fakeDockerodeClass(['/var/run/docker.sock'])
  });

  assert.equal(env.dockerAvailable, true);
  assert.equal(env.dockerHost.socketPath, '/var/run/docker.sock');
  assert.equal(env.runtimeCandidates.find((candidate) => candidate.id === 'runtime-stale')?.available, false);
  assert.equal(env.runtimeCandidates.find((candidate) => candidate.label === 'Docker Engine')?.isSelected, true);
});

test('DockerInterface falls back without forgetting the preferred runtime', async () => {
  const options = {
    platform: 'darwin',
    runtimePreference: {
      id: 'runtime-docker-desktop',
      label: 'Docker Desktop',
      provider: 'docker_desktop',
      dockerHost: 'unix:///Users/a0/.docker/run/docker.sock'
    },
    discoverDockerContexts: false,
    candidateHosts: [
      { provider: 'docker_desktop', label: 'Docker Desktop', dockerHost: 'unix:///Users/a0/.docker/run/docker.sock' },
      { provider: 'orbstack', label: 'OrbStack', dockerHost: 'unix:///Users/a0/.orbstack/run/docker.sock' }
    ]
  };

  const fallback = await DockerInterface.detectEnvironment({
    ...options,
    dockerodeClass: fakeDockerodeClass(['/Users/a0/.orbstack/run/docker.sock'])
  });
  assert.equal(fallback.dockerFlavor, 'orbstack');
  assert.equal(fallback.runtimeCandidates.find((candidate) => candidate.source === 'preference')?.available, false);

  const recovered = await DockerInterface.detectEnvironment({
    ...options,
    dockerodeClass: fakeDockerodeClass([
      '/Users/a0/.docker/run/docker.sock',
      '/Users/a0/.orbstack/run/docker.sock'
    ])
  });
  assert.equal(recovered.dockerFlavor, 'docker_desktop');
  assert.equal(recovered.runtimeCandidates.find((candidate) => candidate.source === 'preference')?.isSelected, true);
});

test('DockerInterface parses Docker context endpoints into provider-labeled candidates', async () => {
  const env = await DockerInterface.detectEnvironment({
    platform: 'darwin',
    homeDir: '/Users/a0',
    candidateHosts: [],
    dockerContexts: [
      {
        Name: 'orbstack',
        Current: true,
        Endpoints: { docker: { Host: 'unix:///Users/a0/.orbstack/run/docker.sock' } }
      },
      {
        Name: 'rancher-desktop',
        Endpoints: { docker: { Host: 'unix:///Users/a0/.rd/docker.sock' } }
      }
    ],
    dockerodeClass: fakeDockerodeClass(['/Users/a0/.orbstack/run/docker.sock'])
  });

  assert.equal(env.dockerAvailable, true);
  assert.deepEqual(env.runtimeCandidates.map((candidate) => candidate.provider), ['orbstack', 'rancher_desktop']);
  assert.equal(env.runtimeCandidates[0].label, 'orbstack (current)');
  assert.equal(env.runtimeCandidates[0].isSelected, true);
  assert.equal(env.runtimeCandidates[1].available, false);
});

test('DockerInterface only accepts Podman when its Docker-compatible API responds', async () => {
  const unavailable = await DockerInterface.detectEnvironment({
    platform: 'linux',
    runtimeDir: '/run/user/1000',
    discoverDockerContexts: false,
    candidateHosts: [
      { provider: 'podman', label: 'Podman', dockerHost: 'unix:///run/user/1000/podman/podman.sock' }
    ],
    dockerodeClass: fakeDockerodeClass()
  });

  assert.equal(unavailable.dockerAvailable, false);
  assert.equal(unavailable.runtimeCandidates[0].provider, 'podman');
  assert.equal(unavailable.runtimeCandidates[0].available, false);

  const available = await DockerInterface.detectEnvironment({
    platform: 'linux',
    runtimeDir: '/run/user/1000',
    discoverDockerContexts: false,
    candidateHosts: [
      { provider: 'podman', label: 'Podman', dockerHost: 'unix:///run/user/1000/podman/podman.sock' }
    ],
    dockerodeClass: fakeDockerodeClass(['/run/user/1000/podman/podman.sock'])
  });

  assert.equal(available.dockerAvailable, true);
  assert.equal(available.dockerFlavor, 'podman');
  assert.equal(available.runtimeCandidates[0].isSelected, true);
});

test('WindowsWslDockerProxy keepalive holds the selected WSL distro open', { skip: process.platform !== 'win32' }, () => {
  stopWindowsWslKeepAlive();
  const calls = [];
  const child = new FakeChildProcess();
  const spawnCommand = (cmd, args, options) => {
    calls.push({ cmd, args, options });
    return child;
  };

  try {
    const first = ensureWindowsWslKeepAlive({ distro: 'Ubuntu', spawnCommand });
    const second = ensureWindowsWslKeepAlive({ distro: 'Ubuntu', spawnCommand });

    assert.deepEqual(first, { started: true, reused: false, distro: 'Ubuntu' });
    assert.deepEqual(second, { started: true, reused: true, distro: 'Ubuntu' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cmd, 'wsl.exe');
    assert.deepEqual(calls[0].args.slice(0, 2), ['-d', 'Ubuntu']);
    assert.ok(calls[0].args.includes('-u'));
    assert.ok(calls[0].args.includes('root'));
    assert.ok(calls[0].args.includes('--exec'));
    assert.ok(calls[0].args.includes('sh'));
    assert.match(calls[0].args.at(-2), /sleep 2147483647/);
    assert.match(calls[0].args.at(-2), /kill "\$sleep_pid"/);
    assert.equal(calls[0].args.at(-1), 'a0-launcher-wsl-keepalive');
    assert.deepEqual(calls[0].options.stdio, 'ignore');
    assert.equal(calls[0].options.windowsHide, true);
    assert.equal(child.unrefCalled, true);
  } finally {
    stopWindowsWslKeepAlive();
  }

  assert.equal(child.killed, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].cmd, 'wsl.exe');
  assert.deepEqual(calls[1].args.slice(0, 2), ['-d', 'Ubuntu']);
  assert.match(calls[1].args.at(-1), /pkill -TERM/);
  assert.match(calls[1].args.at(-1), /a0-launcher-wsl-\[k\]eepalive/);
  assert.deepEqual(calls[1].options.stdio, 'ignore');
  assert.equal(calls[1].options.windowsHide, true);
  assert.equal(calls[1].options.detached, true);
});

function fakeDockerodeClass(availableSocketPaths = [], daemonIds = {}) {
  const available = new Set(availableSocketPaths);
  return class FakeDockerode {
    constructor(options = {}) {
      this.options = options;
    }

    async ping() {
      const socketPath = this.options.socketPath || '';
      const tcpHost = this.options.host ? `${this.options.host}:${this.options.port || 2375}` : '';
      if (available.has(socketPath) || available.has(tcpHost)) return true;
      const error = new Error('Docker endpoint is not reachable');
      error.code = socketPath ? 'ENOENT' : 'ECONNREFUSED';
      throw error;
    }

    async version() {
      return { Version: 'test' };
    }

    async info() {
      const endpoint = this.options.socketPath || (this.options.host ? `${this.options.host}:${this.options.port || 2375}` : '');
      if (Object.prototype.hasOwnProperty.call(daemonIds, endpoint)) return { ID: daemonIds[endpoint] };
      return { ID: `daemon-${availableSocketPaths.indexOf(endpoint) + 1}` };
    }
  };
}

test('selectLatestDockerCliAsset chooses the newest static macOS Docker CLI tarball', () => {
  const html = `
    <a href="docker-29.4.2.tgz">docker-29.4.2.tgz</a>
    <a href="docker-29.4.2-2.tgz">docker-29.4.2-2.tgz</a>
    <a href="docker-29.5.2.tgz">docker-29.5.2.tgz</a>
    <a href="docker-29.5.3.tgz">docker-29.5.3.tgz</a>
    <a href="notes.txt">notes.txt</a>
  `;

  assert.deepEqual(
    selectLatestDockerCliAsset('https://download.docker.com/mac/static/stable/aarch64/', html),
    {
      name: 'docker-29.5.3.tgz',
      version: '29.5.3',
      url: 'https://download.docker.com/mac/static/stable/aarch64/docker-29.5.3.tgz'
    }
  );
});

test('selectLatestDockerCliAsset returns null when the index has no Docker CLI tarballs', () => {
  assert.equal(
    selectLatestDockerCliAsset('https://download.docker.com/mac/static/stable/aarch64/', '<html></html>'),
    null
  );
});

test('LinuxEngineRuntime assess allows passwordless sudo when pkexec is absent', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  try {
    const runtime = new LinuxEngineRuntime({
      managedDir,
      isRoot: false,
      runCommand: fakeLinuxCommandRunner({
        binaries: ['apt-get'],
        passwordlessSudo: true
      })
    });

    const assessment = await runtime.assess();

    assert.equal(assessment.state, 'not_provisioned');
    assert.equal(assessment.packageManager, 'apt');
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('LinuxEngineRuntime start reports the endpoint selected by the user action', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  try {
    const runtime = new LinuxEngineRuntime({
      managedDir,
      isRoot: false,
      probeNativeSocket: async () => 'OK',
      runCommand: fakeLinuxCommandRunner({ passwordlessSudo: true })
    });

    const result = await runtime.start();

    assert.equal(result.endpoint.dockerHost, 'unix:///var/run/docker.sock');
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('LinuxEngineRuntime starts installed Docker Desktop without privileged native Engine setup', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  const calls = [];
  const privilegedScripts = [];
  const desktopSocket = `${os.homedir()}/.docker/desktop/docker.sock`;
  try {
    const runtime = new LinuxEngineRuntime({
      managedDir,
      isRoot: false,
      probeNativeSocket: async (socketPath) => socketPath === desktopSocket ? 'OK' : 'ENOENT',
      runCommand: fakeLinuxCommandRunner({
        binaries: ['docker'],
        dockerDesktopInstalled: true,
        passwordlessSudo: true,
        privilegedScripts,
        calls
      })
    });

    const assessment = await runtime.assess();
    const result = await runtime.start();

    assert.equal(assessment.state, 'engine_stopped');
    assert.equal(assessment.mode, 'docker_desktop');
    assert.equal(result.endpoint.dockerHost, `unix://${desktopSocket}`);
    assert.ok(calls.some(({ cmd, args }) => cmd === 'systemctl' && args?.join(' ') === '--user start docker-desktop'));
    assert.deepEqual(privilegedScripts, []);
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('LinuxEngineRuntime can start Docker Desktop while native Engine is ready', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  const desktopSocket = `${os.homedir()}/.docker/desktop/docker.sock`;
  try {
    const runtime = new LinuxEngineRuntime({
      managedDir,
      isRoot: false,
      probeNativeSocket: async () => 'OK',
      runCommand: fakeLinuxCommandRunner({
        binaries: ['docker'],
        dockerDesktopInstalled: true
      })
    });

    assert.equal((await runtime.assess()).state, 'ready');
    assert.equal((await runtime.assessDockerDesktop()).mode, 'docker_desktop');
    const result = await runtime.start({ mode: 'docker_desktop' });
    assert.equal(result.endpoint.dockerHost, `unix://${desktopSocket}`);
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('LinuxEngineRuntime assess requires manual install without pkexec or passwordless sudo', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  try {
    const runtime = new LinuxEngineRuntime({
      managedDir,
      isRoot: false,
      username: 'a0user',
      runCommand: fakeLinuxCommandRunner({
        binaries: ['apt-get'],
        passwordlessSudo: false
      })
    });

    const assessment = await runtime.assess();

    assert.equal(assessment.state, 'manual_install');
    assert.equal(assessment.packageManager, 'apt');
    assert.match(assessment.detail, /authentication dialog or passwordless sudo/i);
    assert.match(assessment.manualCommand, /apt-get update/);
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('LinuxEngineRuntime provision composes install, start, and docker group access', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  const privilegedScripts = [];
  try {
    const runtime = new LinuxEngineRuntime({
      managedDir,
      isRoot: false,
      username: 'a0user',
      probeNativeSocket: async () => 'EACCES',
      runCommand: fakeLinuxCommandRunner({
        binaries: ['apt-get'],
        passwordlessSudo: true,
        privilegedScripts
      })
    });

    await assert.rejects(
      () => runtime.provision(),
      (error) => error?.code === 'RUNTIME_NEEDS_RELOGIN'
    );

    assert.equal(privilegedScripts.length, 1);
    assert.match(privilegedScripts[0], /apt-get update/);
    assert.match(privilegedScripts[0], /systemctl enable --now docker/);
    assert.doesNotMatch(privilegedScripts[0], /then exit 0/);
    assert.match(privilegedScripts[0], /usermod -aG docker 'a0user'/);
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('LinuxEngineRuntime assess offers docker group repair when Docker is installed without access', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  try {
    const runtime = new LinuxEngineRuntime({
      managedDir,
      isRoot: false,
      username: 'a0user',
      probeNativeSocket: async () => 'EACCES',
      runCommand: fakeLinuxCommandRunner({
        binaries: ['docker'],
        groups: ['a0user'],
        passwordlessSudo: true
      })
    });

    const assessment = await runtime.assess();

    assert.equal(assessment.state, 'needs_group_membership');
    assert.match(assessment.detail, /needs Docker access/i);
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

test('LinuxEngineRuntime assess reports relogin when docker group membership is already recorded', async () => {
  const managedDir = await mkdtemp(path.join(os.tmpdir(), 'a0-runtime-'));
  try {
    const runtime = new LinuxEngineRuntime({
      managedDir,
      isRoot: false,
      username: 'a0user',
      probeNativeSocket: async () => 'EACCES',
      runCommand: fakeLinuxCommandRunner({
        binaries: ['docker'],
        groups: ['a0user', 'docker'],
        passwordlessSudo: true
      })
    });

    const assessment = await runtime.assess();

    assert.equal(assessment.state, 'needs_relogin');
  } finally {
    await rm(managedDir, { recursive: true, force: true });
  }
});

function fakeLinuxCommandRunner({
  binaries = [],
  groups = [],
  passwordlessSudo = false,
  privilegedScripts = [],
  dockerDesktopInstalled = false,
  calls = []
} = {}) {
  const present = new Set(binaries);
  return async (cmd, args) => {
    calls.push({ cmd, args: Array.isArray(args) ? [...args] : args });
    if (cmd === 'sh' && args?.[0] === '-c') {
      const match = String(args[1] || '').match(/^command -v ([A-Za-z0-9_.-]+)$/);
      if (match) {
        const binary = match[1];
        return {
          code: present.has(binary) ? 0 : 1,
          stdout: present.has(binary) ? `/usr/bin/${binary}\n` : '',
          stderr: ''
        };
      }
    }
    if (cmd === 'sudo' && args?.[0] === '-n' && args?.[1] === 'true') {
      return { code: passwordlessSudo ? 0 : 1, stdout: '', stderr: '' };
    }
    if (cmd === 'sudo' && args?.[0] === '-n' && args?.[1] === 'sh' && args?.[2] === '-c') {
      privilegedScripts.push(String(args[3] || ''));
      return { code: 0, stdout: '', stderr: '' };
    }
    if (cmd === 'id' && args?.[0] === '-nG') {
      return { code: 0, stdout: `${groups.join(' ')}\n`, stderr: '' };
    }
    if (cmd === 'systemctl' && args?.[0] === '--user' && args?.[1] === 'show') {
      return dockerDesktopInstalled
        ? { code: 0, stdout: 'loaded\n', stderr: '' }
        : { code: 1, stdout: 'not-found\n', stderr: '' };
    }
    if (cmd === 'systemctl' && args?.[0] === '--user' && args?.[1] === 'start') {
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: '' };
  };
}

class FakeChildProcess extends EventEmitter {
  killed = false;
  unrefCalled = false;

  unref() {
    this.unrefCalled = true;
  }

  kill() {
    this.killed = true;
    this.emit('close', null);
  }
}

function fakeWindowsCommandRunner({
  binaries = [],
  calls = [],
  elevatedExitCode = 0,
  features = {},
  productType = 3,
  wslList = '',
  dockerDesktopPath = '',
  wslImportDistroCode = 0,
  wslDockerInstallCode = 0,
  wslDockerInstalled = false,
  wslDockerReady = false,
  wslPythonInstalled = true
} = {}) {
  const present = new Set(binaries);
  return async (cmd, args, options = {}) => {
    calls.push({ cmd, args: Array.isArray(args) ? [...args] : args, options });
    if (cmd === 'where.exe') {
      const binary = args?.[0] || '';
      return {
        code: present.has(binary) ? 0 : 1,
        stdout: present.has(binary) ? `C:\\Windows\\System32\\${binary}\r\n` : '',
        stderr: ''
      };
    }
    if (cmd === 'powershell.exe') {
      const script = String(args?.[args.length - 1] || '');
      if (/Start-Process/.test(script) && /-Verb RunAs/.test(script)) {
        options.onLine?.('A0_WSL_SETUP_STARTED');
        return { code: elevatedExitCode, stdout: '', stderr: '' };
      }
      if (/Win32_OperatingSystem\)\.ProductType/.test(script)) {
        return { code: 0, stdout: `${productType}\r\n`, stderr: '' };
      }
      if (/Docker Desktop\.exe/.test(script)) {
        return { code: 0, stdout: dockerDesktopPath ? `${dockerDesktopPath}\r\n` : '', stderr: '' };
      }
      const featureMatch = script.match(/FeatureName '([^']+)'/);
      if (featureMatch) {
        const state = features[featureMatch[1]] || 'Unknown';
        return { code: 0, stdout: `${state}\r\n`, stderr: '' };
      }
    }
    if (cmd === 'wsl.exe' && args?.[0] === '-l') {
      return { code: 0, stdout: wslList, stderr: '' };
    }
    if (cmd === 'wsl.exe' && args?.[0] === '--import') {
      return { code: wslImportDistroCode, stdout: '', stderr: '' };
    }
    if (cmd === 'wsl.exe' && args?.[0] === '--terminate') {
      return { code: 0, stdout: '', stderr: '' };
    }
    if (cmd === 'wsl.exe' && args?.includes('--exec')) {
      const script = String(args?.[args.length - 1] || '');
      if (args?.includes('-u') && args?.includes('root')) {
        if (/docker-ce docker-ce-cli containerd\.io/.test(script)) {
          return { code: wslDockerInstallCode, stdout: '', stderr: '' };
        }
        if (/apt-get install -y python3/.test(script)) {
          return { code: 0, stdout: '', stderr: '' };
        }
        if (/systemctl start docker|service docker start|dockerd >\/tmp\/a0-dockerd\.log/.test(script)) {
          return { code: 0, stdout: '', stderr: '' };
        }
      }
      if (/command -v docker/.test(script)) {
        return { code: wslDockerInstalled ? 0 : 1, stdout: wslDockerInstalled ? '/usr/bin/docker\n' : '', stderr: '' };
      }
      if (/command -v dockerd/.test(script)) {
        return { code: wslDockerInstalled ? 0 : 1, stdout: wslDockerInstalled ? '/usr/bin/dockerd\n' : '', stderr: '' };
      }
      if (/command -v python3/.test(script)) {
        return { code: wslPythonInstalled ? 0 : 1, stdout: wslPythonInstalled ? '/usr/bin/python3\n' : '', stderr: '' };
      }
      if (/docker info/.test(script)) {
        return { code: wslDockerReady ? 0 : 1, stdout: '', stderr: '' };
      }
    }
    return { code: 1, stdout: '', stderr: '' };
  };
}
