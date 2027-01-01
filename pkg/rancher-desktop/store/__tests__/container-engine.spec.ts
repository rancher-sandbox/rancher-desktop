/** @jest-environment node */

import { jest } from '@jest/globals';
import { createStore } from 'vuex';

import { ContainerEngine } from '@pkg/config/settings';
import * as ContainerEngineStore from '@pkg/store/container-engine';

const { actions, state: createState, STANDALONE_CONTAINERS_GROUP } = ContainerEngineStore;

describe('container store', () => {
  /** Run fetchContainers against one API container and return the UI container it produced. */
  async function fetchOne(overrides: Record<string, unknown>) {
    const listContainers = jest.fn<() => Promise<unknown>>().mockResolvedValue([{
      Id:       'container-id',
      Names:    ['web'],
      Image:    'nginx',
      ImageID:  'sha256:image-id',
      Status:   'Up 5 minutes',
      State:    'running',
      Started:  '2024-01-01T00:00:00Z',
      Labels:   {},
      Ports:    {},
      ...overrides,
    }]);
    const commit = jest.fn<(mutation: string, payload: any) => void>();
    const currentState = createState();

    currentState.client = { docker: { listContainers } } as any;

    await (actions.fetchContainers as any)({
      commit,
      getters: { supportsNamespaces: false },
      state:   currentState,
    });

    const containersCommit = commit.mock.calls.find(([mutation]) => mutation === 'SET_CONTAINERS');

    return containersCommit?.[1]['container-id'];
  }

  it.each([
    ['/web', 'web'],
    ['web', 'web'],
  ])('normalizes the container name %s to %s for the UI', async(apiName, expectedName) => {
    const container = await fetchOne({ Names: [apiName] });

    expect(container.containerName).toBe(expectedName);
  });

  it.each([
    ['no grouping labels', {}, STANDALONE_CONTAINERS_GROUP],
    ['a compose project label', { 'com.docker.compose.project': 'shop' }, 'shop'],
    ['kubernetes pod labels', {
      'io.kubernetes.pod.name':      'web-0',
      'io.kubernetes.pod.namespace': 'default',
    }, 'default/web-0'],
  ])('groups a container with %s', async(_, labels, expectedGroup) => {
    const container = await fetchOne({ Labels: labels });

    expect(container.projectGroup).toBe(expectedGroup);
  });

  it('keeps the standalone group key untranslated', () => {
    expect(STANDALONE_CONTAINERS_GROUP).toBe('Standalone Containers');
  });
});

function makeStore() {
  return createStore<any>({
    modules: {
      'container-engine': { namespaced: true, ...ContainerEngineStore },
      preferences:        {
        state: { initialPreferences: { containerEngine: { name: ContainerEngine.CONTAINERD } } },
      },
    },
  });
}

