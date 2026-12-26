/** @jest-environment node */

import fs from 'fs';
import os from 'os';
import path from 'path';

import { jest } from '@jest/globals';

import mainEvents from '@pkg/main/mainEvents';
import mockModules from '@pkg/utils/testUtils/mockModules';

const workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rd-desired-version-'));

const modules = mockModules({
  electron:             undefined,
  '@pkg/backend/lima':  { Action: {} },
  '@pkg/backend/wsl':   { Action: {} },
  '@pkg/utils/logging': undefined,
  '@pkg/utils/paths':   { cache: workDir, resources: workDir },
});

const { default: LimaKubernetesBackend } = await import('@pkg/backend/kube/lima');
const { default: WSLKubernetesBackend } = await import('@pkg/backend/kube/wsl');

const oldest = '1.98.0';
const listed = '1.99.0';
const unlisted = '1.99.1';

beforeAll(async() => {
  await fs.promises.writeFile(path.join(workDir, 'k3s-versions.json'), JSON.stringify({
    cacheVersion: 2, versions: [`v${ oldest }+k3s1`, `v${ listed }+k3s1`], channels: {},
  }));
});

afterAll(async() => {
  await fs.promises.rm(workDir, { recursive: true, force: true });
});

describe.each([
  ['lima', (vm: any) => new LimaKubernetesBackend('x86_64', vm)],
  ['wsl', (vm: any) => new WSLKubernetesBackend(vm)],
])('desiredVersion on %s', (_, createBackend) => {
  const writeSetting = jest.fn();
  let subject: any; // The tests use protected members.

  async function desiredVersion(version: string) {
    subject.cfg = { kubernetes: { version } };

    return (await subject.desiredVersion)?.version;
  }

  beforeEach(() => {
    writeSetting.mockReset();
    modules.electron.net.fetch.mockReset();
    subject = createBackend({ noModalDialogs: true, writeSetting });
    subject.k3sHelper.writeCache = () => Promise.resolve();
  });

  afterEach(() => {
    mainEvents.emit('update-network-status', true);
    // Each backend adds a listener.
    mainEvents.removeAllListeners('network-ready');
  });

  it.each(['online', 'offline'])('waits for the online list when the connectivity check says %s', async(status) => {
    const assets = ['k3s', 'k3s-airgap-images-amd64.tar', 'sha256sum-amd64.txt']
      .map(name => ({ name, browser_download_url: name }));

    modules.electron.net.fetch
      .mockResolvedValueOnce(new Response(JSON.stringify({ resourceType: 'channels' })))
      .mockResolvedValueOnce(new Response(JSON.stringify([{ tag_name: `v${ unlisted }+k3s1`, assets }])));
    subject.k3sHelper.networkReady();
    mainEvents.emit('update-network-status', status === 'online');

    expect(await desiredVersion(unlisted)).toEqual(unlisted);
    expect(writeSetting).not.toHaveBeenCalled();
  });

  // The network is never ready in this test, so the update cannot finish.
  it.each([[listed, listed], ['', oldest], ['1.25.3', oldest], ['1.99.1-rc1', oldest]])('does not wait for version "%s"', async(version, expected) => {
    expect(await desiredVersion(version)).toEqual(expected);
  });

  it('falls back when the update fails', async() => {
    modules.electron.net.fetch.mockRejectedValueOnce(new Error('network down'));
    subject.k3sHelper.networkReady();

    expect(await desiredVersion(unlisted)).toEqual(oldest);
    expect(writeSetting).toHaveBeenCalledWith({ kubernetes: { version: oldest } });
  });

  it('falls back when the update takes too long', async() => {
    subject.k3sHelper.updateWaitLimit = 10;

    expect(await desiredVersion(unlisted)).toEqual(oldest);
    expect(writeSetting).toHaveBeenCalledWith({ kubernetes: { version: oldest } });
  });
});
