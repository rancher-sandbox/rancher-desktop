import { MutationTree, Dispatch, GetterTree } from 'vuex';

import { ActionTree, MutationsType } from './ts-helpers';

import { ContainerEngine } from '@pkg/config/settings';
import type { RDXClient } from '@pkg/preload/extensions';

type ValidContainerEngine = Exclude<ContainerEngine, ContainerEngine.NONE>;
type SubscriberType = 'containers' | 'volumes';
type ErrorSource = 'containers' | 'volumes' | 'namespaces';

export interface ContainerMount {
  Type:        string;
  Source:      string;
  Destination: string;
  RW:          boolean;
  Mode:        string;
}

export interface ContainerInspectData {
  Id:      string;
  Name:    string;
  Created: string;
  State: {
    Status:     string;
    StartedAt:  string;
    FinishedAt: string;
  };
  Config: {
    Image:      string;
    Env:        string[] | null;
    Cmd:        string[] | null;
    Entrypoint: string[] | null;
    Labels:     Record<string, string> | null;
  };
  HostConfig: {
    CapAdd:  string[] | null;
    CapDrop: string[] | null;
  };
  Mounts:           ContainerMount[];
  NetworkSettings?: {
    IPAddress: string;
    Ports:     Record<string, ({ HostIp: string; HostPort: string }[]) | null>;
    Networks:  Record<string, { IPAddress: string }>;
  };
  Args: string[];
}

/**
 * Shared extension API container list result parts
 */
interface ApiContainer {
  Id:      string;
  Command: string;
  Created: number;
  Started: number;
  Image:   string;
  ImageID: string;
  Status:  string;
  Mounts:       {
    Type:        string;
    Name?:       string;
    Source:      string;
    Destination: string;
    Mode:        string;
    RW:          boolean;
    Propagation: string;
  }[];
  SizeRootFs: number;
  SizeRw:     number;
  Ports:      Record</* port/proto */string, { HostIp: string, HostPort: string }[] | null>;
  Labels:     Record<string, string>;
  State:      string;
  Names:      string[];
}

/**
 * The container API response from moby.
 */
interface MobyContainer extends ApiContainer {
  ImageID: string; // sha256:...
  Mounts:  (ApiContainer['Mounts'][number] & { Driver: string })[];
  State:   'created' | 'running' | 'paused' | 'restarting' | 'removing' | 'exited' | 'dead';
}

/**
 * The container API response from nerdctl.
 * @see github.com/containerd/nerdctl/v2/pkg/cmd/container#ListItem
 */
interface NerdctlContainer extends ApiContainer {
  ImageID: string; // same as Image, registry/image:tags
  Status:  'Created' | 'Paused' | 'Pausing' | 'Unknown' | 'Up' | string;
  State:   'created' | 'running' | 'paused' | 'pausing' | 'unknown' | 'exited' | 'restarting' | '';
}

/**
 * The projectGroup of containers outside any compose project or Kubernetes pod.
 * It doubles as the grouping and sort key, so it stays untranslated here; the
 * Containers page shows a translated label in its place.
 */
export const STANDALONE_CONTAINERS_GROUP = 'Standalone Containers';

/**
 * Each container is an object to be described in the UI.
 */
export interface Container {
  id:            string;
  containerName: string;
  imageName:     string;
  state:         MobyContainer['State'] | NerdctlContainer['State'];
  started:       Date | undefined;
  projectGroup:  string;
  labels:        Record<string, string>;
  ports:         Record<string, { HostIp: string, HostPort: string }[] | null>;
}

export interface Volume {
  Name:       string;
  Driver:     string;
  Mountpoint: string;
  Labels:     Record<string, string>;
  Scope:      'local' | 'global';
  Options:    Record<string, any>;
  UsageData: {
    Size?:     number;
    RefCount?: number;
  };
  CreatedAt: string;
  Created:   number;
}

class Subscriber {
  subscription?: { unsubscribe(): void };
  destroy() {
    this.subscription?.unsubscribe();
  }
}

type SubscriberConstructor =
  new (client: RDXClient, dispatch: Dispatch, namespace?: string) => Subscriber;

class MobyContainerSubscriber extends Subscriber {
  constructor(client: RDXClient, dispatch: Dispatch) {
    super();
    this.subscription = client.docker.rdSubscribeToEvents(
      () => dispatch('fetchContainers'),
      {
        filters: {
          type:  ['container'],
          event: ['create', 'start', 'restart', 'stop', 'die', 'kill', 'pause', 'unpause', 'rename', 'update', 'destroy', 'remove'],
        },
      });
  }
}