describe.each(['containers', 'volumes'] as const)('container store fetching %s', (type) => {
  /** The latest list request for each namespace, for the test to answer. */
  let pending: Record<string, { resolve(items: unknown[]): void, reject(error: Error): void }>;
  let store: ReturnType<typeof makeStore>;

  function list({ namespace }: { namespace: string }) {
    return new Promise((resolve, reject) => {
      pending[namespace] = { resolve, reject };
    });
  }

  const client = {
    docker: {
      listContainers:      list,
      rdListVolumes:       list,
      listNamespaces:      () => Promise.resolve(['new', 'old']),
      rdSubscribeToEvents: () => ({ unsubscribe() {} }),
    },
  };

  /** A container or volume as the API returns it, with only the fields needed by the store. */
  function item(name: string) {
    return { Id: name, Names: [name], Name: name, State: 'running' };
  }

  function subscribe(namespace: string) {
    return store.dispatch('container-engine/subscribe', { type, client, namespace });
  }

  beforeEach(() => {
    pending = {};
    store = makeStore();
  });

  afterEach(() => store.dispatch('container-engine/unsubscribe'));

  it('clears the list when the namespace changes', async() => {
    const fetch = subscribe('old');

    pending.old.resolve([item('old')]);
    await fetch;

    const nextFetch = subscribe('new');

    expect(store.state['container-engine'][type]).toBeNull();
    pending.new.resolve([]);
    await nextFetch;
  });

  it('ignores a list for the previous namespace', async() => {
    const fetches = [subscribe('old'), subscribe('new')];

    pending.new.resolve([item('new')]);
    await fetches[1];
    pending.old.resolve([item('old')]);
    await fetches[0];

    expect(Object.keys(store.state['container-engine'][type])).toEqual(['new']);
  });

  it('ignores a list for the previous namespace that arrives before the new one', async() => {
    const fetches = [subscribe('old'), subscribe('new')];

    pending.old.resolve([item('old')]);
    await fetches[0];
    expect(store.state['container-engine'][type]).toBeNull();

    pending.new.resolve([]);
    await fetches[1];
  });

  it('ignores an error for the previous namespace', async() => {
    const fetches = [subscribe('old'), subscribe('new')];

    pending.new.resolve([item('new')]);
    pending.old.reject(new Error('old namespace failed'));
    await Promise.all(fetches);

    expect(store.state['container-engine'].error).toBeNull();
  });

  it('ignores a list that is older than the one shown', async() => {
    const fetches = ['first', 'second', 'third'].map((name) => {
      const done = subscribe('same');

      return { name, done, request: pending.same };
    });
    const answer = async({ name, done, request }: typeof fetches[number]) => {
      request.resolve([item(name)]);
      await done;

      return Object.keys(store.state['container-engine'][type]);
    };

    // Show the second list without waiting for the third one.
    expect(await answer(fetches[1])).toEqual(['second']);
    expect(await answer(fetches[0])).toEqual(['second']);
    expect(await answer(fetches[2])).toEqual(['third']);
  });

  if (type === 'containers') {
    it('ignores an error if a newer fetch has started', async() => {
      const fetches = [subscribe('same')];
      const { reject } = pending.same;

      fetches.push(subscribe('same'));
      reject(new Error('no such object'));
      await fetches[0];
      expect(store.state['container-engine'].error).toBeNull();

      pending.same.reject(new Error('newest fetch failed'));
      await fetches[1];
      expect(store.state['container-engine'].error.error.message).toBe('newest fetch failed');
    });
  }

  it('ignores a list that arrives after unsubscribing', async() => {
    const fetch = subscribe('old');

    await store.dispatch('container-engine/unsubscribe');
    pending.old.resolve([item('old')]);
    await fetch;

    expect(store.state['container-engine'][type]).toBeNull();
  });
});

describe('container store with containerd events', () => {
  it('fetches the containers when the state of one changes, but not for an exec or another namespace', async() => {
    let State = 'created';
    let Ports: unknown = { '80/tcp': [{ HostIp: '0.0.0.0', HostPort: '5500' }] };
    let isDeleted = false;
    let sendEvent: (event: Record<'Topic' | 'Namespace' | 'ID' | 'Event', string>) => void = () => {};
    const client = {
      docker: {
        listContainers:      () => Promise.resolve(isDeleted ? [] : [{ Id: 'web', Names: ['web'], State, Started: 1, Ports }]),
        listNamespaces:      () => Promise.resolve([]),
        rdSubscribeToEvents: (callback: typeof sendEvent) => {
          sendEvent = callback;

          return { unsubscribe() {} };
        },
      },
    };
    const store = makeStore();
    const getContainer = () => store.state['container-engine'].containers.web;
    const sendTaskEvent = async(name: string, id: string, Namespace = 'default') => {
      sendEvent({ Topic: `/tasks/${ name }`, Namespace, ID: 'web', Event: JSON.stringify({ container_id: 'web', id }) });
      await new Promise(setImmediate);
    };

    await store.dispatch('container-engine/subscribe', { type: 'containers', client, namespace: 'default' });
    State = 'running';
    await sendTaskEvent('start', 'web');
    expect(getContainer()).toMatchObject({ state: 'running', started: new Date(1) });

    State = 'paused';
    await sendTaskEvent('paused', 'web');
    expect(getContainer().state).toBe('paused');

    State = 'running';
    await sendTaskEvent('resumed', 'web');
    expect(getContainer().state).toBe('running');

    State = 'exited';
    Ports = {};
    await sendTaskEvent('exec-started', 'health-probe');
    await sendTaskEvent('exit', 'health-probe');
    await sendTaskEvent('exit', 'web', 'k8s.io');
    expect(getContainer().state).toBe('running');
    await sendTaskEvent('exit', 'web');
    expect(getContainer()).toMatchObject({ state: 'exited', started: undefined });
    expect(getContainer().ports).toEqual({});

    isDeleted = true;
    sendEvent({ Topic: '/containers/delete', Namespace: 'default', ID: '', Event: '{"id":"web"}' });
    await new Promise(setImmediate);
    expect(store.state['container-engine'].containers).toEqual({});
  });
});
