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
      :rows-per-page="10"
      :has-advanced-filtering="false"
      :loading="containers === null"
      group-by="projectGroup"
      :group-sort="['projectGroup']"
      @selection="onSelectionChange"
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
            @click.stop.prevent="viewInfo(row)"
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
              @click="openUrl(hostPort)"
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
                  @click="openUrl(hostPort)"
                >
                  {{ hostPort }}:{{ containerPort }}
                </a>
              </div>
            </div>
          </div>
        </td>
      </template>
      <template #group-row="{ group, fullColspan }">
        <tr
          class="group-row"
          :aria-expanded="!collapsed[group.ref]"
          :data-testid="`container-group-${group.ref}`"
        >
          <td
            class="row-check"
            align="middle"
          >
            <!--
              Pass the accessible name via `:label` (not `:aria-label`): the
              Checkbox puts `label` on its inner `role="checkbox"` element,
              whereas a bare `aria-label` attribute would fall through to the
              wrapper. The visible label text is hidden with CSS below.
            -->
            <Checkbox
              class="group-select-checkbox"
              :data-testid="`container-group-select-${group.ref}`"
              :label="t('containers.manage.table.group.selectAll', { group: group.ref })"
              :value="isGroupSelected(group) || isGroupIndeterminate(group)"
              :indeterminate="isGroupIndeterminate(group)"
              @update:value="setGroupSelected(group, $event)"
              @click.stop
            />
          </td>
          <td :colspan="fullColspan - 1">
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
              {{ group.ref }}
              <!--
                Always show the project's full container count. Groups can span
                multiple pages (10 rows/page), so the rows visible under this
                header may be only a slice; the total makes that discoverable.
              -->
              <span class="group-count"> ({{ projectTotals[group.ref] ?? group.rows.length }})</span>
            </div>
          </td>
        </tr>
      </template>
    </SortableTable>
  </div>
</template>

<script>
import { BadgeState, Banner, Checkbox } from '@rancher/components';
import dayjs from 'dayjs';
import { shell } from 'electron';
import merge from 'lodash/merge';
import { defineComponent } from 'vue';
import { mapGetters } from 'vuex';

import SortableTable from '@pkg/components/SortableTable';
import { mapTypedGetters, mapTypedState } from '@pkg/entry/store';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

/**
 * @import { Container } from '@pk/store/containers'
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
 * @property { (this: Container, containers?: Container[]) => void } [deleteContainer]
 * @property { (this: Container) => void } [viewInfo]
 * @property { (readonly [number, number])[] } portList
 */

