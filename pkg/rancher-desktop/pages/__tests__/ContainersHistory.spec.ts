import { serialize } from 'node:v8';

import { jest } from '@jest/globals';
import { flushPromises, mount, VueWrapper } from '@vue/test-utils';
import { createRouter, createWebHashHistory, Router } from 'vue-router';
import { createStore, mapGetters, mapState } from 'vuex';

import mockModules from '@pkg/utils/testUtils/mockModules';

const componentStub = { template: '<div />' };

mockModules({
  '@pkg/entry/store': {
    mapTypedGetters: mapGetters,
    mapTypedState:   mapState,
  },
  '@pkg/utils/ipcRenderer': {
    ipcRenderer: {
      on:             jest.fn(),
      send:           jest.fn(),
      invoke:         jest.fn(),
      removeListener: jest.fn(),
    },
  },
  '@rancher/components': {
    BadgeState:       componentStub,
    Banner:           componentStub,
    Checkbox:         componentStub,
    LabeledTooltip:   componentStub,
    StringList:       componentStub,
    TextAreaAutoGrow: componentStub,
  },
  electron: { shell: { openExternal: jest.fn() } },
});

global.ResizeObserver ??= class {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const { default: Containers } = await import('@pkg/pages/Containers.vue');

const ROWS_PER_PAGE = 10;

/** Containers whose order by ID is the reverse of their order by name. */
function containers(count: number) {
  return Object.fromEntries(Array.from({ length: count }, (_, i) => {
    const id = `id-${ String(count - i).padStart(2, '0') }`;

    return [id, {
      id,
      containerName: `name-${ String(i + 1).padStart(2, '0') }`,
      imageName:     'alpine',
      state:         'running',
      status:        'Up',
      labels:        {},
      ports:         {},
      projectGroup:  i % 2 ? 'odd' : 'even',
    }];
  }));
}

function makeStore() {
  return createStore({
    getters: {
      'i18n/t':                                    () => (key: string) => key,
      'i18n/exists':                               () => () => false,
      'prefs/get':                                 () => () => ROWS_PER_PAGE,
      'resource-fetch/isTooManyItemsToAutoUpdate': () => false,
      'resource-fetch/manualRefreshIsLoading':     () => false,
    },
    modules: {
      k8sManager:         { namespaced: true, getters: { isReady: () => true } },
      page:               { namespaced: true, actions: { setHeader() {} } },
      'container-engine': {
        namespaced: true,
        state:      { containers: null, namespaces: null },
        getters:    {
          namespace:          (state: any) => state.namespaces?.[0],
          supportsNamespaces: (state: any) => !!state.namespaces,
          error:              () => null,
        },
        mutations: {
          SET_CONTAINERS(state: any, value: any) {
            state.containers = value;
          },
          SET_NAMESPACES(state: any, value: any) {
            state.namespaces = value;
          },
        },
        actions: {
          subscribe() {},
          unsubscribe({ commit }: any) {
            commit('SET_CONTAINERS', null);
          },
        },
      },
    },
  });
}

describe('Containers view after going back from the container details', () => {
  let router: Router;
  let store: ReturnType<typeof makeStore>;
  let wrapper: VueWrapper<any>;

  beforeEach(async() => {
    // The first navigation of a router keeps the state of the current entry.
    window.history.replaceState(null, '');
    store = makeStore();
    router = createRouter({
      history: createWebHashHistory(),
      routes:  [
        { path: '/Containers', component: Containers },
        { path: '/containers/info/:id', component: componentStub },
        { path: '/Images', component: componentStub },
      ],
    });
    await router.push('/Images');
    await router.push('/Containers');
    wrapper = mount({ template: '<main><RouterView /></main>' }, {
      attachTo: document.body,
      global:   {
        plugins:    [router, store],
        directives: {
          tooltip:        {},
          trimWhitespace: {},
          shortkey:       {},
          cleanHtml:      {},
          cleanTooltip:   {},
          closePopper:    {},
        },
        stubs: { t: componentStub },
      },
    });
    await flushPromises();
  });

  afterEach(() => {
    wrapper.unmount();
    // Unmounting doesn't remove the router's listener for history events.
    router.options.history.destroy();
  });

  async function listContainers(count = 4) {
    store.commit('container-engine/SET_CONTAINERS', containers(count));
    await flushPromises();
  }

  function names() {
    return wrapper.findAll('.container-name-link').map(link => link.text());
  }

  async function sortByName() {
    await wrapper.findAll('th.sortable')[0].trigger('click');
  }

  async function openFirstContainer(selector = '.container-name-link') {
    await wrapper.find(selector).trigger('click');
    await flushPromises();
    expect(router.currentRoute.value.path).toMatch(/^\/containers\/info\//);
  }

  async function goBack(path = '/Containers') {
    const navigated = new Promise<void>((resolve) => {
      const remove = router.afterEach(() => {
        remove();
        resolve();
      });
    });

    router.back();
    await navigated;
    await flushPromises();
    expect(router.currentRoute.value.path).toBe(path);
  }

  it.each([
    { order: 'ascending', clicks: 1 },
    { order: 'descending', clicks: 2 },
  ])('keeps the $order sort', async({ clicks }) => {
    await listContainers();
    const defaultOrder = names();

    for (let i = 0; i < clicks; i++) {
      await sortByName();
    }
    const sorted = names();

    expect(sorted).not.toEqual(defaultOrder);
    await openFirstContainer();
    await goBack();
    await listContainers();

    expect(names()).toEqual(sorted);
  });

  it('keeps the page', async() => {
    await listContainers(ROWS_PER_PAGE + 3);
    await sortByName();
    await wrapper.find('[data-testid="pagination-next"]').trigger('click');
    const secondPage = names();

    expect(secondPage).toHaveLength(3);
    await openFirstContainer();
    await goBack();
    await listContainers(ROWS_PER_PAGE + 3);

    expect(names()).toEqual(secondPage);
  });

  it('keeps the search and the collapsed groups', async() => {
    await listContainers(13);
    await wrapper.find('.group-row [data-title="Toggle Expand"]').trigger('click');
    await wrapper.find('[data-testid="search-input"]').setValue('name-1');
    // The rows of the collapsed group are in the DOM, but hidden.
    await openFirstContainer('tr[aria-expanded="true"] ~ tr.main-row .container-name-link');
    await goBack();
    // Unlike jsdom, a browser clones the history state, which fails for a Vue proxy.
    expect(() => serialize(window.history.state)).not.toThrow();
    await listContainers(13);

    expect(names().sort()).toEqual(['name-10', 'name-11', 'name-12', 'name-13']);
    expect(wrapper.find<HTMLInputElement>('[data-testid="search-input"]').element.value).toBe('name-1');
    expect(wrapper.find('.group-row').attributes('aria-expanded')).toBe('false');
  });

  it('scrolls back once the containers are listed', async() => {
    const main = wrapper.find('main').element;

    await listContainers();
    main.scrollTop = 120;
    await openFirstContainer();
    main.scrollTop = 0;
    await goBack();
    expect(main.scrollTop).toBe(0);

    // jsdom keeps any offset, but a browser can't scroll before the rows are there.
    const rowsAtScroll: number[] = [];
    const setScrollTop = jest.spyOn(main, 'scrollTop', 'set').mockImplementation(() => {
      rowsAtScroll.push(names().length);
    });

    await listContainers();
    expect(setScrollTop.mock.calls).toEqual([[120]]);
    expect(rowsAtScroll).toEqual([4]);
    setScrollTop.mockRestore();

    // Later updates of the list must not move the page again.
    main.scrollTop = 40;
    await listContainers(5);
    expect(main.scrollTop).toBe(40);

    // Neither must a restart of the backend, which clears the list first.
    store.commit('container-engine/SET_CONTAINERS', null);
    await flushPromises();
    await listContainers(5);
    expect(main.scrollTop).toBe(40);
  });

  it('keeps the latest scroll position when the page is left again', async() => {
    const main = wrapper.find('main').element;

    await listContainers();
    main.scrollTop = 120;
    await openFirstContainer();
    await goBack();
    await listContainers();
    main.scrollTop = 40;
    await openFirstContainer();
    main.scrollTop = 0;
    await goBack();
    await listContainers();

    expect(main.scrollTop).toBe(40);
  });

  it.each([
    { change: 'search', changeView: () => wrapper.find('[data-testid="search-input"]').setValue('name-0') },
    { change: 'sort', changeView: () => sortByName() },
  ])('stays at the top after a new $change while the containers load', async({ changeView }) => {
    const main = wrapper.find('main').element;

    await listContainers();
    main.scrollTop = 120;
    await openFirstContainer();
    main.scrollTop = 0;
    await goBack();
    await changeView();
    await listContainers();

    expect(names()).toHaveLength(4);
    expect(main.scrollTop).toBe(0);
  });

  it('stays at the top after reversing the saved sort while the containers load', async() => {
    const main = wrapper.find('main').element;

    await listContainers();
    await sortByName();
    main.scrollTop = 120;
    await openFirstContainer();
    main.scrollTop = 0;
    await goBack();
    await sortByName();
    await listContainers();

    expect(names()).toHaveLength(4);
    expect(main.scrollTop).toBe(0);
  });

  it.each([
    { reason: 'sorting twice', sorts: 2, count: ROWS_PER_PAGE + 3 },
    { reason: 'the list shrinking', sorts: 0, count: 4 },
  ])('stays at the top when $reason leads to another page', async({ sorts, count }) => {
    const main = wrapper.find('main').element;

    await listContainers(ROWS_PER_PAGE + 3);
    await sortByName();
    await wrapper.find('[data-testid="pagination-next"]').trigger('click');
    main.scrollTop = 120;
    await openFirstContainer();
    main.scrollTop = 0;
    await goBack();
    for (let i = 0; i < sorts; i++) {
      await sortByName();
    }
    await listContainers(count);

    expect(names()[0]).toBe('name-01');
    expect(main.scrollTop).toBe(0);
  });

  it('stays at the top after choosing another namespace while the containers load', async() => {
    const main = wrapper.find('main').element;

    store.commit('container-engine/SET_NAMESPACES', ['default', 'other']);
    await listContainers();
    main.scrollTop = 120;
    await openFirstContainer();
    main.scrollTop = 0;
    await goBack();
    await wrapper.find('.select-namespace').setValue('other');
    await listContainers();

    expect(names()).toHaveLength(4);
    expect(main.scrollTop).toBe(0);
  });

  it.each([
    { view: 'the saved view', sorts: 0, scrollTop: 120 },
    { view: 'a new sort', sorts: 1, scrollTop: 0 },
  ])('goes back to $scrollTop after leaving with $view while the containers load', async({ sorts, scrollTop }) => {
    const main = wrapper.find('main').element;

    await listContainers();
    main.scrollTop = 120;
    await openFirstContainer();
    main.scrollTop = 0;
    await goBack();
    for (let i = 0; i < sorts; i++) {
      await sortByName();
    }
    await router.push('/Images');
    await goBack();
    await listContainers();

    expect(names()).toHaveLength(4);
    expect(main.scrollTop).toBe(scrollTop);
  });

  it('keeps the latest view when it is left from the menu', async() => {
    await listContainers();
    await sortByName();
    const ascending = names();

    await openFirstContainer();
    await goBack();
    await listContainers();
    await sortByName();
    const descending = names();

    expect(descending).not.toEqual(ascending);
    await router.push('/Images');
    await goBack();
    await listContainers();

    expect(names()).toEqual(descending);
  });

  it('scrolls back when the containers were already listed on another page', async() => {
    const main = wrapper.find('main').element;

    await listContainers();
    main.scrollTop = 120;
    await router.push('/Images');
    main.scrollTop = 0;
    // Other pages request the settings, and the reply makes this page's old listener subscribe again.
    await listContainers();
    await goBack();

    expect(names()).toHaveLength(4);
    expect(main.scrollTop).toBe(120);
  });

  it('does not save the view in the entry it goes back to', async() => {
    await listContainers();
    await goBack('/Images');

    expect(window.history.state.current).toBe('/Images');
    expect(window.history.state.containersView).toBeUndefined();
  });

  it('starts from the default view when it is opened from the menu', async() => {
    await listContainers();
    const defaultOrder = names();

    await sortByName();
    await openFirstContainer();
    await router.push('/Containers');
    await flushPromises();
    await listContainers();

    expect(names()).toEqual(defaultOrder);
  });
});
