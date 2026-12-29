import os from 'os';

import { jest } from '@jest/globals';
import { shallowMount } from '@vue/test-utils';

import { defaultSettings } from '@pkg/config/settings';
import mockModules from '@pkg/utils/testUtils/mockModules';

mockModules({ electron: undefined });

const { default: ApplicationGeneral } = await import('@pkg/components/Preferences/ApplicationGeneral.vue');

describe('Preferences/ApplicationGeneral.vue', () => {
  const platform = jest.spyOn(os, 'platform');

  afterAll(() => {
    platform.mockRestore();
  });

  function mountOn(name: NodeJS.Platform) {
    platform.mockReturnValue(name);

    return shallowMount(ApplicationGeneral, {
      props:    { preferences: defaultSettings },
      computed: {
        ...ApplicationGeneral.computed,
        isPlatformWindows:  () => name === 'win32',
        isPreferenceLocked: () => () => false,
        availableLocales:   () => ({ 'en-us': 'English' }),
      },
      mocks: { t: (key: string) => key },
    });
  }

  it.each<[NodeJS.Platform, boolean]>([
    ['darwin', true],
    ['win32', true],
    ['linux', false],
  ])('on %s, shows automatic updates: %s', (name, shown) => {
    const wrapper = mountOn(name);

    expect(wrapper.find('[data-test="automaticUpdates"]').exists()).toBe(shown);
    expect(wrapper.find('[data-test="statistics"]').exists()).toBe(true);
  });
});
