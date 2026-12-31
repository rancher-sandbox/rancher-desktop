import { expect, test } from '@playwright/test';

import { NavPage } from './pages/nav-page';
import { checkbox, clickAndWait, createDeployment, isCI, resetData } from './utils/SpecUtils';
import { kubectl, retry, startSlowerDesktop, teardown } from './utils/TestUtils';

import type { ElectronApplication, Locator, Page } from '@playwright/test';

/**
 * Replaces the steps of the manual QASE cases RD-30 and RD-189 that list pods and
 * services in the cluster dashboard and delete a pod.  e2e/dashboard.e2e.spec.ts
 * checks the details and the logs of a pod.
 */

const deployment = 'nginx-test';
const namespace = 'qase-dashboard';
const image = 'ghcr.io/rancher-sandbox/bats/nginx';

let electronApp: ElectronApplication;
let dashboard: Page;

/** Open a list in the dashboard, and return the rows of our deployment. */
async function openList(group: string, type: string): Promise<Locator> {
  const nav = dashboard.getByRole('navigation');

  await nav.getByLabel(group, { exact: true }).click();
  await nav.getByLabel(type, { exact: true }).click();
  await expect(dashboard.getByRole('heading', { name: type })).toBeVisible();

  return dashboard.locator('tr.main-row').filter({ hasText: deployment });
}

test.skip(!isCI, 'This test deletes all Rancher Desktop data, so it only runs in CI.');

test.beforeAll(async({ colorScheme }, testInfo) => {
  await resetData();

  let page: Page;

  [electronApp, page] = await startSlowerDesktop(testInfo, { kubernetes: { enabled: true, version: '1.33.3' } });

  const navPage = new NavPage(page);

  await navPage.progressBecomesReady();
  await retry(() => kubectl('create', 'namespace', namespace));
  await createDeployment(deployment, image, namespace);
  await kubectl('create', 'service', 'clusterip', deployment, '--tcp=5000:80', `--namespace=${ namespace }`);
  await kubectl('rollout', 'status', `deployment/${ deployment }`, '--timeout=300s', `--namespace=${ namespace }`);
  dashboard = await clickAndWait(navPage.dashboardButton,
    electronApp.waitForEvent('window', window => window.url().includes('/c/local/explorer')));
});

test.afterAll(async({ colorScheme }, testInfo) => {
  await dashboard?.close()?.catch(() => { /* ignore */ });
  await teardown(electronApp, testInfo);
});

// https://app.qase.io/case/RD-30
test('the dashboard lists the pod and the service with their namespace', { tag: '@scheduled' }, async() => {
  for (const [group, type] of [['Workloads', 'Pods'], ['Service Discovery', 'Services']]) {
    await expect(await openList(group, type)).toHaveCount(1);
    await expect(dashboard.locator('table.sortable-table')).toContainText(namespace);
  }
});

// https://app.qase.io/case/RD-189
test('a new pod replaces a pod deleted in the dashboard', { tag: '@scheduled' }, async() => {
  const podRows = await openList('Workloads', 'Pods');
  const oldPod = (await kubectl('get', 'pods', `--namespace=${ namespace }`, `--selector=app=${ deployment }`,
    '--output=jsonpath={.items[*].metadata.name}')).trim();

  await expect(podRows).toHaveCount(1);
  await expect(podRows).toContainText('Running');
  await expect(podRows).toContainText(oldPod);
  await podRows.locator('[data-testid$="-action-button"]').click();
  await dashboard.locator('[data-testid^="action-menu-"]').filter({ hasText: /^\s*Delete\s*$/ }).click();

  const dialog = dashboard.locator('.prompt-remove');
  const forceDelete = checkbox(dialog, 'Force Delete');

  await expect(dialog).toContainText(oldPod);
  await forceDelete.click();
  await expect(forceDelete).toBeChecked();
  await dialog.getByTestId('prompt-remove-confirm-button').click();

  await expect(podRows.filter({ hasText: oldPod })).toHaveCount(0, { timeout: 120_000 });
  await expect(podRows).toHaveCount(1, { timeout: 120_000 });
  await expect(podRows).toContainText('Running', { timeout: 120_000 });
});
