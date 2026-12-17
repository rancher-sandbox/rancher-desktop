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

import Electron from 'electron';

import Logging from '@pkg/utils/logging';

const console = Logging.background;

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

/**
 * Check whether the given URL uses an allowed external scheme (`http:` or `https:`).
 */
export function isAllowedExternalUrl(url: string): boolean {
  try {
    const { protocol } = new URL(url);

    return ALLOWED_PROTOCOLS.has(protocol);
  } catch {
    return false;
  }
}

/**
 * Open an external URL in the user's browser if and only if its scheme is `http:` or `https:`.
 */
export function openExternal(url: string): Promise<void> {
  if (!isAllowedExternalUrl(url)) {
    console.warn(`Refusing to open external URL with disallowed scheme: ${ url }`);

    return Promise.resolve();
  }

  return Electron.shell.openExternal(url);
}

type PermissionRequestHandler = NonNullable<Parameters<Electron.Session['setPermissionRequestHandler']>[0]>;

/**
 * Electron session permission request handler that refuses `openExternal`
 * requests unless the target URL uses `http:` or `https:`, and grants all
 * other permission requests.
 */
export const handlePermissionRequest: PermissionRequestHandler = (_webContents, permission, callback, details) => {
  if (permission === 'openExternal') {
    const url = 'externalURL' in details ? details.externalURL : undefined;

    if (!url || !isAllowedExternalUrl(url)) {
      console.warn(`Refusing openExternal permission for URL: ${ url ?? '<missing>' }`);
      callback(false);

      return;
    }
  }

  callback(true);
};
