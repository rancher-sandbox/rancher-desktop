/** @jest-environment node */

import { jest } from '@jest/globals';

import { ContainerEngineClient } from '@pkg/backend/containerClient/types';
import mockModules from '@pkg/utils/testUtils/mockModules';

const modules = mockModules({
  '@pkg/backend/mock': {
    default: jest.fn(),
  },
  '@pkg/backend/containerClient/registry': {
    default: {
      getTags: jest.fn((_name: string) => Promise.resolve<string[]>([])),
    },
  },
  electron: undefined,
});

const { default: MockBackend } = await import('@pkg/backend/mock');
const { NerdctlClient } = await import('@pkg/backend/containerClient/nerdctlClient');
const { MobyClient } = await import('@pkg/backend/containerClient/mobyClient');

describe.each(['nerdctl', 'moby'] as const)('%s', (clientName) => {
  let subject: ContainerEngineClient;

  beforeEach(() => {
    const executor = new MockBackend() as jest.Mocked<InstanceType<typeof MockBackend>>;

    switch (clientName) {
    case 'nerdctl':
      subject = new NerdctlClient(executor);
      break;
    case 'moby':
      subject = new MobyClient(executor, '');
      break;
    default:
      throw new Error(`Unexpected client name ${ clientName }`);
    }
  });

  describe('getTags', () => {
    const repository = 'registry.test/name';
    let registryTags: string[];
    let localTags: string[];
    let localExtras: string[];

    beforeEach(() => {
      registryTags = [];
      localTags = [];
      localExtras = [];

      modules['@pkg/backend/containerClient/registry'].default.getTags.mockImplementation((name) => {
        expect(name).toEqual(repository);

        if (registryTags.length) {
          return Promise.resolve(registryTags);
        }

        return Promise.reject('Could not get tags from registry');
      });

      jest.spyOn(subject, 'runClient').mockImplementation((args, stdio) => {
        expect(args).toEqual(expect.arrayContaining(['image', 'list']));
        expect(stdio).toEqual('pipe');

        const results: string[] = [];

        if (localTags.length) {
          results.push(...localTags.map(t => `${ repository }:${ t }`));
        }
        if (localExtras.length) {
          results.push(...localExtras);
        }

        if (results.length) {
          return Promise.resolve({ stdout: results.join('\n') });
        }

        // We need the cast to any because `runClient()` is overloaded and
        // it's hard to convince TypeScript that the return value is fine.
        return Promise.reject('Could not get tags locally') as any;
      });
    });

    afterEach(() => {
      jest.restoreAllMocks();
      jest.resetAllMocks();
    });

    it('should list tags from the registry', async() => {
      registryTags = ['apple', 'banana'];

      await expect(subject.getTags(repository)).resolves.toEqual(new Set(registryTags));
    });

    it('should list local tags', async() => {
      localTags = ['carrot', 'durian'];
      localExtras = ['irrelevant:grape', 'registry.invalid/other:honeydew'];

      await expect(subject.getTags(repository)).resolves.toEqual(new Set(localTags));
    });

    it('should merge tags', async() => {
      registryTags = ['jackfruit', 'kiwi'];
      localTags = ['kiwi', 'lemon'];

      await expect(subject.getTags(repository)).resolves.toEqual(new Set([...registryTags, ...localTags]));
    });

    it('should ignore errors', async() => {
      await expect(subject.getTags(repository)).resolves.toEqual(new Set());
    });
  });
});

describe('NerdctlClient paths outside the image', () => {
  const executor = { readFile: jest.fn<() => Promise<string>>(), execCommand: jest.fn<() => Promise<string>>() };
  const cleanup = jest.fn(() => Promise.resolve());
  let subject: InstanceType<typeof NerdctlClient>;

  beforeEach(() => {
    jest.resetAllMocks();
    executor.readFile.mockRejectedValue(new Error('unexpected readFile'));
    executor.execCommand.mockRejectedValue(new Error('unexpected execCommand'));
    cleanup.mockResolvedValue();
    subject = new NerdctlClient(executor as any);
    jest.spyOn(subject as any, 'mountImage').mockResolvedValue(['/mnt/image', [cleanup]]);
  });

  it('readFile should reject a path outside the image', async() => {
    await expect(subject.readFile('image', '../../etc/x')).rejects.toThrow('../../etc/x is not in the image');
    expect(executor.readFile).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalled();
  });

  it.each([
    ['/etc/shadow', false],
    ['/mnt/image/real/compose.yaml', true],
  ])('readFile should only read a symlink target inside the image (%s)', async(target, allowed) => {
    executor.execCommand.mockResolvedValue(`/mnt/image\n${ target }\n`);
    executor.readFile.mockResolvedValue('contents');
    const result = subject.readFile('image', 'compose.yaml');

    if (allowed) {
      await expect(result).resolves.toEqual('contents');
      expect(executor.execCommand).toHaveBeenCalledWith({ root: true, capture: true },
        '/bin/sh', '-c', 'readlink -f "$1" && readlink -f "$2" && [ -f "$2" ]', 'sh', '/mnt/image', '/mnt/image/compose.yaml');
      expect(executor.readFile).toHaveBeenCalledWith(target, { encoding: 'utf-8' });
    } else {
      await expect(result).rejects.toThrow('compose.yaml is not in the image');
      expect(executor.readFile).not.toHaveBeenCalled();
    }
    expect(cleanup).toHaveBeenCalled();
  });

  it('copyFile should reject a path outside the image', async() => {
    await expect(subject.copyFile('image', '../../etc/x', '/nonexistent')).rejects.toThrow('../../etc/x is not in the image');
    expect(executor.execCommand).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalled();
  });
});
