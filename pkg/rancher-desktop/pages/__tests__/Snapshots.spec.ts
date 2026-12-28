import { EventEmitter } from 'node:events';

import { jest } from '@jest/globals';
import { mount, VueWrapper } from '@vue/test-utils';
import { createMemoryHistory, createRouter, Router } from 'vue-router';
import { createStore } from 'vuex';

import { State } from '@pkg/backend/k8s';
import cleanHtml from '@pkg/plugins/clean-html-directive';
import directives from '@pkg/plugins/directives';
import mockModules from '@pkg/utils/testUtils/mockModules';
import { t } from '@pkg/utils/testUtils/translations';

/** Answers the renderer the way the main process and the snapshots dialog do. */
class FakeIpcRenderer extends EventEmitter {
  closeDialog = () => {};
  confirmed = true;

  send(channel: string, args: unknown) {
    if (channel === 'snapshot') {
      setTimeout(() => this.emit('snapshot', {}, args));
    } else if (channel === 'dialog/close') {
      this.closeDialog();
    }
  }

  invoke(channel: string) {
    if (channel === 'show-snapshots-confirm-dialog') {
      return Promise.resolve({ response: Number(this.confirmed) });
    }
    setTimeout(() => this.emit('dialog/mounted'));

    return new Promise<void>((resolve) => {
      this.closeDialog = () => setTimeout(resolve);
    });
  }
}

const ipcRenderer = new FakeIpcRenderer();

mockModules({
  electron:                 undefined,
  '@pkg/utils/ipcRenderer': { ipcRenderer },
});

const { default: Snapshots } = await import('@pkg/pages/Snapshots.vue');
const { default: SnapshotsCreate } = await import('@pkg/pages/snapshots/create.vue');

describe('Messages on the Snapshots page', () => {
  let router: Router;
  let wrapper: VueWrapper;
  let observer: MutationObserver;
  let finishRequest: () => void;
  /** Every change of the message; an empty string means that the page stopped showing one. */
  let messages: string[];

  const settle = () => jest.advanceTimersByTimeAsync(10);
  const request = () => new Promise<void>((resolve) => {
    finishRequest = resolve;
  });

  beforeEach(async() => {
    jest.useFakeTimers();
    ipcRenderer.removeAllListeners();
    messages = [];
    router = createRouter({
      history: createMemoryHistory(),
      routes:  [
        { path: '/Snapshots', component: Snapshots, name: 'Snapshots' },
        { path: '/snapshots/create', component: SnapshotsCreate, name: 'snapshots-create' },
        { path: '/Images', component: { template: '<div />' } },
      ],
    });
    await router.push('/Snapshots');
    wrapper = mount({ template: '<main><RouterView /></main>' }, {
      attachTo: document.body,
      global:   {
        mocks:   { t },
        stubs:   { t: true },
        plugins: [router, cleanHtml, directives, createStore({
          modules: {
            k8sManager: { namespaced: true, getters: { getK8sState: () => State.STARTED } },
            page:       { namespaced: true, actions: { setHeader() {} } },
            snapshots:  {
              namespaced: true,
              getters:    { list: () => [{ name: 'alpha', created: '2020-01-02T03:04:05Z' }] },
              actions:    { fetch() {}, create: request, restore: request },
            },
          },
        })],
      },
    });
    observer = new MutationObserver(() => {
      const message = wrapper.find('.event-message');
      const text = message.exists() ? message.text() : '';

      if (text !== (messages.at(-1) ?? '')) {
        messages.push(text);
      }
    });
    observer.observe(wrapper.element, { childList: true, subtree: true });
  });

  afterEach(() => {
    observer.disconnect();
    wrapper.unmount();
    jest.useRealTimers();
  });

  async function restoreAlpha(confirmed = true) {
    ipcRenderer.confirmed = confirmed;
    await wrapper.find('button.restore').trigger('click');
    await settle();
  }

  async function createBeta() {
    await router.push('/snapshots/create');
    await wrapper.find('input').setValue('beta');
    await wrapper.find('button.create').trigger('click');
    await settle();
  }

  async function complete() {
    finishRequest();
    await settle();
  }

  async function cancel() {
    ipcRenderer.emit('snapshot/cancel');
    ipcRenderer.closeDialog();
    await settle();
  }

  it('reports only the cancelled creation after a completed and a declined restoration', async() => {
    await restoreAlpha();
    await complete();
    await restoreAlpha(false);
    await createBeta();
    await cancel();

    expect(messages).toEqual(['Restored alpha', '', 'Cancelled creation of beta']);
  });

  it('reports only the cancelled restoration after an earlier creation', async() => {
    await createBeta();
    await complete();
    await restoreAlpha();
    await cancel();

    expect(messages).toEqual(['Created beta', '', 'Cancelled restoration of alpha']);
  });

  it('stays on another page when a cancelled creation ends', async() => {
    await createBeta();
    await cancel();
    await router.push('/Images');
    await complete();

    expect(router.currentRoute.value.path).toBe('/Images');
  });
});
