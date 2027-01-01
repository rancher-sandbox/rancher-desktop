import { jest } from '@jest/globals';
import { mount } from '@vue/test-utils';
import { createStore } from 'vuex';

import mockModules from '@pkg/utils/testUtils/mockModules';
import { t } from '@pkg/utils/testUtils/translations';

mockModules({
  '@pkg/utils/ipcRenderer': { ipcRenderer: { on: jest.fn(), once: jest.fn(), send: jest.fn() } },
  electron:                 undefined,
});

const { default: AllowedImages } = await import('@pkg/components/Preferences/ContainerEngineAllowedImages.vue');
const { default: WslProxy } = await import('@pkg/components/Preferences/WslProxy.vue');

const items = ['first', 'second'];
const preferences = {
  containerEngine: { allowedImages: { enabled: true, patterns: items } },
  experimental:    { virtualMachine: { proxy: { enabled: true, noproxy: items } } },
};

describe.each([
  ['Allowed Images', AllowedImages],
  ['WSL Proxy', WslProxy],
])('new list item on the %s tab', (_, component) => {
  async function typeItems(...values: string[]) {
    let canApply = false;
    const wrapper = mount(component as any, {
      props:  { preferences },
      global: {
        plugins: [createStore({
          modules: {
            preferences: {
              namespaced: true,
              getters:    { isPreferenceLocked: () => () => false },
              actions:    { setCanApply: (_, value: boolean) => { canApply = value } },
            },
          },
        })],
        mocks:      { t },
        components: { t: { template: '<span />' } },
        directives: { 'clean-html': {}, 'clean-tooltip': {}, tooltip: {} },
      },
    });

    await wrapper.get('[data-testid="button-add"]').trigger('click');
    for (const value of values) {
      await wrapper.get('[data-testid="item-create"]').setValue(value);
    }

    return canApply;
  }

  it.each([
    { input: 'a new item', typed: ['third'], expected: true },
    { input: 'a new item, then nothing', typed: ['third', ''], expected: false },
    { input: 'a duplicate', typed: ['first'], expected: false },
    { input: 'a duplicate, then another duplicate', typed: ['first', 'second'], expected: false },
    { input: 'a duplicate, then a new item', typed: ['first', 'third'], expected: true },
    { input: 'a duplicate, then nothing', typed: ['first', ''], expected: false },
  ])('sets canApply to $expected after typing $input', async({ typed, expected }) => {
    expect(await typeItems(...typed)).toBe(expected);
  });
});
