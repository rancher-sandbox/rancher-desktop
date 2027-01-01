<template>
  <div class="containers">
    <banner
      v-if="errorMessage"
      color="error"
      @close="clearError"
    >
      {{ errorMessage }}
    </banner>
    <SortableTable
      ref="sortableTableRef"
      class="containersTable"
      :headers="headers"
      key-field="id"
      :rows="rows"
      no-rows-key="containers.sortableTables.noRows"
      :row-actions="true"
      :paging="true"
      :has-advanced-filtering="false"
      :loading="containers === null"
      group-by="projectGroup"
      :group-sort="['projectGroup']"
    >
      <template #header-middle>
        <div class="header-middle">
          <div v-if="supportsNamespaces">
            <label>{{ t('generic.namespace') }}</label>
            <select
              class="select-namespace"
              :value="namespace"
              @change="onChangeNamespace($event)"
            >
              <option
                v-for="item in namespaces"
                :key="item"
                :value="item"
                :selected="item === namespace"
              >
                {{ item }}
              </option>
            </select>
          </div>
        </div>
      </template>
      <template #col:containerState="{ row }">
        <td>
          <badge-state
            :color="isRunning(row) ? 'bg-success' : 'bg-darker'"
            :label="row.state"
          />
        </td>
      </template>
      <template #col:imageName="{ row }">
        <td>
          <span v-tooltip="getTooltipConfig(row.imageName)">
            {{ shortSha(row.imageName) }}
          </span>
        </td>
      </template>
      <template #col:containerName="{ row }">
        <td>
          <a
            v-tooltip="getTooltipConfig(row.containerName)"
            class="container-name-link"
            @click="onContainerNameClick($event, row)"
          >
            {{ shortSha(row.containerName) }}
          </a>
        </td>
      </template>
      <template #col:ports="{ row }">
        <td>
          <div class="port-container">
            <a
              v-for="[hostPort, containerPort] in row.portList.slice(0, 2)"
              :key="hostPort"
              target="_blank"
              class="link"
              @click="onPortClick($event, hostPort)"
            >
              {{ hostPort }}:{{ containerPort }}
            </a>

            <div
              v-if="shouldHaveDropdown(row.portList)"
              class="dropdown"
              @mouseenter="addDropDownPosition"
              @mouseleave="clearDropDownPosition"
            >
              <span>
                ...
              </span>
              <div class="dropdown-content">
                <a
                  v-for="[hostPort, containerPort] in row.portList.slice(2)"
                  :key="hostPort"
                  target="_blank"
                  class="link"
                  @click="onPortClick($event, hostPort)"
                >
                  {{ hostPort }}:{{ containerPort }}
                </a>
              </div>
            </div>
          </div>
        </td>
      </template>
      <template #group-row="{ group }">
        <tr
          class="group-row"
          :aria-expanded="!collapsed[group.ref]"
        >
          <td :colspan="headers.length + 1">
            <div class="group-tab">
              <i
                data-title="Toggle Expand"
                :class="{
                  icon: true,
                  'icon-chevron-right': !!collapsed[group.ref],
                  'icon-chevron-down': !collapsed[group.ref],
                }"
                @click.stop="toggleExpand(group.ref)"
              />
              {{ groupLabel(group.ref) }}
              <span v-if="!!collapsed[group.ref]"> ({{ group.rows.length }})</span>
            </div>
          </td>
        </tr>
      </template>
    </SortableTable>
  </div>
</template>

<script>
import { BadgeState, Banner } from '@rancher/components';
import dayjs from 'dayjs';
import { shell } from 'electron';
import merge from 'lodash/merge';
import { defineComponent } from 'vue';
import { mapGetters } from 'vuex';

import SortableTable from '@pkg/components/SortableTable';
import { mapTypedGetters, mapTypedState } from '@pkg/entry/store';
import { STANDALONE_CONTAINERS_GROUP } from '@pkg/store/container-engine';
import { showDeleteConfirmation } from '@pkg/utils/deleteConfirmation';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { isSelectionClick } from '@pkg/utils/platform';

