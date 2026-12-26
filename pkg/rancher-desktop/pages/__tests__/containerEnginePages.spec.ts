import { EventEmitter } from 'node:events';

import { jest } from '@jest/globals';
import { mount } from '@vue/test-utils';
import { createStore, mapGetters, mapState } from 'vuex';

import mockModules from '@pkg/utils/testUtils/mockModules';

const componentStub = { template: '<div />' };
const ipcRenderer = Object.assign(new EventEmitter(), { send: jest.fn(), invoke: jest.fn() });

mockModules({
  '@pkg/components/SortableTable': componentStub,
  '@pkg/entry/store':              {
    mapTypedGetters: mapGetters,
    mapTypedState:   mapState,
  },
  '@pkg/utils/ipcRenderer': { ipcRenderer },
  '@rancher/components':    {
    BadgeState: componentStub,
    Banner:     componentStub,
  },
  electron: { shell: { openExternal: jest.fn() } },
});

const { default: Containers } = await import('@pkg/pages/Containers.vue');
const { default: Volumes } = await import('@pkg/pages/Volumes.vue');

describe.each([
  ['Containers', Containers],
  ['Volumes', Volumes],
])('%s page after unmounting', (_, page) => {
  const subscribe = jest.fn();

  function mountPage() {
    const store = createStore<any>({
      modules: {
        k8sManager: {
          namespaced: true,
          state:      { ready: false },
          getters:    { isReady: (state: any) => state.ready },
          mutations:  {
            SET_READY(state: any) {
              state.ready = true;
            },
          },
        },
        page:               { namespaced: true, actions: { setHeader() {} } },
        'container-engine': {
          namespaced: true,
          state:      { containers: null, volumes: null, namespaces: null },
          getters:    {
            namespace:          () => undefined,
            supportsNamespaces: () => false,
            error:              () => null,
          },
          actions: { subscribe, unsubscribe() {} },
        },
      },
    });
    const wrapper = mount(page as any, {
      global: {
        plugins:    [store],
        directives: { tooltip: {} },
        mocks:      { t: (key: string) => key },
      },
    });

    return { store, wrapper };
  }

  beforeEach(() => {
    jest.useFakeTimers();
    subscribe.mockClear();
    window.ddClient = {} as any;
  });

  afterEach(() => {
    jest.useRealTimers();
    ipcRenderer.removeAllListeners();
    delete (window as any).ddClient;
  });

  it('removes its settings listeners', () => {
    const { wrapper } = mountPage();

    expect(ipcRenderer.eventNames()).toEqual(['settings-read', 'settings-update']);
    wrapper.unmount();
    expect(ipcRenderer.eventNames()).toEqual([]);
  });

  it('does not retry subscribing', () => {
    const { store, wrapper } = mountPage();

    // Without settings, the page would not subscribe even with a ready backend.
    ipcRenderer.emit('settings-read', {}, {});
    wrapper.unmount();
    store.commit('k8sManager/SET_READY');
    jest.runOnlyPendingTimers();

    expect(subscribe).not.toHaveBeenCalled();
  });
});
