import { mount } from '@vue/test-utils';

import WSLIntegration from '../WSLIntegration.vue';

function wrap(props: Record<string, any> = {}) {
  return mount(WSLIntegration, {
    props,
    global: {
      directives: { 'clean-tooltip': {} },
      stubs:      { t: true },
    },
  });
}

describe('WSLIntegration.vue', () => {
  it('renders mixed boolean and string distro states without crashing', () => {
    const v1Reason = 'Rancher Desktop can only integrate with v2 WSL distributions (this is v1).';
    const wrapper = wrap({
      integrations: {
        Ubuntu: true,
        Debian: v1Reason,
      },
    });

    const items = wrapper.findAll('[data-test^="item-"]');

    expect(items).toHaveLength(2);
    expect(items.map(item => item.attributes('data-test'))).toStrictEqual([
      'item-Debian',
      'item-Ubuntu',
    ]);

    const debian = wrapper.get('[data-test="item-Debian"]');
    const debianInput = debian.get('input[type="checkbox"]').element as HTMLInputElement;

    expect(debianInput.checked).toBe(false);
    expect(debian.get('label.checkbox-container').classes()).toContain('disabled');
    expect(debian.get('.checkbox-label').text()).toBe('Debian');
    expect(debian.get('.checkbox-outer-container-description').text()).toBe(v1Reason);

    const ubuntu = wrapper.get('[data-test="item-Ubuntu"]');
    const ubuntuInput = ubuntu.get('input[type="checkbox"]').element as HTMLInputElement;

    expect(ubuntuInput.checked).toBe(true);
    expect(ubuntu.get('label.checkbox-container').classes()).not.toContain('disabled');
    expect(ubuntu.get('.checkbox-label').text()).toBe('Ubuntu');
    expect(ubuntu.find('.checkbox-outer-container-description').exists()).toBe(false);
  });

  it('does not emit integration-set when clicking a disabled string-state distro', async() => {
    const wrapper = wrap({
      integrations: {
        Debian: 'Rancher Desktop can only integrate with v2 WSL distributions (this is v1).',
      },
    });

    await wrapper.get('[data-test="item-Debian"] label.checkbox-container').trigger('click');

    expect(wrapper.emitted('integration-set')).toBeUndefined();
  });

  it('disables a toggled distro while busy and re-enables it once integrations update', async() => {
    const wrapper = wrap({
      integrations: {
        Alpine: true,
        Ubuntu: false,
      },
    });

    const ubuntuLabel = () => wrapper.get('[data-test="item-Ubuntu"] label.checkbox-container');
    const alpineLabel = () => wrapper.get('[data-test="item-Alpine"] label.checkbox-container');

    expect(ubuntuLabel().classes()).not.toContain('disabled');
    expect(alpineLabel().classes()).not.toContain('disabled');

    await ubuntuLabel().trigger('click');

    expect(wrapper.emitted('integration-set')).toStrictEqual([['Ubuntu', true]]);
    expect(ubuntuLabel().classes()).toContain('disabled');
    expect(alpineLabel().classes()).not.toContain('disabled');

    // Clicking again while busy must not emit a duplicate toggle event.
    await ubuntuLabel().trigger('click');
    expect(wrapper.emitted('integration-set')).toHaveLength(1);

    // Once the parent updates the integration to the expected value, busy is cleared.
    await wrapper.setProps({
      integrations: {
        Alpine: true,
        Ubuntu: true,
      },
    });

    const ubuntuInput = wrapper.get('[data-test="item-Ubuntu"] input[type="checkbox"]').element as HTMLInputElement;

    expect(ubuntuInput.checked).toBe(true);
    expect(ubuntuLabel().classes()).not.toContain('disabled');
  });

  it('clears busy state when a toggled distro transitions to an error string and later recovers', async() => {
    const wrapper = wrap({
      integrations: {
        Ubuntu: false,
      },
    });

    const ubuntuLabel = () => wrapper.get('[data-test="item-Ubuntu"] label.checkbox-container');

    await ubuntuLabel().trigger('click');
    expect(ubuntuLabel().classes()).toContain('disabled');

    await wrapper.setProps({
      integrations: {
        Ubuntu: 'Failed to configure WSL integration.',
      },
    });

    expect(ubuntuLabel().classes()).toContain('disabled');
    expect(wrapper.get('[data-test="item-Ubuntu"] .checkbox-outer-container-description').text())
      .toBe('Failed to configure WSL integration.');

    // Because busy['Ubuntu'] was cleared on error, returning to boolean false is interactive again.
    await wrapper.setProps({
      integrations: {
        Ubuntu: false,
      },
    });

    expect(ubuntuLabel().classes()).not.toContain('disabled');
    expect(wrapper.find('[data-test="item-Ubuntu"] .checkbox-outer-container-description').exists()).toBe(false);
  });

  it('renders optional section description only when non-empty', async() => {
    const wrapper = wrap({ integrations: { Ubuntu: false } });

    expect(wrapper.find('h3').exists()).toBe(false);

    await wrapper.setProps({ description: 'Enable integration with additional WSL distributions' });

    expect(wrapper.get('h3').text()).toBe('Enable integration with additional WSL distributions');
  });

  it('handles null, undefined, and unexpected integration values gracefully', async() => {
    const wrapper = wrap({ integrations: null });

    expect(wrapper.findAll('[data-test^="item-"]')).toHaveLength(0);

    await wrapper.setProps({ integrations: undefined });
    expect(wrapper.findAll('[data-test^="item-"]')).toHaveLength(0);

    await wrapper.setProps({
      integrations: {
        BrokenNull:   null,
        BrokenNumber: 42,
        BrokenError:  new Error('unexpected failure'),
        ValidDistro:  true,
      },
    });

    expect(wrapper.findAll('[data-test^="item-"]')).toHaveLength(4);
    expect(wrapper.get('[data-test="item-BrokenNull"] label.checkbox-container').classes()).toContain('disabled');
    expect(wrapper.find('[data-test="item-BrokenNull"] .checkbox-outer-container-description').exists()).toBe(false);
    expect(wrapper.get('[data-test="item-BrokenNumber"] label.checkbox-container').classes()).toContain('disabled');
    expect(wrapper.get('[data-test="item-BrokenError"] .checkbox-outer-container-description').text())
      .toBe('unexpected failure');
    expect(wrapper.get('[data-test="item-ValidDistro"] label.checkbox-container').classes()).not.toContain('disabled');
  });
});