class MobyVolumeSubscriber extends Subscriber {
  constructor(client: RDXClient, dispatch: Dispatch) {
    super();
    this.subscription = client.docker.rdSubscribeToEvents(
      () => dispatch('fetchVolumes'),
      {
        filters: {
          type:  ['volume'],
          event: ['create', 'destroy', 'mount', 'unmount'],
        },
      });
  }
}

class NerdctlContainerSubscriber extends Subscriber {
  constructor(client: RDXClient, dispatch: Dispatch, namespace?: string) {
    super();
    // Nerdctl does not support the filtering we need
    this.subscription = client.docker.rdSubscribeToEvents(
      (event) => {
        const { Topic: topic, Namespace: eventNamespace, ID: containerId, Event: details } = event as any;
        // containerd also sends /tasks/ events for every exec, including health
        // probes. Ignore those, because each fetch runs two nerdctl commands.
        // When an exec ends, the `id` in its /tasks/exit event is the ID of the
        // exec, not of the container.
        const stateChanged = ['/tasks/start', '/tasks/paused', '/tasks/resumed'].includes(topic) ||
          (topic === '/tasks/exit' && JSON.parse(details).id === containerId);

        if (topic.startsWith('/namespaces/')) {
          dispatch('fetchNamespaces');
        } else if (eventNamespace === namespace && (topic.startsWith('/containers/') || stateChanged)) {
          // Nerdctl sends the events of every namespace, including those of
          // Kubernetes pods.
          dispatch('fetchContainers');
        }
      },
    );
  }
}

class NerdctlVolumeSubscriber extends Subscriber {
  interval: ReturnType<typeof setInterval>;
  constructor(client: RDXClient, dispatch: Dispatch) {
    super();
    // Nerdctl does not support volume events; set up polling instead.
    this.interval = setInterval(() => dispatch('fetchVolumes'), 2_000);
    // But we still want the events for namespaces
    this.subscription = client.docker.rdSubscribeToEvents(
      (event) => {
        const topic: string = (event as any).Topic;
        if (topic.startsWith('/namespaces/')) {
          dispatch('fetchNamespaces');
        }
      },
    );
  }

  override destroy() {
    clearInterval(this.interval);
    super.destroy();
  }
}

function subscriberConstructor(backend: ValidContainerEngine, type: SubscriberType): SubscriberConstructor {
  return {
    'moby:containers':       MobyContainerSubscriber,
    'moby:volumes':          MobyVolumeSubscriber,
    'containerd:containers': NerdctlContainerSubscriber,
    'containerd:volumes':    NerdctlVolumeSubscriber,
  }[`${ backend }:${ type }` as const];
}

export interface ContainersState {
  /** The backend in use; this may not match the committed preferences. */
  backend:     ContainerEngine;
  /** The type of object to monitor. */
  type:        SubscriberType;
  client:      RDXClient | null;
  namespaces:  string[] | null;
  namespace:   string | undefined;
  subscriber:  Subscriber | null;
  containers:  Record<string, Container> | null;
  volumes:     Record<string, Volume> | null;
  inspectData: Record<string, ContainerInspectData>;
  /** The last error encountered, plus which fetch caused it. */
  error:       { source: ErrorSource, error: Error } | null;
}

export const state: () => ContainersState = () => ({
  backend:     ContainerEngine.NONE,
  type:        'containers',
  client:      null,
  namespaces:  null,
  namespace:   undefined,
  subscriber:  null,
  containers:  null,
  volumes:     null,
  inspectData: {},
  error:       null,
});

type BulkParams = Pick<ContainersState, 'backend' | 'type' | 'client' | 'namespace'>;

export const mutations = {
  SET_SUBSCRIBER(state, subscriber) {
    state.subscriber?.destroy();
    state.subscriber = subscriber;
  },
  SET_NAMESPACES(state, namespaces) {
    state.namespaces = Array.isArray(namespaces) ? namespaces.sort() : namespaces;
  },
  SET_CONTAINERS(state, containers) {
    state.containers = containers;
  },
  SET_VOLUMES(state, volumes) {
    state.volumes = volumes;
  },
  SET_ERROR(state, error) {
    state.error = error;
  },
  SET_INSPECT_DATA(state, inspectData) {
    state.inspectData = inspectData;
  },
  SET_PARAMS(state, params: BulkParams) {
    const namespaceChanged = params.namespace !== state.namespace;
    let clearData = false;
    switch (true) {
    case params.backend !== state.backend:
    case params.type !== state.type:
    case params.client === null:
      clearData = true;
    }
    if (clearData) {
      state.namespaces = null;
    }
    if (clearData || namespaceChanged) {
      state.subscriber?.destroy();
    }
    Object.assign(state, params);
    if (clearData || namespaceChanged) {
      state.subscriber = null;
      state.containers = null;
      state.volumes = null;
      state.inspectData = {};
    }
  },
} satisfies Partial<MutationsType<ContainersState>> & MutationTree<ContainersState>;

