import { EventEmitter } from 'node:events';

import { jest } from '@jest/globals';
import { mount } from '@vue/test-utils';
import { createStore } from 'vuex';

import mockModules from '@pkg/utils/testUtils/mockModules';

const componentStub = { template: '<div><slot /></div>' };
const ipcRenderer = Object.assign(new EventEmitter(), { send: jest.fn() });

mockModules({
  '@pkg/components/ContainerInspect.vue': { props: ['namespace'], template: '<div class="info">{{ namespace }}</div>' },
  '@pkg/components/ContainerLogs.vue':    componentStub,
  '@pkg/components/ContainerShell.vue':   componentStub,
  '@pkg/components/ContainerStats.vue':   componentStub,
  '@pkg/components/Tabbed/RdTabbed.vue':  componentStub,
  '@pkg/components/Tabbed/Tab.vue':       componentStub,
  '@pkg/utils/ipcRenderer':               { ipcRenderer },
  'vue-router':                           { useRoute: () => ({ params: { id: 'web' } }) },
});

const { default: ContainerInfo } = await import('@pkg/pages/containers/ContainerInfo.vue');

describe('Container details page', () => {
  it('uses the namespace of the last list', () => {
    const subscribe = jest.fn();
    const store = createStore<any>({
      modules: {
        i18n:               { namespaced: true, getters: { t: () => (key: string) => key } },
        k8sManager:         { namespaced: true, getters: { isReady: () => true } },
        page:               { namespaced: true, actions: { setHeader() {}, setAction() {} } },
        'container-engine': {
          namespaced: true,
          state:      { containers: null, namespace: 'listed' },
          getters:    { namespace: () => 'selected', supportsNamespaces: () => true },
          actions:    { subscribe, unsubscribe() {} },
        },
      },
    });

    window.ddClient = {} as any;
    const wrapper = mount(ContainerInfo as any, { global: { plugins: [store] } });

    // The info tab loads the container as soon as it is shown.
    expect(wrapper.find('.info').text()).toBe('listed');
    ipcRenderer.emit('settings-read', {}, { containers: { namespace: 'selected' } });
    expect(subscribe).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ namespace: 'listed' }));

    wrapper.unmount();
    delete (window as any).ddClient;
  });
});