/**
 * @import { Container } from '@pkg/store/container-engine'
 */

/**
 * @typedef { Object } Action
 * @property { string } label
 * @property { string } action
 * @property { boolean } enabled
 * @property { boolean } bulkable
 * @property { string } [bulkAction]
 */

/**
 * @typedef { Container } RowItem An item in the table row
 * @property { Action[] } [availableActions]
 * @property { (this: Container, containers?: Container[]) => void } [stopContainer]
 * @property { (this: Container, containers?: Container[]) => void } [restartContainer]
 * @property { (this: Container, containers?: Container[]) => void } [startContainer]
 * @property { (this: Container, containers?: Container[]) => Promise<void> } [deleteContainer]
 * @property { (this: Container) => void } [viewInfo]
 * @property { (readonly [number, number])[] } portList
 */

export default defineComponent({
  name:       'Containers',
  components: { SortableTable, BadgeState, Banner },
  data() {
    return {
      /** @type import('@pkg/config/settings').Settings | undefined */
      settings:                   undefined,
      /** @type string | null */
      execError:                  null,
      /** @type Record<string, boolean> */
      collapsed:                   {},
      /**
       * This timer is used to retry subscribing to events until the backend is
       * ready enough to update the vuex store.
       * @type ReturnType<typeof setTimeout> | undefined
       */
      subscribeTimer:       undefined,
      isClosed:             false,
      /**
       * The scroll position to go back to once the containers are listed.
       * @type number | undefined
       */
      pendingScrollTop:     undefined,
      headers:              [
        {
          name:  'containerState',
          label: this.t('containers.manage.table.header.state'),
        },
        {
          name:  'containerName',
          label: this.t('containers.manage.table.header.containerName'),
          sort:  ['containerName', 'image', 'imageName'],
        },
        {
          name:  'imageName',
          label: this.t('containers.manage.table.header.image'),
          sort:  ['imageName', 'containerName', 'imageName'],
        },
        {
          name:  'ports',
          label: this.t('containers.manage.table.header.ports'),
          sort:  ['ports', 'containerName', 'imageName'],
        },
        {
          name:  'uptime',
          label: this.t('containers.manage.table.header.started'),
          sort:  ['si', 'containerName', 'imageName'],
          width: 120,
        },
      ],
    };
  },
  computed: {
    ...mapGetters('k8sManager', { isK8sReady: 'isReady' }),
    ...mapTypedState('container-engine', ['containers', 'namespaces']),
    ...mapTypedState('container-engine', { listedNamespace: 'namespace' }),
    ...mapTypedGetters('container-engine', ['namespace', 'supportsNamespaces', 'error']),
    /** @returns {RowItem[]} */
    rows() {
      if (!this.containers) {
        return [];
      }

      // A menu or dialog can stay open after the list has changed. Its commands
      // must still run in the namespace of these rows.
      const namespace = this.listedNamespace;

      return Object.values(this.containers)
        .filter(container => {
          // Filter out containers from the 'kube-system' namespace
          return this.supportsNamespaces || container.labels['io.kubernetes.pod.namespace'] !== 'kube-system';
        })
        .sort((a, b) => {
          // Sort by status, showing running first.
          if ((a.state === 'running' || b.state === 'running') && a.state !== b.state) {
            // One of the two is running; put that first.
            return a.state === 'running' ? -1 : 1;
          }
          // Both or running, or neither.
          return a.state.localeCompare(b.state) || a.id.localeCompare(b.id);
        })
        .map(container => merge({}, container, {
          uptime:           container.started && dayjs(container.started).toNow(true),
          availableActions: this.getContainerActions(container),
          stopContainer:    (args) => {
            this.execCommand('stop', this.containerCommandTarget(container, args), namespace);
          },
          restartContainer:   (args) => {
            this.execCommand('restart', this.containerCommandTarget(container, args), namespace);
          },
          startContainer:   (args) => {
            this.execCommand('start', this.containerCommandTarget(container, args), namespace);
          },
          deleteContainer:   async(args) => {
            const targets = this.containerCommandTarget(container, args);

            if (await this.confirmDelete(targets)) {
              await this.execCommand('rm', targets, namespace);
            }
          },
          viewInfo: () => {
            this.viewInfo(container);
          },
          portList: this.getPortList(container),
        }));
    },
    /** @returns {boolean} Whether there is a scroll position to go back to, and rows to scroll. */
    canRestoreScroll() {
      return !!this.containers && this.pendingScrollTop !== undefined;
    },
    errorMessage() {
      if (this.execError) {
        return this.execError;
      }
      switch (this.error?.source) {
      case 'containers': case 'namespaces': {
        const error = this.error.error;

        return `${ error?.stderr ?? error }`;
      }
      }
      return null;
    },
  },
  mounted() {
    this.$store.dispatch('page/setHeader', { titleKey: 'containers.title' });
    this.restoreView();

    ipcRenderer.on('settings-read', this.onSettingsRead);

    ipcRenderer.send('settings-read');

    ipcRenderer.on('settings-update', this.updateSettings);

    this.subscribe().catch(console.error);
  },
  beforeRouteLeave(to, from) {
    // When going back or forward, the current history entry is already the target's.
    if (window.history.state?.current === from.fullPath) {
      this.saveView();
    }
  },
  beforeUnmount() {
    this.isClosed = true;
    ipcRenderer.removeListener('settings-read', this.onSettingsRead);
    ipcRenderer.removeListener('settings-update', this.updateSettings);
    this.$store.dispatch('container-engine/unsubscribe').catch(console.error);
    clearTimeout(this.subscribeTimer);
  },
  methods: {
    /**
     * @param container {Container} The container in this row.
     * @param args {Container[] | undefined} The bulk selection from the table's action bar, if any.
     * @returns {Container[]} The bulk selection if there is one, otherwise the row's container.
     */
    containerCommandTarget(container, args) {
      return args?.length ? args : [container];
    },
    /**
     * Ask the user to confirm deleting the given containers.
     * @param containers {Container[]} The containers to delete, listed by name in the dialog.
     * @returns {Promise<boolean>} Whether the user chose to delete them.
     */
    async confirmDelete(containers) {
      return await showDeleteConfirmation({
        title:   this.t('containers.confirmDelete.title'),
        message: this.t('containers.confirmDelete.message', { count: containers.length }),
        confirm: this.t('containers.confirmDelete.confirm'),
        cancel:  this.t('generic.cancel'),
        names:   containers.map(container => container.containerName),
      });
    },
    getContainerActions(container) {
      return [
        {
          label:      this.t('containers.manage.table.action.info'),
          action:     'viewInfo',
          enabled:    true,
          bulkable:   false,
        },
        {
          label:      this.t('containers.manage.table.action.stop'),
          action:     'stopContainer',
          enabled:    this.isRunning(container),
          bulkable:   true,
          bulkAction: 'stopContainer',
        },
        {
          label:      this.t('containers.manage.table.action.restart'),
          action:     'restartContainer',
          enabled:    this.isRunning(container),
          bulkable:   true,
          bulkAction: 'restartContainer',
        },
        {
          label:      this.t('containers.manage.table.action.start'),
          action:     'startContainer',
          enabled:    this.isStopped(container),
          bulkable:   true,
          bulkAction: 'startContainer',
        },
        {
          label:      this.t('images.manager.table.action.delete'),
          action:     'deleteContainer',
          enabled:    this.isStopped(container),
          bulkable:   true,
          bulkAction: 'deleteContainer',
        },
      ];
    },
    async subscribe() {
      clearTimeout(this.subscribeTimer);
      try {
        if (!window.ddClient || !this.isK8sReady || !this.settings) {
          this.subscribeTimer = setTimeout(() => this.subscribe(), 1_000);
          return;
        }
        await this.$store.dispatch('container-engine/subscribe', {
          type:      'containers',
          client:    window.ddClient,
        });
      } catch (error) {
        console.error('There was a problem subscribing to container events:', { error });
      }
    },

    onSettingsRead(_event, settings) {
      this.settings = settings;
      this.subscribe().catch(console.error);
    },

    updateSettings(_event, settings) {
      this.settings = settings;
      this.checkSelectedNamespace();
    },

    checkSelectedNamespace() {
      if (!this.supportsNamespaces || !this.namespaces?.length) {
        // Nothing to verify yet
        return;
      }
      if (!this.namespaces.includes(this.namespace)) {
        const K8S_NAMESPACE = 'k8s.io';
        const defaultNamespace = this.namespaces.includes(K8S_NAMESPACE) ? K8S_NAMESPACE : this.namespaces[0];

        ipcRenderer.invoke('settings-write',
          { containers: { namespace: defaultNamespace } } );
      }
    },
    async onChangeNamespace(event) {
      const { value } = event.target;
      if (value !== this.namespace) {
        // The saved position belongs to the containers of the previous namespace.
        this.pendingScrollTop = undefined;
        await ipcRenderer.invoke('settings-write',
          { containers: { namespace: value } } );
        if (this.isClosed) {
          return;
        }
        this.$store.dispatch('container-engine/subscribe', {
          type:      'containers',
          client:    window.ddClient,
          namespace: value,
        });
      }
    },
    clearDropDownPosition(e) {
      const target = e.target;

      const dropdownContent = target.querySelector('.dropdown-content');

      if (dropdownContent) {
        dropdownContent.style.top = '';
      }
    },
    addDropDownPosition(e) {
      const table = this.$refs.sortableTableRef.$el;
      const target = e.target;

      const dropdownContent = target.querySelector('.dropdown-content');

      if (dropdownContent) {
        const dropdownRect = target.getBoundingClientRect();
        const tableRect = table.getBoundingClientRect();
        const targetTopPos = dropdownRect.top - tableRect.top;
        const tableHeight = tableRect.height;

        if (targetTopPos < tableHeight / 2) {
          // Show dropdownContent below the target
          dropdownContent.style.top = `${ dropdownRect.bottom }px`;
        } else {
          // Show dropdownContent above the target
          dropdownContent.style.top = `${ dropdownRect.top - dropdownContent.getBoundingClientRect().height }px`;
        }
      }
    },
    /**
     * @param event {MouseEvent}
     * @param container {RowItem}
     */
    onContainerNameClick(event, container) {
      if (isSelectionClick(event)) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      this.viewInfo(container);
    },
    /**
     * @param event {MouseEvent}
     * @param hostPort {number}
     */
    onPortClick(event, hostPort) {
      if (isSelectionClick(event)) {
        return;
      }
      this.openUrl(hostPort);
    },
    viewInfo(container) {
      this.$router.push(`/containers/info/${ container.id }`);
    },

    /**
     * Keep how the table is shown in the current history entry, so that only
     * going back to this entry restores it.
     * @returns {void}
     */
    saveView() {
      const { sortBy, descending, page, eventualSearchQuery } = this.$refs.sortableTableRef;
      // Before the containers are listed, the page hasn't scrolled back yet.
      const keepScrollTop = this.pendingScrollTop !== undefined && this.showsSavedView();
      const containersView = {
        sortBy,
        descending,
        page,
        searchQuery: eventualSearchQuery,
        // The history can't clone a Vue proxy.
        collapsed:   { ...this.collapsed },
        scrollTop:   keepScrollTop ? this.pendingScrollTop : document.querySelector('main')?.scrollTop,
      };

      window.history.replaceState({ ...window.history.state, containersView }, '');
    },

    /**
     * Show the table as saved in the current history entry, if it was.
     * @returns {void}
     */
    restoreView() {
      const view = window.history.state?.containersView;

      if (!view) {
        return;
      }

      const table = this.$refs.sortableTableRef;

      // Changing the sort goes to the first page, so set the page after it.
      table.changeSort(view.sortBy, view.descending);
      table.setPage(view.page);
      // The table debounces eventualSearchQuery; set both to filter right away.
      table.searchQuery = view.searchQuery;
      table.eventualSearchQuery = view.searchQuery;
      this.collapsed = { ...view.collapsed };
      this.pendingScrollTop = view.scrollTop;
    },

    /** @returns {boolean} Whether the table still has the sort, search and page of the saved view. */
    showsSavedView() {
      const view = window.history.state?.containersView;

      if (!view) {
        return false;
      }

      const { sortBy, descending, page, eventualSearchQuery } = this.$refs.sortableTableRef;

      return sortBy === view.sortBy && descending === view.descending &&
        page === view.page && eventualSearchQuery === view.searchQuery;
    },

    /** @param container {RowItem} */
    isRunning(container) {
      return container.state === 'running' || container.status === 'Up';
    },
    /** @param container {RowItem} */
    isStopped(container) {
      return container.state === 'created' || container.state === 'exited';
    },
    /**
     * Execute a command against some containers
     * @param command {string} The command to run
     * @param containers {Container[]} The containers to affect
     * @param namespace {string | undefined} The namespace of the containers
     */
    async execCommand(command, containers, namespace) {
      try {
        const ids = containers.map(container => container.id);
        const options = { cwd: '/' };

        console.info(`Executing command ${ command } on container ${ ids }`);
        if (this.supportsNamespaces) {
          options.namespace = namespace;
        }

        const { stderr, stdout } = await window.ddClient.docker.cli.exec(command, [...ids], options);

        if (stderr) {
          throw new Error(stderr);
        }

        return stdout;
      } catch (error) {
        const extractErrorMessage = (err) => {
          const rawMessage = err?.message || err?.stderr || err || '';

          if (typeof rawMessage === 'string') {
            // Extract message from fatal/error format: time="..." level=fatal msg="actual message"
            const msgMatch = rawMessage.match(/msg="((?:[^"\\]|\\.)*)"/);
            if (msgMatch) {
              return msgMatch[1];
            }

            // Fallback: remove timestamp and level prefixes
            const cleanedMessage = rawMessage
              .replace(/time="[^"]*"\s*/g, '')
              .replace(/level=(fatal|error|info)\s*/g, '')
              .replace(/msg="/g, '')
              .replace(/"\s*Error: exit status \d+/g, '')
              .trim();

            if (cleanedMessage) {
              return cleanedMessage;
            }
          }

          return `Failed to execute command: ${ command }`;
        };

        this.execError = extractErrorMessage(error);
        console.error(`Error executing command ${ command }`, error);
      }
    },
    shortSha(sha) {
      const prefix = 'sha256:';

      if (sha.includes(prefix)) {
        const startIndex = sha.indexOf(prefix) + prefix.length;
        const actualSha = sha.slice(startIndex);

        return `${ sha.slice(0, startIndex) }${ actualSha.slice(0, 3) }..${ actualSha.slice(-3) }`;
      }

      return sha;
    },
    getTooltipConfig(sha) {
      if (!sha.includes('sha256:')) {
        return { content: undefined };
      }

      return { content: sha };
    },
    /**
     * @param container {Container}
     * @returns {[number, number][]} (host port, container port) tuples, sorted by host port.
     */
    getPortList(container) {
      /** @type [string, { HostIp: string, HostPort: string}][] */
      const rawPorts = Object.entries(container.ports).filter(([, host]) => !!host);
      // Convert to a map to make sure it's unique by host port
      /** @type Record<string, string> */
      const mapping = Object.fromEntries(rawPorts.flatMap(([portDef, entries]) => {
        return entries.map(({ HostPort }) => [HostPort, portDef.split('/')[0]]);
      }));
      return Object.entries(mapping).map(([h, c]) => [parseInt(h, 10), parseInt(c, 10)]);
    },
    /** @param ports {(readonly [number, number])[]} */
    shouldHaveDropdown(ports) {
      if (!ports) {
        return false;
      }

      return ports.length >= 3;
    },
    openUrl(hostPort) {
      if ([80, 443].includes(hostPort)) {
        hostPort === 80 ? shell.openExternal(`http://localhost`) : shell.openExternal(`https://localhost`);
      } else {
        return shell.openExternal(`http://localhost:${ hostPort }`);
      }
    },

    toggleExpand(group) {
      this.collapsed[group] = !this.collapsed[group];
    },

    /**
     * @param group {string} The group key (a container's projectGroup).
     * @returns {string} The text shown in the group's header row.
     */
    groupLabel(group) {
      // Compose project and pod names are user data; only the standalone group
      // has a fixed English key that needs a translated label.
      return group === STANDALONE_CONTAINERS_GROUP ? this.t('containers.manage.table.group.standalone') : group;
    },

    clearError() {
      this.execError = null;
      switch (this.error?.source) {
      case 'namespaces': case 'containers':
        this.$store.commit('container-engine/SET_ERROR', null);
      }
    },
  },
  watch: {
    // The containers may already be listed when the page mounts, so watching them is not enough.
    async canRestoreScroll(canRestoreScroll) {
      if (!canRestoreScroll) {
        return;
      }

      const scrollTop = this.pendingScrollTop;

      this.pendingScrollTop = undefined;

      // Wait for the rows to be rendered; there is nothing to scroll before that.
      await this.$nextTick();

      // The position is meaningless if the user sorted or searched during the
      // load, or if the saved page no longer exists.
      if (!this.showsSavedView()) {
        return;
      }

      const main = document.querySelector('main');

      if (main) {
        main.scrollTop = scrollTop;
      }
    },
    namespace(namespace) {
      // The page has already subscribed if the user selected the namespace here.
      if (namespace !== this.listedNamespace) {
        this.subscribe().catch(console.error);
      }
    },
    isK8sReady(isK8sReady) {
      if (!isK8sReady) {
        // The backend went from ready -> unready, unsubscribe and restart.
        this.$store.dispatch('container-engine/unsubscribe').catch(console.error);
        this.subscribe().catch(console.error);
      }
    },
  },
});
</script>

