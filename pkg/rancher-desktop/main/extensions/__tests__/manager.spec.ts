import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { jest } from '@jest/globals';

import mockModules from '@pkg/utils/testUtils/mockModules';

const spawnFile = jest.fn();

mockModules({
  // init() starts an rdctl process that waits for this test process to exit and
  // then kills its process group, which can include the rest of the test run.
  child_process:             { ...childProcess, spawn: jest.fn(() => ({ unref: jest.fn() })) },
  electron:                  undefined,
  '@pkg/main/ipcMain':       { getIpcMainProxy: () => ({ on: jest.fn(), handle: jest.fn() }) },
  '@pkg/utils/childProcess': { spawnFile },
  '@pkg/utils/logging':      undefined,
});

const { ExtensionManagerImpl } = await import('../manager');
const { ExtensionImpl } = await import('../extensions');
const { default: mainEvents } = await import('@pkg/main/mainEvents');
const { default: paths } = await import('@pkg/utils/paths');

describe('ExtensionManagerImpl', () => {
  describe('findBestVersion', () => {
    let subject: InstanceType<typeof ExtensionManagerImpl>;

    beforeEach(() => {
      subject = new ExtensionManagerImpl({ getTags: jest.fn() } as any, false);
    });

    test.each<[string[], string | RegExp | undefined]>([
      // Highest semver
      [['0.0.1', '0.0.3', '0.0.2'], '0.0.3'],
      // Use latest
      [['foo', 'latest', 'bar', 'xyzzy'], 'latest'],
      // No tags available
      [[], undefined],
      // Prefer proper semver over random numbers embedded in strings
      [['foo', 'chore23', '0.0.1'], '0.0.1'],
      // ... including with "v" prefix
      [['foo', 'chore23', 'v0.0.1'], 'v0.0.1'],
      // ... or "v." prefix
      [['foo', 'chore23', 'v.0.0.1'], 'v.0.0.1'],
      // If no semver, grab anything with numbers
      [['foo1', 'foo3', 'foo2'], 'foo3'],
    ])('%s => %s', async(versions, expected) => {
      jest.spyOn(subject.client, 'getTags').mockImplementation(() => {
        return Promise.resolve(new Set(versions));
      });
      if (expected === undefined) {
        await expect(subject['findBestVersion']('')).rejects.toThrow();
      } else if (typeof expected === 'string') {
        await expect(subject['findBestVersion']('')).resolves.toEqual(expected);
      } else {
        await expect(subject['findBestVersion']('')).resolves.toMatch(expected);
      }
    });
  });

  describe('uninstall with containerd', () => {
    const repo = 'docker/disk-usage-extension';
    const metadata = {
      icon: 'icon.svg',
      vm:   { image: 'web' },
      host: { 'x-rd-uninstall': { windows: 'cleanup', linux: 'cleanup', darwin: 'cleanup' } },
    };
    const settings = { application: { extensions: { allowed: { enabled: false, list: [] }, installed: { [repo]: '0.2.8' } } } } as any;
    const client = { runClient: jest.fn(), readFile: jest.fn<() => Promise<string>>(), composeDown: jest.fn() };
    let subject: InstanceType<typeof ExtensionManagerImpl>;
    let settingsWrite: jest.SpiedFunction<typeof mainEvents.emit>;
    let dir: string;

    beforeEach(async() => {
      jest.replaceProperty(paths, 'extensionRoot', await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rd-extensions-')));
      dir = new ExtensionImpl(repo, '0.2.8', client as any).dir;
      await fs.promises.mkdir(path.join(dir, 'compose'), { recursive: true });
      await fs.promises.writeFile(path.join(dir, 'version.txt'), '0.2.8');
      await fs.promises.writeFile(path.join(dir, 'metadata.json'), JSON.stringify(metadata));
      await fs.promises.writeFile(path.join(dir, 'compose', 'compose.yaml'), '{"services": {"web": {}}}');
      settingsWrite = jest.spyOn(mainEvents, 'emit').mockReturnValue(true);
      subject = new ExtensionManagerImpl(client as any, true);
      // jest.config.js replaces extension-data.yaml with an empty object, so the
      // real isSupported() would throw when it loops over the extensions.
      jest.spyOn(subject as any, 'isSupported').mockReturnValue(false);
    });

    afterEach(async() => {
      jest.restoreAllMocks();
      jest.clearAllMocks();
      await fs.promises.rm(path.dirname(dir), { recursive: true });
    });

    it('uninstalls a moby-only extension without reading its image', async() => {
      await subject.init(settings);

      expect(fs.existsSync(dir)).toBe(false);
      expect(settingsWrite).toHaveBeenCalledWith('settings-write', { application: { extensions: { installed: { [repo]: undefined } } } });
      expect(spawnFile).toHaveBeenCalledWith(path.join(dir, 'bin', 'cleanup'), [], expect.anything());
      expect(client.composeDown).toHaveBeenCalled();
      expect(client.readFile).not.toHaveBeenCalled();
    });

    it('keeps the setting when the uninstall fails', async() => {
      jest.spyOn(fs.promises, 'rm').mockRejectedValueOnce(new Error('file is in use'));
      await subject.init(settings);

      expect(settingsWrite).not.toHaveBeenCalledWith('settings-write', expect.anything());
    });

    it('stops the containers of an extension whose files are gone', async() => {
      await fs.promises.rm(dir, { recursive: true });
      client.readFile.mockResolvedValue(JSON.stringify(metadata));
      await new ExtensionImpl(repo, '0.2.8', client as any).uninstall();

      expect(client.composeDown).toHaveBeenCalled();
    });
  });

  describe('spawnStreaming', () => {
    let subject: InstanceType<typeof ExtensionManagerImpl>;
    let send: jest.Mock;
    let event: any;

    beforeEach(() => {
      subject = new ExtensionManagerImpl({ getTags: jest.fn() } as any, false);
      send = jest.fn();
      event = { senderFrame: { send } };
      jest.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('reports spawn failures to the extension', async() => {
      const error = new Error('spawn failed');

      jest.spyOn(subject as any, 'spawnHost').mockRejectedValue(error);

      await subject['spawnStreaming'](event, { command: ['foo'], execId: 'exec-1', scope: 'host' });

      expect(send).toHaveBeenCalledWith('extensions/spawn/error', 'exec-1', error);
    });

    it('reports unexpected scopes to the extension', async() => {
      await subject['spawnStreaming'](event, { command: ['foo'], execId: 'exec-2', scope: 'invalid' as any });

      expect(send).toHaveBeenCalledWith('extensions/spawn/error', 'exec-2', expect.objectContaining({ message: 'Unexpected scope invalid' }));
    });
  });
});
