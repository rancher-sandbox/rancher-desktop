import { Locator, Page, expect } from '@playwright/test';

type ActionString = 'info' | 'stop' | 'restart' | 'start' | 'delete';

export class ContainersPage {
  readonly page:              Page;
  readonly table:             Locator;
  readonly containers:        Locator;
  readonly namespaceSelector: Locator;

  constructor(page: Page) {
    this.page = page;
    this.table = page.locator('.sortable-table');
    this.containers = this.table.locator(`tr.main-row[data-node-id]`);
    this.namespaceSelector = page.locator('.select-namespace');
  }

  getContainerRow(containerId: string) {
    return this.table.locator(`tr.main-row[data-node-id="${ containerId }"]`);
  }

  async waitForContainerToAppear(containerId: string, timeout = 30_000) {
    const containerRow = this.getContainerRow(containerId);
    await expect(containerRow).toBeVisible({ timeout });
  }

  async clickContainerAction(containerId: string, action: ActionString) {
    const containerRow = this.getContainerRow(containerId);
    // The action button is in the actions column with class 'btn role-multi-action'
    await containerRow.locator('.btn.role-multi-action').click();

    // Wait for the action menu to appear and click the action by text
    const actionText = {
      info:    'Info',
      stop:    'Stop',
      restart: 'Restart',
      start:   'Start',
      delete:  'Delete',
    }[action];

    const actionLocator = this.page
      .getByTestId('actionmenu')
      .getByText(actionText, { exact: true });
    await actionLocator.click();
  }

  async viewContainerInfo(containerId: string) {
    await this.clickContainerAction(containerId, 'info');
  }

  async stopContainer(containerId: string) {
    await this.clickContainerAction(containerId, 'stop');
  }

  async restartContainer(containerId: string) {
    await this.clickContainerAction(containerId, 'restart');
  }

  async startContainer(containerId: string) {
    await this.clickContainerAction(containerId, 'start');
  }

  async deleteContainer(containerId: string) {
    await this.clickContainerAction(containerId, 'delete');
  }

  async getContainerCount(): Promise<number> {
    const rows = this.table.locator('tr.main-row');
    return await rows.count();
  }

  async waitForTableToLoad() {
    await this.table.waitFor({ state: 'visible' });
  }

  getGroupRow(groupName: string) {
    return this.table.locator(`tr.group-row[data-testid="container-group-${ groupName }"]`);
  }

  async waitForGroupToAppear(groupName: string, timeout = 30_000) {
    await expect(this.getGroupRow(groupName)).toBeVisible({ timeout });
  }

  getGroupCheckbox(groupName: string) {
    return this.getGroupRow(groupName).getByTestId(`container-group-select-${ groupName }`);
  }

  async selectGroup(groupName: string) {
    const checkbox = this.getGroupCheckbox(groupName);
    const nativeCheckbox = this.getGroupRow(groupName).locator('input[type="checkbox"]');
    const custom = checkbox.locator('.checkbox-custom');

    // The group box reads "checked" for BOTH a full and a partial selection
    // (partial adds the `indeterminate` class), so "fully selected" means
    // checked and not indeterminate. Selection also persists across navigations
    // within the same app instance, and clicking an already-fully-selected
    // group would toggle it back off - so only click when it is not already
    // fully selected.
    const isFullySelected = async() => {
      const checked = await nativeCheckbox.isChecked();
      const cls = (await custom.getAttribute('class')) ?? '';

      return checked && !cls.includes('indeterminate');
    };

    if (!await isFullySelected()) {
      await checkbox.click();
    }
    await expect.poll(isFullySelected).toBe(true);
  }

  /**
   * The "N selected" bulk-action count label lives in the table header, which
   * is a sibling of the `.sortable-table` element itself - so it must be
   * located from the page, not scoped to `this.table`.
   */
  getSelectionCount(count: number) {
    return this.page.locator('.action-availability').getByText(`${ count } selected`, { exact: true });
  }

  async clickBulkStop() {
    // Target the bulk-action button by its stable test id rather than the
    // visible, locale-specific English label. (Note: when the window is narrow
    // enough that the button collapses into the overflow menu, that menu item
    // has no test id and this locator would not find it.)
    await this.page.getByTestId('sortable-table-stopContainer').first().click();
  }

  async clickBulkDelete() {
    await this.page.getByTestId('sortable-table-deleteContainer').first().click();
  }
}