<style lang="scss" scoped>
.containers {
  &-status {
    padding: 8px 5px;
  }

  .group-row {
    .group-tab {
      font-weight: bold;
      .icon {
        cursor: pointer;
      }
    }
    &[aria-expanded="false"] {
      :deep(~ .main-row) {
        visibility: collapse;
        .checkbox-container {
          /* When using visibility:collapse, the row selection checkbox produces
           * some artifacts; force it to display:none to avoid flickering. */
          display: none;
        }
      }
    }
  }
}

.dropdown {
  position: relative;
  display: inline-block;

  span {
    cursor: pointer;
    padding: 5px;
  }

  &-content {
    display: none;
    position: fixed;
    z-index: 1;
    border-start-start-radius: var(--border-radius);
    background: var(--default);
    padding: 5px;
    transition: all 0.5s ease-in-out;

    a {
      display: block;
      padding: 5px 0;
    }
  }

  &:hover {
    & > .dropdown-content {
      display: block;
    }
  }
}

.link {
  cursor: pointer;
  text-decoration: none;
}

.state-container {
  padding: 8px 5px;
  margin-top: 5px;
}

.select-namespace {
  max-width: 24rem;
  min-width: 8rem;
}

.containersTable :deep(.search-box) {
  align-self: flex-end;
}
.containersTable :deep(.bulk) {
  align-self: flex-end;
}

.container-name-link {
  color: var(--link);
  cursor: pointer;
  text-decoration: none;

  &:hover {
    text-decoration: underline;
    color: var(--link-hover);
  }
}

.port-container {
  display: flex;
  gap: 5px;
}
</style>
