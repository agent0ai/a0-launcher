import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import { DockerodeDocker } from './impl/DockerodeDocker.mjs';

test('pull extraction uses expanded byte totals and waits for layer completion', async () => {
  const docker = new DockerodeDocker({ imageRepo: 'agent0ai/agent-zero' });
  const id = 'abcdef123456';
  const events = [
    { status: 'Downloading', progressDetail: { current: 100, total: 100 } },
    { status: 'Download complete' },
    { status: 'Extracting', progressDetail: { current: 200, total: 1000 } },
    { status: 'Extracting', progressDetail: { current: 600, total: 1000 } },
    { status: 'Extracting', progressDetail: { current: 1000, total: 1000 } },
    { status: 'Pull complete' }
  ];
  docker.getRemoteLayerSizes = async () => ({ exists: true, totalBytes: 100, layersById: new Map([[id, 100]]) });
  docker.docker = {
    pull: (_ref, _options, callback) => callback(null, Readable.from([])),
    modem: { followProgress: (_stream, complete, progress) => {
      events.forEach((event) => progress({ id, ...event }));
      complete(null);
    } }
  };
  const updates = [];
  await docker.pullImage('agent0ai/agent-zero:latest', { onProgress: (event) => updates.push(event) });
  assert.deepEqual(updates.map((event) => event.downloadProgress), [99, 100, 100, 100, 100, 100]);
  assert.deepEqual(updates.map((event) => event.extractProgress), [0, 0, 20, 60, 99, 100]);
});

function tarArchiveForFile(name, text) {
  const data = Buffer.from(text, 'utf8');
  const header = Buffer.alloc(512);
  header.write(name, 0, Math.min(Buffer.byteLength(name), 100), 'utf8');
  header.write(data.length.toString(8), 124, 11, 'ascii');
  header[156] = '0'.charCodeAt(0);

  const paddedSize = Math.ceil(data.length / 512) * 512;
  return Buffer.concat([
    header,
    data,
    Buffer.alloc(paddedSize - data.length),
    Buffer.alloc(1024)
  ]);
}

