import fs from 'fs';
import { mkdtemp, rm } from 'fs/promises';
import os from 'os';
import path from 'path';

import { jest } from '@jest/globals';

import { ContainerEngine } from '@pkg/config/settings';
import mainEvents from '@pkg/main/mainEvents';
import paths from '@pkg/utils/paths';
import mockModules from '@pkg/utils/testUtils/mockModules';

// The (mock) application directory.
let appDir = process.cwd();

const modules = mockModules({
  // Mock Electron.app.getAppPath() to return appDir.
  electron: {
    app: {
      isPackaged: false,
      getAppPath: () => appDir,
    },
  },
  // Mock fs.promises.readdir() for the default export.
  fs: {
    ...fs,
    promises: {
      ...fs.promises,
      readdir: jest.spyOn(fs.promises, 'readdir').mockImplementation((dir, encoding) => {
        expect(dir).toEqual(path.join(modules['@pkg/utils/paths'].resources, os.platform(), 'docker-cli-plugins'));
        expect(encoding).toEqual('utf-8');

        return Promise.resolve([]);
      }),
    },
  },
  '@pkg/utils/paths': {
    ...paths,
    resources: '',
  },
});

const { CheckerDockerCLISymlink } = await import('../dockerCliSymlinks');
const describeUnix = process.platform === 'win32' ? describe.skip : describe;
const describeWin32 = process.platform === 'win32' ? describe : describe.skip;

