<script lang="ts">

import { StringList } from '@rancher/components';
import { defineComponent } from 'vue';
import { mapGetters } from 'vuex';

import RdInput from '@pkg/components/RdInput.vue';
import RdCheckbox from '@pkg/components/form/RdCheckbox.vue';
import RdFieldset from '@pkg/components/form/RdFieldset.vue';
import { Settings } from '@pkg/config/settings';
import { RecursiveTypes } from '@pkg/utils/typeUtils';

import type { PropType } from 'vue';

export default defineComponent({
  name:       'preferences-wsl-proxy',
  components: {
    RdCheckbox, RdFieldset, RdInput, StringList,
  },
  props: {
    preferences: {
      type:     Object as PropType<Settings>,
      required: true,
    },
  },
  data() {
    return {
      typedItem:   '',
      isDuplicate: false,
    };
  },
  computed: {
    ...mapGetters('preferences', ['isPreferenceLocked']),
    isFieldDisabled() {
      return !(this.preferences.experimental.virtualMachine.proxy.enabled);
    },
    noproxyErrorMessages(): { duplicate: string } {
      return { duplicate: this.t('virtualMachine.proxy.noproxy.errors.duplicate') };
    },
    isNoProxyFieldReadOnly() {
      return this.isFieldDisabled || this.isPreferenceLocked('experimental.virtualMachine.proxy.noproxy');
    },
  },
  methods: {
    onChange<P extends keyof RecursiveTypes<Settings>>(property: P, value: RecursiveTypes<Settings>[P]) {
      this.$store.dispatch('preferences/updatePreferencesData', { property, value });
    },
    onType(item?: string) {
      this.typedItem = item?.trim() ?? '';
      this.updateCanApply();
    },
    onDuplicate(err: boolean) {
      this.isDuplicate = err;
      this.updateCanApply();
    },
    // The list emits "errors" when the duplicate error appears or disappears,
    // but not when one duplicate replaces another. So typing must check the
    // last reported error before it enables Apply.
    updateCanApply() {
      this.$store.dispatch('preferences/setCanApply', this.typedItem.length > 0 && !this.isDuplicate);
    },
  },
});
</script>

<template>
  <div class="wsl-proxy">
    <rd-fieldset
      :legend-text="t('virtualMachine.proxy.legend')"
      :is-experimental="true"
    >
      <rd-checkbox
        :label="t('virtualMachine.proxy.label')"
        :value="preferences.experimental.virtualMachine.proxy.enabled"
        :is-locked="isPreferenceLocked('experimental.virtualMachine.proxy.enabled')"
        @update:value="onChange('experimental.virtualMachine.proxy.enabled', $event)"
      />
    </rd-fieldset>
    <hr>
    <div class="proxy-row">
      <div class="proxy-col">
        <rd-fieldset
          data-test="addressTitle"
          class="wsl-proxy-fieldset"
          :legend-text="t('virtualMachine.proxy.addressTitle')"
        >
          <rd-input
            :placeholder="t('virtualMachine.proxy.address')"
            :disabled="isFieldDisabled"
            :value="preferences.experimental.virtualMachine.proxy.address"
            :is-locked="isPreferenceLocked('experimental.virtualMachine.proxy.address')"
            @input="onChange('experimental.virtualMachine.proxy.address', $event.target.value)"
          />
          <rd-input
            type="number"
            :placeholder="t('virtualMachine.proxy.port')"
            :disabled="isFieldDisabled"
            :value="preferences.experimental.virtualMachine.proxy.port"
            :is-locked="isPreferenceLocked('experimental.virtualMachine.proxy.port')"
            @input="onChange('experimental.virtualMachine.proxy.port', $event.target.value)"
          />
        </rd-fieldset>
        <rd-fieldset
          class="wsl-proxy-fieldset"
          :legend-text="t('virtualMachine.proxy.authTitle')"
        >
          <rd-input
            :placeholder="t('virtualMachine.proxy.username')"
            :disabled="isFieldDisabled"
            :value="preferences.experimental.virtualMachine.proxy.username"
            :is-locked="isPreferenceLocked('experimental.virtualMachine.proxy.username')"
            @input="onChange('experimental.virtualMachine.proxy.username', $event.target.value)"
          />
          <rd-input
            type="password"
            :placeholder="t('virtualMachine.proxy.password')"
            :disabled="isFieldDisabled"
            :value="preferences.experimental.virtualMachine.proxy.password"
            :is-locked="isPreferenceLocked('experimental.virtualMachine.proxy.password')"
            @input="onChange('experimental.virtualMachine.proxy.password', $event.target.value)"
          />
        </rd-fieldset>
      </div>
      <div class="proxy-col">
        <rd-fieldset
          :legend-text="t('virtualMachine.proxy.noproxy.legend')"
          :is-locked="isPreferenceLocked('experimental.virtualMachine.proxy.noproxy')"
        >
          <string-list
            :placeholder="t('virtualMachine.proxy.noproxy.placeholder')"
            :readonly="isNoProxyFieldReadOnly"
            :actions-position="'left'"
            :items="preferences.experimental.virtualMachine.proxy.noproxy"
            :error-messages="noproxyErrorMessages"
            :bulk-addition-delimiter="/,/"
            @change="Array.isArray($event) && onChange('experimental.virtualMachine.proxy.noproxy', $event)"
            @type:item="onType($event)"
            @errors="onDuplicate($event.duplicate)"
          />
        </rd-fieldset>
      </div>
    </div>
  </div>
</template>

<style lang="scss" scoped>
  .proxy-row {
    display: flex;
    flex-direction: row;
    gap: 1rem;
  }
  .proxy-col {
    display: flex;
    flex-direction: column;
    gap: 1rem;
    width: 50%;

    .string-list {
      :deep(.string-list-box) {
        min-height: unset;
        height: 195px;
      }

      :deep(.string-list-footer) {
        padding-right: 2rem;
      }

      :deep(.readonly) {
        background-color: var(--input-disabled-bg);
        color: var(--input-disabled-text);
        opacity: 1;
        cursor: not-allowed;
      }
    }
  }
  .wsl-proxy {
    display: flex;
    flex-direction: column;
  }
  .wsl-proxy-fieldset {
    display: flex;
    flex-direction: row;
    gap: .5rem;
  }
</style>
