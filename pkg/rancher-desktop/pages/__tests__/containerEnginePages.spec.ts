import { EventEmitter } from 'node:events';

import { jest } from '@jest/globals';
import { mount } from '@vue/test-utils';
import { nextTick } from 'vue';
import { createStore, mapGetters, mapState } from 'vuex';

import mockModules from '@pkg/utils/testUtils/mockModules';

const componentStub = { template: '<div />' };
const ipcRenderer = Object.assign(new EventEmitter(), { send: jest.fn(), invoke: jest.fn<() => Promise<void>>() });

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
])('%s page', (_, page) => {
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
          state:      { containers: null, volumes: null, namespaces: null, namespace: 'listed', selected: 'listed' },
          getters:    {
            namespace:          (state: any) => state.selected,
            supportsNamespaces: () => true,
            error:              () => null,
          },
          mutations: {
            SELECT(state: any, namespace: string) {
              state.selected = namespace;
            },
          },
          actions: { subscribe, unsubscribe() {}, fetchVolumes() {} },
        },
      },
    });
    const wrapper = mount(page as any, {
      global: {
        plugins:    [store],
        directives: { tooltip: {} },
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

  it('subscribes again when the store gets another namespace than the listed one', async() => {
    const { store, wrapper } = mountPage();

    store.commit('k8sManager/SET_READY');
    ipcRenderer.emit('settings-read', {}, {});
    subscribe.mockClear();
    store.commit('container-engine/SELECT', 'other');
    await nextTick();
    expect(subscribe).toHaveBeenCalledTimes(1);

    store.commit('container-engine/SELECT', 'listed');
    await nextTick();
    expect(subscribe).toHaveBeenCalledTimes(1);
    wrapper.unmount();
  });

  it('runs a command in the given namespace', async() => {
    const exec = jest.fn(() => Promise.resolve({}));

    window.ddClient = { docker: { cli: { exec } } } as any;
    const { wrapper } = mountPage();

    await (wrapper.vm as any).execCommand(['rm'], [], 'other');

    expect(exec).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ namespace: 'other' }));
    wrapper.unmount();
  });

  it('removes its settings listeners when it closes', () => {
    const { wrapper } = mountPage();

    expect(ipcRenderer.eventNames()).toEqual(['settings-read', 'settings-update']);
    wrapper.unmount();
    expect(ipcRenderer.eventNames()).toEqual([]);
  });

  it('does not retry subscribing after it closes', () => {
    const { store, wrapper } = mountPage();

    // Without settings, the page would not subscribe even with a ready backend.
    ipcRenderer.emit('settings-read', {}, {});
    wrapper.unmount();
    store.commit('k8sManager/SET_READY');
    jest.runOnlyPendingTimers();

    expect(subscribe).not.toHaveBeenCalled();
  });

  it('does not subscribe to a namespace selected just before it closes', async() => {
    const { wrapper } = mountPage();
    const saved = Promise.withResolvers<void>();

    ipcRenderer.invoke.mockReturnValueOnce(saved.promise);
    const change = (wrapper.vm as any).onChangeNamespace({ target: { value: 'other' } });

    wrapper.unmount();
    saved.resolve();
    await change;

    expect(subscribe).not.toHaveBeenCalled();
  });
});
