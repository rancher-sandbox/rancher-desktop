import path from 'path';

import { app, dialog } from 'electron';

import { webRoot, createWindow, getWindow } from '.';

import { Help } from '@pkg/config/help';
import { onLocaleChange, t } from '@pkg/main/i18n';
import paths from '@pkg/utils/paths';
import { CommandOrControl, Shortcuts } from '@pkg/utils/shortcuts';
import { preferencesNavItems } from '@pkg/window/preferenceConstants';

let isDirty = false;

/**
 * Open the main window; if it is already open, focus it.
 */
export function openPreferences() {
  const window = createWindow('preferences', `${ webRoot }/index.html#preferences`, {
    title:           t('preferencesWindow.title'),
    width:           768,
    height:          512,
    autoHideMenuBar: true,
    resizable:       false,
    minimizable:     false,
    show:            false,
    icon:            path.join(paths.resources, 'icons', 'logo-square-512.png'),
    parent:          getWindow('main') ?? undefined,
    webPreferences:  {
      devTools:         !app.isPackaged,
      nodeIntegration:  true,
      contextIsolation: false,
    },
  });

  if (!Shortcuts.isRegistered(window)) {
    Shortcuts.register(
      window,
      [{
        key:      '?',
        meta:     true,
        platform: 'darwin',
      }, {
        key:      'F1',
        platform: ['win32', 'linux'],
      }],
      () => {
        Help.preferences.openUrl();
      },
      'preferences help',
    );

    Shortcuts.register(
      window,
      { key: 'Escape' },
      () => {
        window.close();
      },
      'Close preferences dialog',
    );

    preferencesNavItems.forEach(({ name }, index) => {
      Shortcuts.register(
        window,
        {
          ...CommandOrControl,
          key: index + 1,
        },
        () => window.webContents.send('route', { name }),
        `switch preferences tabs ${ name }`,
      );
    });

    Shortcuts.register(
      window,
      {
        ...CommandOrControl,
        key: ']',
      },
      () => window.webContents.send('route', { direction: 'forward' }),
      'switch preferences tabs by cycle [forward]',
    );

    Shortcuts.register(
      window,
      {
        ...CommandOrControl,
        key: '[',
      },
      () => window.webContents.send('route', { direction: 'back' }),
      'switch preferences tabs by cycle [back]',
    );

    const offLocaleChange = onLocaleChange(() => {
      window.setTitle(t('preferencesWindow.title'));
    });

    window.on('closed', offLocaleChange);
  }

  window.webContents.on('ipc-message', (_event, channel) => {
    if (channel === 'preferences/load') {
      window.show();
    }
  });

  window.on('close', (event) => {
    if (!isDirty || (process.env.RD_TEST ?? '').includes('e2e')) {
      return;
    }

    const cancelPosition = 1;

    const result = dialog.showMessageBoxSync(
      window,
      {
        title:    t('preferencesWindow.close.title'),
        type:     'warning',
        message:  t('preferencesWindow.close.message'),
        detail:   t('preferencesWindow.close.detail'),
        cancelId: cancelPosition,
        buttons:  [
          t('preferencesWindow.close.discardChanges'),
          t('generic.cancel'),
        ],
      });

    if (result === cancelPosition) {
      event.preventDefault();
    }
  });

  app.dock?.show();
}

export async function confirmKubernetesReset(): Promise<boolean> {
  const parent = getWindow('preferences');

  if (!parent) {
    return false;
  }

  const cancelId = 1;
  const { response } = await dialog.showMessageBox(parent, {
    type:      'warning',
    title:     t('preferences.resetDialog.title'),
    message:   t('preferences.resetDialog.message'),
    detail:    t('preferences.resetDialog.detail'),
    buttons:   [t('preferences.resetDialog.apply'), t('generic.cancel')],
    defaultId: cancelId,
    cancelId,
  });

  return response === 0;
}

export function preferencesSetDirtyFlag(dirtyFlag: boolean) {
  isDirty = dirtyFlag;
}
