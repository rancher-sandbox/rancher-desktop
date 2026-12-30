import { jest } from '@jest/globals';

import mockModules from '@pkg/utils/testUtils/mockModules';
import { t } from '@pkg/utils/testUtils/translations';

const componentStub = { template: '<div />' };
const preferencesWindow = {};
const getWindow = jest.fn<() => object | undefined>();
const showMessageBox = jest.fn<() => Promise<{ response: number }>>();
const invoke = jest.fn<() => Promise<boolean>>();

mockModules({
  electron: {
    app:    {},
    dialog: { showMessageBox },
  },
  '@pkg/components/EmptyState.vue':              componentStub,
  '@pkg/components/Preferences/ModalBody.vue':   componentStub,
  '@pkg/components/Preferences/ModalFooter.vue': componentStub,
  '@pkg/components/Preferences/ModalHeader.vue': componentStub,
  '@pkg/components/Preferences/ModalNav.vue':    componentStub,
  '@pkg/config/help':                            { Help: {} },
  '@pkg/main/i18n':                              { t, onLocaleChange: jest.fn() },
  '@pkg/utils/ipcRenderer':                      { ipcRenderer: { invoke } },
  '@pkg/utils/paths':                            {},
  '@pkg/utils/shortcuts':                        { CommandOrControl: {}, Shortcuts: {} },
  '@pkg/window':                                 { getWindow, createWindow: jest.fn(), webRoot: '' },
});

const { default: Preferences } = await import('@pkg/pages/Preferences.vue');
const { confirmKubernetesReset } = await import('@pkg/window/preferences');

describe('the Kubernetes reset confirmation', () => {
  beforeEach(() => {
    invoke.mockReset();
    showMessageBox.mockReset();
    getWindow.mockReset();
  });

  it.each([0, 1])('uses a Preferences-modal warning with Cancel as the default (response %s)', async(response) => {
    getWindow.mockReturnValue(preferencesWindow);
    showMessageBox.mockResolvedValue({ response });

    await expect(confirmKubernetesReset()).resolves.toBe(response === 0);
    expect(getWindow).toHaveBeenCalledWith('preferences');
    expect(showMessageBox).toHaveBeenCalledWith(preferencesWindow, expect.objectContaining({
      type:      'warning',
      detail:    expect.stringContaining('data in local persistent volumes'),
      buttons:   ['Apply and reset', 'Cancel'],
      defaultId: 1,
      cancelId:  1,
    }));
  });

  it('declines the reset if the Preferences window has closed', async() => {
    await expect(confirmKubernetesReset()).resolves.toBe(false);
    expect(showMessageBox).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'cancelled reset', error: false, reset: true, confirmed: false, applies: false },
    { name: 'confirmed reset', error: false, reset: true, confirmed: true, applies: true },
    { name: 'normal restart', error: false, reset: false, confirmed: true, applies: true },
    { name: 'failed proposal', error: true, reset: false, confirmed: true, applies: false },
  ])('handles a $name before committing preferences', async({ error, reset, confirmed, applies }) => {
    const dispatch = jest.fn<() => Promise<unknown>>()
      .mockResolvedValueOnce({ error, reset })
      .mockResolvedValueOnce(undefined);
    const closePreferences = jest.fn();

    invoke.mockResolvedValue(confirmed);
    await (Preferences as any).methods.applyPreferences.call({
      $store: { dispatch },
      closePreferences,
    });

    if (reset) {
      expect(invoke).toHaveBeenCalledWith('preferences-confirm-reset');
    } else {
      expect(invoke).not.toHaveBeenCalled();
    }
    expect(dispatch).toHaveBeenNthCalledWith(1, 'preferences/proposePreferences');
    if (applies) {
      expect(dispatch).toHaveBeenNthCalledWith(2, 'preferences/commitPreferences');
      expect(closePreferences).toHaveBeenCalledTimes(1);
    } else {
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(closePreferences).not.toHaveBeenCalled();
    }
  });
});
