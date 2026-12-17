/*
Copyright © 2026 SUSE LLC

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

import { jest } from '@jest/globals';

import mockModules from '@pkg/utils/testUtils/mockModules';

import type Electron from 'electron';

const openExternalMock = jest.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined);

mockModules({
  electron: {
    shell: { openExternal: openExternalMock },
  },
});

const { handlePermissionRequest, openExternal } = await import('../externalUrl');

describe('openExternal', () => {
  beforeEach(() => {
    openExternalMock.mockClear();
  });

  it.each([
    'https://example.com/path',
    'http://example.com',
  ])('opens allowed URL %p', async(url) => {
    await openExternal(url);
    expect(openExternalMock).toHaveBeenCalledWith(url);
  });

  it.each([
    'file:///etc/passwd',
    'mailto:user@example.com',
    'myapp://open?arg=1',
    'not a url',
  ])('refuses disallowed or invalid URL %p', async(url) => {
    await openExternal(url);
    expect(openExternalMock).not.toHaveBeenCalled();
  });
});

describe('handlePermissionRequest', () => {
  const webContents = {} as Electron.WebContents;

  it.each<[Parameters<typeof handlePermissionRequest>[1], Parameters<typeof handlePermissionRequest>[3], boolean]>([
    ['openExternal', { externalURL: 'myapp://open' } as Electron.OpenExternalPermissionRequest, false],
    ['openExternal', { externalURL: 'file:///etc/passwd' } as Electron.OpenExternalPermissionRequest, false],
    ['openExternal', { externalURL: 'https://example.com' } as Electron.OpenExternalPermissionRequest, true],
    ['openExternal', {} as Electron.OpenExternalPermissionRequest, false],
    ['clipboard-read', {} as Electron.PermissionRequest, true],
  ])('permission %p with %j => %p', (permission, details, expected) => {
    const callback = jest.fn<(granted: boolean) => void>();

    handlePermissionRequest(webContents, permission, callback, details);
    expect(callback).toHaveBeenCalledWith(expected);
  });
});