describeUnix(CheckerDockerCLISymlink, () => {
  const executable = 'test-executable';
  const cliPluginsDir = path.join(os.homedir(), '.docker', 'cli-plugins');
  const rdBinDir = path.join(os.homedir(), '.rd', 'bin');
  const rdBinExecutable = path.join(rdBinDir, executable);
  let appDirExecutable = '';

  beforeAll(async() => {
    appDir = await mkdtemp(path.join(os.tmpdir(), 'rd-diag-'));
    const resourcesDir = path.join(appDir, 'resources');

    await fs.promises.mkdir(resourcesDir);
    appDirExecutable = path.join(resourcesDir, os.platform(), 'docker-cli-plugins', executable);
    modules['@pkg/utils/paths'].resources = resourcesDir;
  });
  afterAll(async() => {
    await rm(appDir, { recursive: true, force: true });
  });

  it('should be applicable with the Moby container engine', async() => {
    const subject = new CheckerDockerCLISymlink(executable);

    jest.spyOn(mainEvents, 'invoke').mockImplementation(
      () => Promise.resolve({ containerEngine: { name: ContainerEngine.MOBY } }) as any,
    );

    await expect(subject.applicable()).resolves.toBeTruthy();
  });

  it('should not be applicable with the containerd container engine', async() => {
    const subject = new CheckerDockerCLISymlink(executable);

    jest.spyOn(mainEvents, 'invoke').mockImplementation(
      () => Promise.resolve({ containerEngine: { name: ContainerEngine.CONTAINERD } }) as any,
    );

    await expect(subject.applicable()).resolves.toBeFalsy();
  });

  it('should pass', async() => {
    const subject = new CheckerDockerCLISymlink(executable);

    jest.spyOn(subject, 'readlink').mockImplementationOnce((filepath, options) => {
      expect(options).toBeUndefined();
      expect(filepath).toEqual(path.join(cliPluginsDir, executable));

      return Promise.resolve(rdBinExecutable);
    }).mockImplementationOnce((filepath, options) => {
      expect(options).toBeUndefined();
      expect(filepath).toEqual(rdBinExecutable);

      return Promise.resolve(appDirExecutable);
    });
    jest.spyOn(subject, 'access').mockImplementation((filepath, mode) => {
      expect(filepath).toEqual(appDirExecutable);
      expect(mode).toEqual(fs.constants.X_OK);

      return Promise.resolve();
    });

    await expect(subject.check()).resolves.toEqual(expect.objectContaining({
      description: expect.stringMatching(new RegExp(`\`${ path.join('~/\\.docker/cli-plugins', executable) }\` is a symlink to \`${ appDirExecutable }\` through .*\.rd/bin/.*\.`)),
      passed:      true,
    }));
  });

  function wrongFirstLinkError(desc: string) {
    return new RegExp(`${ executable }\` should be a symlink to \`~/\\.rd/bin/${ executable }\`, ${ desc }\\.`);
  }

  function badFirstLinkError(desc: string) {
    return new RegExp(`${ executable }\` ${ desc }\\.\\s+It should be a symlink to \`~/\\.rd/bin/${ executable }\`\\.$`);
  }

  function badSecondLinkError(desc: string) {
    return new RegExp(`${ executable }\` should be a symlink to \`${ appDirExecutable }\`, ${ desc }\\.$`);
  }

  function problematicSecondLinkError(desc: string) {
    return new RegExp(`${ executable }\` is a symlink to \`${ appDirExecutable }\`, ${ desc }\\.`);
  }

  function intermediateFileNotSymlinkError(desc: string) {
    return new RegExp(
      `${ executable }\` ${ desc }\\. It should be a symlink to \`${ appDirExecutable }\`\\.`);
  }

  it('should catch missing link', async() => {
    const subject = new CheckerDockerCLISymlink(executable);

    jest.spyOn(subject, 'readlink').mockRejectedValue({ code: 'ENOENT' });
    jest.spyOn(subject, 'access');
    await expect(subject.check()).resolves.toEqual(expect.objectContaining({
      description: expect.stringMatching(badFirstLinkError('does not exist')),
      passed:      false,
    }));
    expect(jest.spyOn(subject, 'access')).not.toHaveBeenCalled();
  });

  it('should catch not a symlink', async() => {
    const subject = new CheckerDockerCLISymlink(executable);

    jest.spyOn(subject, 'readlink').mockRejectedValue({ code: 'EINVAL' });
    jest.spyOn(subject, 'access');
    await expect(subject.check()).resolves.toEqual(expect.objectContaining({
      description: expect.stringMatching(badFirstLinkError('is not a symlink')),
      passed:      false,
    }));
    expect(jest.spyOn(subject, 'access')).not.toHaveBeenCalled();
  });

  it('should catch generic errors', async() => {
    const subject = new CheckerDockerCLISymlink(executable);

    jest.spyOn(subject, 'readlink').mockRejectedValue({ code: 'EPONY' });
    jest.spyOn(subject, 'access');
    await expect(subject.check()).resolves.toEqual(expect.objectContaining({
      description: expect.stringMatching(badFirstLinkError('cannot be read')),
      passed:      false,
    }));
    expect(jest.spyOn(subject, 'access')).not.toHaveBeenCalled();
  });

  it('should catch incorrect link', async() => {
    const subject = new CheckerDockerCLISymlink(executable);

    jest.spyOn(subject, 'readlink')
      .mockResolvedValueOnce('/usr/bin/true')
      .mockRejectedValue({ code: 'EPONY' });
    jest.spyOn(subject, 'access');
    await expect(subject.check()).resolves.toEqual(expect.objectContaining({
      description: expect.stringMatching(wrongFirstLinkError('but points to `/usr/bin/true`')),
      passed:      false,
    }));
    expect(jest.spyOn(subject, 'access')).not.toHaveBeenCalled();
  });

  it('should catch incorrect second symlink', async() => {
    const subject = new CheckerDockerCLISymlink(executable);

    jest.spyOn(subject, 'readlink')
      .mockResolvedValueOnce(rdBinExecutable)
      .mockResolvedValueOnce('/usr/bin/true');
    jest.spyOn(subject, 'access');
    await expect(subject.check()).resolves.toEqual(expect.objectContaining({
      description: expect.stringMatching(badSecondLinkError('but points to `/usr/bin/true`')),
      passed:      false,
    }));
    expect(jest.spyOn(subject, 'access')).not.toHaveBeenCalled();
  });

  it('should catch nonexistent second symlink', async() => {
    const subject = new CheckerDockerCLISymlink(executable);

    jest.spyOn(subject, 'readlink')
      .mockResolvedValueOnce(rdBinExecutable)
      .mockResolvedValueOnce(appDirExecutable);
    jest.spyOn(subject, 'access')
      .mockRejectedValue({ code: 'ENOENT' });
    await expect(subject.check()).resolves.toEqual(expect.objectContaining({
      description: expect.stringMatching(problematicSecondLinkError('which does not exist')),
      passed:      false,
    }));
    expect(jest.spyOn(subject, 'access')).toHaveBeenCalledTimes(1);
  });

  it('should catch looping second symlink', async() => {
    const subject = new CheckerDockerCLISymlink(executable);

    jest.spyOn(subject, 'readlink')
      .mockResolvedValueOnce(rdBinExecutable)
      .mockResolvedValueOnce(appDirExecutable);
    jest.spyOn(subject, 'access')
      .mockRejectedValue({ code: 'ELOOP' });
    await expect(subject.check()).resolves.toEqual(expect.objectContaining({
      description: expect.stringMatching(intermediateFileNotSymlinkError('is a symlink with a loop')),
      passed:      false,
    }));
    expect(jest.spyOn(subject, 'access')).toHaveBeenCalledTimes(1);
  });

  it('should catch inaccessible second symlink', async() => {
    const subject = new CheckerDockerCLISymlink(executable);

    jest.spyOn(subject, 'readlink')
      .mockResolvedValueOnce(rdBinExecutable)
      .mockResolvedValueOnce(appDirExecutable);
    jest.spyOn(subject, 'access')
      .mockRejectedValue({ code: 'EACCES' });
    await expect(subject.check()).resolves.toEqual(expect.objectContaining({
      description: expect.stringMatching(problematicSecondLinkError('which is not executable')),
      passed:      false,
    }));
    expect(jest.spyOn(subject, 'access')).toHaveBeenCalledTimes(1);
  });

  it('should catch error reading second symlink', async() => {
    const subject = new CheckerDockerCLISymlink(executable);

    jest.spyOn(subject, 'readlink')
      .mockResolvedValueOnce(rdBinExecutable)
      .mockResolvedValueOnce(appDirExecutable);
    jest.spyOn(subject, 'access')
      .mockRejectedValue({ code: 'EPONY' });
    await expect(subject.check()).resolves.toEqual(expect.objectContaining({
      description: expect.stringMatching(problematicSecondLinkError('but cannot be read \\(EPONY\\)')),
      passed:      false,
    }));
    expect(jest.spyOn(subject, 'access')).toHaveBeenCalledTimes(1);
  });
});

describeWin32(CheckerDockerCLISymlink, () => {
  test('should not apply', async() => {
    const subject = new CheckerDockerCLISymlink('blah');

    await expect(subject.applicable()).resolves.toBeFalsy();
  });
});