/** The number of fetches started so far. */
let fetchCount = 0;
/** For each source, the number of its newest started fetch. */
const newestStarted: Record<ErrorSource, number> = { containers: 0, volumes: 0, namespaces: 0 };
/** For each source, the number of its newest accepted fetch. */
const newestAccepted: Record<ErrorSource, number> = { containers: 0, volumes: 0, namespaces: 0 };

/**
 * Remember what the store shows when a fetch starts, so that the fetch can
 * discard its result if the user has since changed the namespace or left the
 * page, or if the store already has the result of a newer fetch.
 * @returns A function for the fetch to call before it stores its result or
 *          error. It returns false if the fetch must discard them. With
 *          `onlyNewest`, it also returns false if a newer fetch has started.
 */
function trackFetch(state: ContainersState, source: ErrorSource): (onlyNewest?: boolean) => boolean {
  const { client, namespace, backend, type } = state;
  const subscribed = !!state.subscriber;
  const fetchNumber = newestStarted[source] = ++fetchCount;

  return (onlyNewest = false) => {
    const accepted = state.client === client && state.namespace === namespace &&
      state.backend === backend && state.type === type &&
      // Unsubscribing keeps the parameters above, so check the subscriber too.
      !(subscribed && !state.subscriber) &&
      // Don't insist on the newest fetch. If each new fetch started before the
      // previous one ended, the page would never update.
      fetchNumber >= (onlyNewest ? newestStarted : newestAccepted)[source];

    if (accepted) {
      newestAccepted[source] = fetchNumber;
    }

    return accepted;
  };
}

type SubscribeParams = Omit<BulkParams, 'backend' | 'namespace'> & Partial<Pick<BulkParams, 'namespace'>>;