function tarArchiveForEntries(entries) {
  const parts = [];
  for (const entry of entries) {
    const name = entry.name;
    const data = Buffer.from(entry.text || '', 'utf8');
    const header = Buffer.alloc(512);
    header.write(name, 0, Math.min(Buffer.byteLength(name), 100), 'utf8');
    header.write(data.length.toString(8), 124, 11, 'ascii');
    header[156] = entry.type === 'directory' ? '5'.charCodeAt(0) : '0'.charCodeAt(0);
    parts.push(header);
    parts.push(data);
    parts.push(Buffer.alloc(Math.ceil(data.length / 512) * 512 - data.length));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

test('listContainers formats UI URLs from selected public host port', async () => {
  const docker = new DockerodeDocker({ imageRepo: 'agent0ai/agent-zero' });
  docker.docker = {
    listContainers: async () => [
      {
        Id: 'container-id',
        Image: 'agent0ai/agent-zero:latest',
        Names: ['/agent-zero-latest'],
        Labels: {},
        State: 'running',
        Status: 'Up 2 minutes',
        Created: 1781760000,
        Ports: [
          { PrivatePort: 22, PublicPort: 32222, Type: 'tcp', IP: '127.0.0.1' },
          { PrivatePort: 80, PublicPort: 32080, Type: 'tcp', IP: '127.0.0.1' }
        ]
      }
    ]
  };

  const [container] = await docker.listContainers('agent0ai/agent-zero');

  assert.equal(container.uiUrl, 'http://127.0.0.1:32080/');
  assert.deepEqual(container.ports, [
    { privatePort: 22, publicPort: 32222, type: 'tcp', ip: '127.0.0.1' },
    { privatePort: 80, publicPort: 32080, type: 'tcp', ip: '127.0.0.1' }
  ]);
});

test('listContainers recovers containers whose original repo tag became dangling', async () => {
  const docker = new DockerodeDocker({ imageRepo: 'agent0ai/agent-zero' });
  const imageId = 'sha256:34a8092dabba63747b4c472a7af3e615315ab34e0ab115fddd85e4f613e50e7d';
  docker.docker = {
    listContainers: async () => [
      {
        Id: 'dangling-container-id',
        Image: '34a8092dabba',
        ImageID: imageId,
        Names: ['/agent-zero-ready'],
        Labels: {},
        State: 'running',
        Status: 'Up 2 minutes',
        Created: 1781760000,
        Ports: [
          { PrivatePort: 80, PublicPort: 32080, Type: 'tcp', IP: '127.0.0.1' }
        ]
      }
    ],
    getContainer: (containerId) => {
      assert.equal(containerId, 'dangling-container-id');
      return {
        inspect: async () => ({
          Image: imageId,
          Config: {
            Image: 'agent0ai/agent-zero:ready',
            Labels: {}
          }
        })
      };
    }
  };

  const [container] = await docker.listContainers('agent0ai/agent-zero');

  assert.equal(container.imageRef, 'agent0ai/agent-zero:ready');
  assert.equal(container.imageSummaryRef, '34a8092dabba');
  assert.equal(container.imageId, imageId);
  assert.equal(container.tag, 'ready');
  assert.equal(container.versionTag, 'ready');
  assert.equal(container.uiUrl, 'http://127.0.0.1:32080/');
});

test('listContainers ignores unrelated dangling containers after inspect', async () => {
  const docker = new DockerodeDocker({ imageRepo: 'agent0ai/agent-zero' });
  docker.docker = {
    listContainers: async () => [
      {
        Id: 'other-container-id',
        Image: '34a8092dabba',
        Names: ['/postgres-old'],
        Labels: {},
        State: 'running',
        Status: 'Up 2 minutes',
        Created: 1781760000,
        Ports: []
      }
    ],
    getContainer: (containerId) => {
      assert.equal(containerId, 'other-container-id');
      return {
        inspect: async () => ({
          Image: 'sha256:34a8092dabba63747b4c472a7af3e615315ab34e0ab115fddd85e4f613e50e7d',
          Config: {
            Image: 'postgres:16',
            Labels: {}
          }
        })
      };
    }
  };

  const containers = await docker.listContainers('agent0ai/agent-zero');

  assert.deepEqual(containers, []);
});

test('listContainers includes legacy Agent Zero install-script containers by label', async () => {
  const docker = new DockerodeDocker({ imageRepo: 'agent0ai/agent-zero' });
  docker.docker = {
    listContainers: async () => [
      {
        Id: 'legacy-container-id',
        Image: '34a8092dabba',
        Names: ['/agent-zero'],
        Labels: { 'ai.agent0.managed': 'true' },
        State: 'running',
        Status: 'Up 2 minutes',
        Created: 1781760000,
        Ports: []
      }
    ],
    getContainer: (containerId) => {
      assert.equal(containerId, 'legacy-container-id');
      return {
        inspect: async () => ({
          Image: 'sha256:34a8092dabba63747b4c472a7af3e615315ab34e0ab115fddd85e4f613e50e7d',
          Config: {
            Image: '34a8092dabba',
            Labels: { 'ai.agent0.managed': 'true' }
          }
        })
      };
    }
  };

  const [container] = await docker.listContainers('agent0ai/agent-zero');

  assert.equal(container.containerId, 'legacy-container-id');
  assert.equal(container.labels['ai.agent0.managed'], 'true');
});

test('listContainers recognizes Compose Agent Zero containers by their entrypoint', async () => {
  const docker = new DockerodeDocker({ imageRepo: 'agent0ai/agent-zero' });
  docker.docker = {
    listContainers: async () => [{
      Id: 'compose-container-id',
      Image: 'custom/agent-zero:latest',
      Names: ['/agent-zero'],
      Labels: {},
      Command: '"/exe/initialize.sh $BRANCH"',
      State: 'running',
      Status: 'Up 2 minutes',
      Created: 1781760000,
      Ports: [{ PrivatePort: 80, PublicPort: 32081, Type: 'tcp', IP: '0.0.0.0' }]
    }],
    getContainer: (containerId) => {
      assert.equal(containerId, 'compose-container-id');
      return {
        inspect: async () => ({
          Image: 'sha256:compose',
          Path: '/exe/initialize.sh',
          Config: { Image: 'custom/agent-zero:latest', Labels: {} }
        })
      };
    }
  };

  const [container] = await docker.listContainers('agent0ai/agent-zero');

  assert.equal(container.containerId, 'compose-container-id');
  assert.equal(container.imageRef, 'custom/agent-zero:latest');
  assert.equal(container.isBackendImage, false);
  assert.equal(container.uiUrl, 'http://127.0.0.1:32081/');
});

test('listContainers discovers unlabelled Tuxee Agent Zero instances by inspected startup arguments', async () => {
  const docker = new DockerodeDocker({ imageRepo: 'agent0ai/agent-zero' });
  const wrapper = '/exe/tuxee-entrypoint.sh';
  const args = ['--', wrapper, '/usr/local/bin/tuxee', 'serve', '--config', '/etc/tuxee/a0.json'];
  const imageId = 'sha256:' + 'a'.repeat(64);
  const cases = [
    { id: 'pinned', image: imageId, path: '/usr/bin/tini', args },
    { id: 'custom-tag', image: 'local/dev:latest', path: '/usr/bin/tini', args },
    { id: 'direct', image: 'local/dev:latest', path: wrapper, args: args.slice(2) },
    { id: 'other-config', image: imageId, path: '/usr/bin/tini', args: [...args.slice(0, -1), '/etc/tuxee/other.json'] },
    { id: 'generic-tini', image: imageId, path: '/usr/bin/tini', args: ['--', '/usr/bin/sleep', '60'] },
    { id: 'echo', image: 'local/dev:latest', path: '/bin/echo', args }
  ];
  docker.docker = {
    listContainers: async () => cases.map(({ id, image, path, args }) => ({
      Id: id, Image: image, Command: [path, ...args].join(' ')
    })),
    getContainer: (id) => ({
      inspect: async () => {
        const { image, path, args } = cases.find((entry) => entry.id === id);
        return { Path: path, Args: args, Config: { Image: image } };
      }
    })
  };

  const containers = await docker.listContainers();
  assert.deepEqual(containers.map((c) => c.containerId), ['pinned', 'custom-tag', 'direct']);
});

test('listLocalImages can discover tagged images from every local repository', async () => {
  const docker = new DockerodeDocker({ imageRepo: 'agent0ai/agent-zero' });
  docker.docker = {
    listImages: async () => [
      {
        Id: 'sha256:custom',
        RepoTags: ['my-agent-zero:dev', 'registry.local:5000/team/agent:latest'],
        RepoDigests: [],
        Size: 123,
        Created: 1781760000
      }
    ]
  };

  const images = await docker.listLocalImages();

  assert.deepEqual(images.map(({ imageRef, imageRepo, tag }) => ({ imageRef, imageRepo, tag })), [
    { imageRef: 'my-agent-zero:dev', imageRepo: 'my-agent-zero', tag: 'dev' },
    { imageRef: 'registry.local:5000/team/agent:latest', imageRepo: 'registry.local:5000/team/agent', tag: 'latest' }
  ]);
});

test('readContainerTextFile extracts text from a Docker archive', async () => {
  const docker = new DockerodeDocker({ imageRepo: 'agent0ai/agent-zero' });
  docker.docker = {
    getContainer: (containerId) => {
      assert.equal(containerId, 'container-id');
      return {
        getArchive: (options, callback) => {
          assert.deepEqual(options, { path: '/a0/.git/HEAD' });
          callback(null, Readable.from(tarArchiveForFile('HEAD', 'ref: refs/heads/ready\n')));
        }
      };
    }
  };

  const text = await docker.readContainerTextFile('container-id', '/a0/.git/HEAD', { maxBytes: 8192 });

  assert.equal(text, 'ref: refs/heads/ready\n');
});

test('readContainerTextFile returns null for missing paths', async () => {
  const docker = new DockerodeDocker({ imageRepo: 'agent0ai/agent-zero' });
  docker.docker = {
    getContainer: () => ({
      getArchive: (_options, callback) => {
        callback({ statusCode: 404 });
      }
    })
  };

  const text = await docker.readContainerTextFile('container-id', '/a0/.git/HEAD', { maxBytes: 8192 });

  assert.equal(text, null);
});

test('removeLocalImage preserves Docker in-use protection unless force is explicit', async () => {
  const calls = [];
  const docker = new DockerodeDocker({ imageRepo: 'agent0ai/agent-zero' });
  docker.docker = {
    getImage: (imageRef) => ({
      remove: (options, callback) => {
        calls.push([imageRef, options]);
        callback(null);
      }
    })
  };

  await docker.removeLocalImage('agent0ai/agent-zero:latest');
  await docker.removeLocalImage('agent0ai/agent-zero:latest', { force: true });

  assert.deepEqual(calls, [
    ['agent0ai/agent-zero:latest', { force: false }],
    ['agent0ai/agent-zero:latest', { force: true }]
  ]);
});

test('removeBindMountContents uses the existing image and always removes its helper', async () => {
  const calls = [];
  const docker = new DockerodeDocker({ imageRepo: 'agent0ai/agent-zero' });
  docker.docker = {
    createContainer: async (options) => {
      calls.push(['create', options]);
      return {
        start: async () => calls.push(['start']),
        wait: async () => ({ StatusCode: 0 }),
        remove: async (options) => calls.push(['remove', options])
      };
    }
  };

  const result = await docker.removeBindMountContents('sha256:image-id', '/tmp/a0-workspace');

  assert.deepEqual(result, { removed: true });
  assert.deepEqual(calls, [
    ['create', {
      Image: 'sha256:image-id',
      Entrypoint: ['/bin/sh', '-c'],
      Cmd: ['find /workspace -mindepth 1 -delete'],
      HostConfig: {
        NetworkMode: 'none',
        Mounts: [{ Type: 'bind', Source: '/tmp/a0-workspace', Target: '/workspace', ReadOnly: false }]
      }
    }],
    ['start'],
    ['remove', { force: true, v: true }]
  ]);
});

test('removeBindMountContents removes its helper after a cleanup failure', async () => {
  let removed = false;
  const docker = new DockerodeDocker({ imageRepo: 'agent0ai/agent-zero' });
  docker.docker = {
    createContainer: async () => ({
      start: async () => {},
      wait: async () => ({ StatusCode: 7 }),
      remove: async () => { removed = true; }
    })
  };

  await assert.rejects(
    docker.removeBindMountContents('sha256:image-id', '/tmp/a0-workspace'),
    /Workspace cleanup container failed/
  );
  assert.equal(removed, true);
});

test('copyContainerPathToContainer streams a container archive into another container', async () => {
  const archive = Readable.from(tarArchiveForFile('usr/marker.txt', 'hello'));
  const docker = new DockerodeDocker({ imageRepo: 'agent0ai/agent-zero' });
  const calls = [];
  docker.docker = {
    getContainer: (containerId) => {
      if (containerId === 'source-id') {
        return {
          getArchive: (options, callback) => {
            calls.push(['getArchive', options]);
            callback(null, archive);
          }
        };
      }
      if (containerId === 'target-id') {
        return {
          putArchive: (stream, options, callback) => {
            calls.push(['putArchive', options, stream === archive]);
            callback(null, {});
          }
        };
      }
      throw new Error(`unexpected container ${containerId}`);
    }
  };

  const result = await docker.copyContainerPathToContainer('source-id', '/a0/usr', 'target-id', '/a0');

  assert.deepEqual(result, { copied: true });
  assert.deepEqual(calls, [
    ['getArchive', { path: '/a0/usr' }],
    ['putArchive', { path: '/a0' }, true]
  ]);
});

test('writeContainerTextFile writes generated text archive to the parent path', async () => {
  const docker = new DockerodeDocker({ imageRepo: 'agent0ai/agent-zero' });
  const calls = [];
  docker.docker = {
    getContainer: (containerId) => {
      assert.equal(containerId, 'target-id');
      return {
        putArchive: (stream, options, callback) => {
          calls.push(['putArchive', options, typeof stream?.on === 'function']);
          callback(null, {});
        }
      };
    }
  };

  const result = await docker.writeContainerTextFile('target-id', '/a0/usr/.env', 'AUTH_LOGIN=dev1\n');

  assert.deepEqual(result, { written: true });
  assert.deepEqual(calls, [
    ['putArchive', { path: '/a0/usr' }, true]
  ]);
});

test('ensureContainerDirectory writes a directory archive to the parent path', async () => {
  const docker = new DockerodeDocker({ imageRepo: 'agent0ai/agent-zero' });
  const calls = [];
  docker.docker = {
    getContainer: (containerId) => {
      assert.equal(containerId, 'target-id');
      return {
        putArchive: (stream, options, callback) => {
          calls.push(['putArchive', options, typeof stream?.on === 'function']);
          callback(null, {});
        }
      };
    }
  };

  const result = await docker.ensureContainerDirectory('target-id', '/a0/usr/plugins');

  assert.deepEqual(result, { created: true });
  assert.deepEqual(calls, [
    ['putArchive', { path: '/a0/usr' }, true]
  ]);
});

test('listContainerDirectory returns immediate archive children', async () => {
  const archive = Readable.from(tarArchiveForEntries([
    { name: 'plugins/', type: 'directory' },
    { name: 'plugins/_model_config/', type: 'directory' },
    { name: 'plugins/_model_config/config.json', text: '{}' },
    { name: 'plugins/custom_plugin/', type: 'directory' },
    { name: 'plugins/AGENTS.md', text: 'docs' }
  ]));
  const docker = new DockerodeDocker({ imageRepo: 'agent0ai/agent-zero' });
  docker.docker = {
    getContainer: (containerId) => {
      assert.equal(containerId, 'source-id');
      return {
        getArchive: (options, callback) => {
          assert.deepEqual(options, { path: '/a0/usr/plugins' });
          callback(null, archive);
        }
      };
    }
  };

  const result = await docker.listContainerDirectory('source-id', '/a0/usr/plugins');

  assert.deepEqual(result, [
    { name: '_model_config', type: 'directory' },
    { name: 'AGENTS.md', type: 'file' },
    { name: 'custom_plugin', type: 'directory' }
  ]);
});