export default defineComponent({
  name:       'Containers',
  components: { SortableTable, BadgeState, Banner, Checkbox },
  data() {
    return {
      /** @type import('@pkg/config/settings').Settings | undefined */
      settings:                   undefined,
      /** @type string | null */
      execError:                  null,
      /** @type Record<string, boolean> */
      collapsed:                   {},
      /** @type RowItem[] */
      selectedRows:                [],
      /**
       * This timer is used to retry subscribing to events until the backend is
       * ready enough to update the vuex store.
       * @type ReturnType<typeof setTimeout> | undefined
       */
      subscribeTimer:       undefined,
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
    ...mapTypedGetters('container-engine', ['namespace', 'supportsNamespaces', 'error']),
    /** @returns {RowItem[]} */
    rows() {
      if (!this.containers) {
        return [];
      }
      const ids = new Set();

      const result = Object.values(this.containers)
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
        .map(container => {
          ids.add(container.id);

          // Reuse the same wrapper object across recomputes (keyed by
          // container id) instead of merging into a new {} every time.
          // SortableTable's row selection tracks rows by object identity, and
          // this computed re-runs on any container update anywhere on the
          // daemon (docker events aren't scoped to our own containers), so a
          // fresh object per recompute would silently drop the selection.
          const row = merge(this._rowCache[container.id] ?? {}, container, {
            uptime:           container.started && dayjs(container.started).toNow(true),
            availableActions: this.getContainerActions(container),
            stopContainer:    (args) => {
              this.execCommand('stop', this.containerCommandTarget(container, args));
            },
            restartContainer:   (args) => {
              this.execCommand('restart', this.containerCommandTarget(container, args));
            },
            startContainer:   (args) => {
              this.execCommand('start', this.containerCommandTarget(container, args));
            },
            deleteContainer:   (args) => {
              this.execCommand('rm', this.containerCommandTarget(container, args));
            },
            viewInfo: () => {
              this.viewInfo(container);
            },
            portList: this.getPortList(container),
          });

          this._rowCache[container.id] = row;

          return row;
        });

      // Drop cache entries for containers that no longer exist.
      for (const id of Object.keys(this._rowCache)) {
        if (!ids.has(id)) {
          delete this._rowCache[id];
        }
      }

      return result;
    },
    /**
     * Total number of containers per group, across all pages (keyed by the
     * group ref, i.e. the `projectGroup` value). Used to show the full project
     * size in the group header even when the group is split across pages.
     * @returns {Record<string, number>}
     */
    projectTotals() {
      /** @type {Record<string, number>} */
      const totals = {};

      for (const row of this.rows) {
        const ref = row.projectGroup;

        totals[ref] = (totals[ref] || 0) + 1;
      }

      return totals;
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
  created() {
    // Deliberately not part of data(): this must stay a plain (non-reactive)
    // object, since `rows` both reads and writes it on every recompute.
    this._rowCache = {};
  },
  mounted() {
    this.$store.dispatch('page/setHeader', { titleKey: 'containers.title' });

    ipcRenderer.on('settings-read', (event, settings) => {
      this.settings = settings;
      this.subscribe().catch(console.error);
    });

    ipcRenderer.send('settings-read');

    ipcRenderer.on('settings-update', this.updateSettings);

    this.subscribe().catch(console.error);
  },
  beforeUnmount() {
    ipcRenderer.removeListener('settings-update', this.updateSettings);
    this.$store.dispatch('container-engine/unsubscribe').catch(console.error);
    clearTimeout(this.subscribeTimer);
  },
  methods: {
    containerCommandTarget(container, args) {
      return args?.length ? args : container;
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
          setTimeout(() => this.subscribe(), 1_000);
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
        await ipcRenderer.invoke('settings-write',
          { containers: { namespace: value } } );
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
    viewInfo(container) {
      this.$router.push(`/containers/info/${ container.id }`);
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
     * @param _ids {Container | Container[]} The containers to affect
     */
    async execCommand(command, _ids) {
      try {
        const ids = Array.isArray(_ids) ? _ids.map(c => c.id) : [_ids.id];
        const options = { cwd: '/' };

        console.info(`Executing command ${ command } on container ${ ids }`);
        if (this.supportsNamespaces) {
          options.namespace = this.namespace;
        }

        const { stderr, stdout } = await window.ddClient.docker.cli.exec(command, ids, options);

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
     * SortableTable wraps each row in displayRows() as { row, key, ... };
     * unwrap back to the actual container RowItems.
     * @param group {{ ref: string, rows: { row: RowItem }[] }}
     * @returns {RowItem[]}
     */
    groupContainers(group) {
      return group.rows.map(r => r.row);
    },
    onSelectionChange(rows) {
      this.selectedRows = rows;
    },
    /** @param group {{ ref: string, rows: { row: RowItem }[] }} */
    isGroupSelected(group) {
      const containers = this.groupContainers(group);

      return containers.length > 0 && containers.every(c => this.selectedRows.includes(c));
    },
    /** @param group {{ ref: string, rows: { row: RowItem }[] }} */
    isGroupIndeterminate(group) {
      const containers = this.groupContainers(group);
      const selectedCount = containers.filter(c => this.selectedRows.includes(c)).length;

      return selectedCount > 0 && selectedCount < containers.length;
    },
    /**
     * @param group {{ ref: string, rows: { row: RowItem }[] }}
     * @param selected {boolean}
     */
    setGroupSelected(group, selected) {
      const containers = this.groupContainers(group);
      const table = this.$refs.sortableTableRef;

      if (selected) {
        table.update(containers, []);
      } else {
        table.update([], containers);
      }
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
      > .icon {
        cursor: pointer;
      }
    }
    // The group checkbox's accessible name is provided via its `label` prop
    // (see the template); hide the resulting visible text so only the box
    // shows, next to the group name in the adjacent cell.
    .group-select-checkbox :deep(.checkbox-label) {
      display: none;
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