export const actions = {
  async subscribe({ commit, state, dispatch, getters }, params: SubscribeParams) {
    state.subscriber?.destroy();
    commit('SET_PARAMS', { ...params, backend: getters.backend, namespace: params.namespace ?? getters.namespace });
    if (state.backend === ContainerEngine.NONE) {
      return;
    }
    const constructor = subscriberConstructor(state.backend, state.type);
    if (state.client) {
      commit('SET_SUBSCRIBER', new constructor(state.client, dispatch, state.namespace));
      const type = state.type.replace(/^(.)/, c => c.toUpperCase()) as Capitalize<SubscriberType>;
      const tasks = [dispatch(`fetch${ type }`)];

      if (getters.supportsNamespaces) {
        tasks.push(dispatch('fetchNamespaces'));
      }
      await Promise.all(tasks);
    } else {
      commit('SET_SUBSCRIBER', null);
    }
  },
  unsubscribe({ commit, state }) {
    state.subscriber?.destroy();
    state.subscriber = null;
    // Clear the state; this is needed if the backend becomes unready.
    state.containers = null;
    state.volumes = null;
  },
  async fetchNamespaces({ commit, state, getters }) {
    const accept = trackFetch(state, 'namespaces');

    try {
      const { client } = state;

      if (!getters.supportsNamespaces) {
        commit('SET_NAMESPACES', null);
        return;
      }

      const namespaces = await client?.docker.listNamespaces() ?? null;

      if (!accept()) {
        return;
      }
      commit('SET_NAMESPACES', namespaces);
      if (state.error?.source === 'namespaces') {
        commit('SET_ERROR', null);
      }
    } catch (error: any) {
      if (accept()) {
        commit('SET_ERROR', { source: 'namespaces', error });
      }
    }
  },
  async fetchContainers({ commit, getters, state }) {
    const accept = trackFetch(state, 'containers');

    try {
      const { client, namespace } = state;
      const options = { all: true, namespace: getters.supportsNamespaces ? namespace : undefined };
      const apiContainers = await client?.docker.listContainers(options) ?? [];

      if (!accept()) {
        return;
      }

      const containers = state.containers ?? {};
      const ids = new Set<string>();

      // Update containers in-place to maintain any UI state
      for (const container of apiContainers as (NerdctlContainer | MobyContainer)[]) {
        const k8sPodName = container.Labels?.['io.kubernetes.pod.name'];
        const k8sNamespace = container.Labels?.['io.kubernetes.pod.namespace'];
        const composeProject = container.Labels?.['com.docker.compose.project'];
        let state = container.State;
        let projectGroup = STANDALONE_CONTAINERS_GROUP;

        if (k8sPodName && k8sNamespace) {
          projectGroup = `${ k8sNamespace }/${ k8sPodName }`;
        } else if (composeProject) {
          projectGroup = composeProject;
        }

        if (!state) {
          // For containerd, stopped containers may have no state; try status.
          state = container.Status.split(/\s+/)[0].toLowerCase() as any || 'exited';
        }

        const info: Container = {
          id:            container.Id,
          containerName: container.Names[0].replace(/^\//, '').replace(/_[a-z0-9-]{36}_[0-9]+/, ''),
          imageName:     container.Image,
          state,
          started:       undefined,
          labels:        container.Labels ?? {},
          ports:         container.Ports,
          projectGroup,
        };

        if (container.State === 'running' && container.Started) {
          info.started = new Date(container.Started);
        }
        containers[container.Id] = Object.assign(containers[container.Id] ?? {}, info);
        ids.add(container.Id);
      }
      // Remove containers that no longer exist
      for (const id of Object.keys(containers)) {
        if (!ids.has(id)) {
          delete containers[id];
        }
      }
      // Remove stale inspect data for containers that no longer exist
      const inspectData = { ...state.inspectData };
      for (const id of Object.keys(inspectData)) {
        if (!ids.has(id)) {
          delete inspectData[id];
        }
      }
      commit('SET_INSPECT_DATA', inspectData);
      commit('SET_CONTAINERS', containers);
      if (state.error?.source === 'containers') {
        commit('SET_ERROR', null);
      }
    } catch (error: any) {
      // Listing fails if a container is deleted meanwhile. If the deletion has
      // already started another fetch, leave it to that one to report an error.
      if (accept(true)) {
        commit('SET_ERROR', { source: 'containers', error });
      }
    }
  },
  async fetchContainerInspect({ commit, state }, { containerId, namespace }: { containerId: string, namespace?: string }) {
    const { client } = state;

    if (!client) {
      throw new Error('Container client is not available');
    }
    const args = [
      ...(namespace ? [`--namespace=${ namespace }`] : []),
      containerId,
    ];
    const result = await client.docker.cli.exec('inspect', args);
    const parsed = result.parseJsonObject() as ContainerInspectData[];

    if (parsed[0]) {
      commit('SET_INSPECT_DATA', { ...state.inspectData, [containerId]: parsed[0] });
    }
  },
  async fetchVolumes({ commit, getters, state }) {
    const accept = trackFetch(state, 'volumes');

    try {
      const { client, namespace } = state;
      const options = { namespace: getters.supportsNamespaces ? namespace : undefined };
      const apiVolumes = await client?.docker.rdListVolumes(options) ?? [];

      if (!accept()) {
        return;
      }

      const volumes = state.volumes ?? {};
      const names = new Set<string>();

      // Update volumes in-place to maintain any UI state.
      for (const volume of apiVolumes) {
        volumes[volume.Name] = Object.assign(volumes[volume.Name] ?? {}, volume);
        names.add(volume.Name);
      }
      // Remove volumes that no longer exist
      for (const name of Object.keys(volumes)) {
        if (!names.has(name)) {
          delete volumes[name];
        }
      }
      commit('SET_VOLUMES', volumes);
      if (state.error?.source === 'volumes') {
        commit('SET_ERROR', null);
      }
    } catch (error: any) {
      if (accept()) {
        commit('SET_ERROR', { source: 'volumes', error });
      }
    }
  },
} satisfies ActionTree<ContainersState, any, typeof mutations, typeof getters>;

export const getters = {
  backend(_state, _getters, rootState): ContainerEngine {
    return rootState.preferences.initialPreferences?.containerEngine?.name ?? ContainerEngine.NONE;
  },
  supportsNamespaces(state) {
    return state.backend === ContainerEngine.CONTAINERD;
  },
  namespace(_state, _getters, rootState): string | undefined {
    return rootState.preferences.initialPreferences?.containers?.namespace;
  },
  error(state) {
    return state.error;
  },
} satisfies GetterTree<ContainersState, any>;
