import { jest } from '@jest/globals';
import { mount } from '@vue/test-utils';

import ImagesFormAdd from '../ImagesFormAdd.vue';

describe('ImagesFormAdd.vue', () => {
  it.each(['pull', 'build'])('calls the click listener once with the image to %s', async(action) => {
    const onClick = jest.fn();
    const wrapper = mount(ImagesFormAdd, {
      props:  { action, onClick },
      global: { directives: { focus: {} } },
    });

    await wrapper.get('input').setValue(' rancher/kubectl:latest ');
    await wrapper.get('button').trigger('click');

    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onClick).toHaveBeenCalledWith({ action, image: 'rancher/kubectl:latest' });
  });
});
