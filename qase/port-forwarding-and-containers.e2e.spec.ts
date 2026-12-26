import { expect as baseExpect, test } from '@playwright/test';

import { answerMessageBox, getMessageBox, isCI, resetData } from './utils';

import { ContainersPage } from '@/e2e/pages/containers-page';
import { NavPage } from '@/e2e/pages/nav-page';
import {
  createDefaultSettings, kubectl, retry, startRancherDesktop, teardown, tool,
} from '@/e2e/utils/TestUtils';
import { ContainerEngine } from '@pkg/config/settings';

import type { ElectronApplication, Locator, Page } from '@playwright/test';

/**
 * Replaces the manual QASE cases RD-43 and RD-44 (Port Forwarding page), and
 * RD-184 and RD-185 (Containers page with moby and with containerd).
 */

const image = 'ghcr.io/rancher-sandbox/bats/nginx';
const welcome = 'Welcome to nginx!';
const publishedPort = 5500;
const runningActions = ['Info', 'Stop', 'Restart'];
const stoppedActions = ['Info', 'Start', 'Delete'];

// The pages show a change only after commands have run in the VM, which can take
// longer than the default timeout of 5 seconds.
const expect = baseExpect.configure({ timeout: 60_000 });

let electronApp: ElectronApplication;
let page: Page;
let navPage: NavPage;
let containersPage: ContainersPage;

test.skip(!isCI, 'These tests delete all Rancher Desktop data, so they only run in CI.');

/** Return the page served on a local port, or the error code or message if the request fails. */
async function fetchPage(port: number | string): Promise<string> {
  try {
    const response = await fetch(`http://127.0.0.1:${ port }/`, { signal: AbortSignal.timeout(5_000) });

    return await response.text();
  } catch (error: any) {
    return error.cause?.code ?? `${ error }`;
  }
}

const rows = () => containersPage.containers;
const publishedRow = () => rows().filter({ hasText: 'nginx-published' });
const searchInput = () => page.getByTestId('search-input');

/** Find the rows in the group of the nginx-test pod. */
function podRows(): Locator {
  const groupRow = page.locator('tr.group-row').filter({ hasText: 'default/nginx-test-' });

  return containersPage.table.locator('tbody').filter({ has: groupRow }).locator('tr.main-row');
}

/**
 * Find the rows of the pod's nginx containers.  The image name can be just a
 * digest, so leave out the pause container instead of looking for nginx.
 */
const podNginxRows = () => podRows().filter({ hasNotText: 'pause' });

const stateCell = (row: Locator) => row.locator('td').nth(1);

/**
 * Open the Containers page.  Leaving it first clears the filter and the
 * selection of the previous test.
 */
async function openContainers(namespace?: string) {
  await navPage.navigateTo('General');
  containersPage = await navPage.navigateTo('Containers');
  if (namespace) {
    await containersPage.namespaceSelector.selectOption(namespace);
  }
}

/** Click the published port, and check that the app opens its page in the browser. */
async function checkPortLink() {
  // The page calls shell.openExternal() directly, not through the main process, so
  // replace the function in the page.
  const getOpenedUrls = () => page.evaluate(() => (window as any).openedUrls);

  await page.evaluate(() => {
    const urls: string[] = (window as any).openedUrls = [];

    (window as any).require('electron').shell.openExternal = (url: string) => {
      urls.push(url);

      return Promise.resolve();
    };
  });
  await publishedRow().getByText(`${ publishedPort }:80`, { exact: true }).click();
  await expect.poll(getOpenedUrls).toEqual([`http://localhost:${ publishedPort }`]);
  await expect.poll(() => fetchPage(publishedPort)).toContain(welcome);
}

/** Open the menu of a row, check its items, and choose one of them. */
async function chooseAction(row: Locator, items: string[], action: string) {
  const menu = page.getByTestId('actionmenu');

  await row.locator('.btn.role-multi-action').click();
  await expect(menu.locator('li')).toHaveText(items);
  await menu.getByText(action, { exact: true }).click();
}

/** Select all rows, only one of which is stopped, and check that a bulk Delete removes only that one. */
async function bulkDelete(total: number) {
  const deleteButton = page.getByTestId('sortable-table-deleteContainer');

  await expect(rows()).toHaveCount(total);
  await page.getByTestId('sortable-table_check_select_all').click();
  await deleteButton.hover();
  await expect(page.getByText(`Available for 1 of the ${ total } selected`)).toBeVisible();
  await answerMessageBox(electronApp, '&Delete');
  await deleteButton.click();
  await expect.poll(() => getMessageBox(electronApp)).toMatchObject({ message: 'Delete 1 container?', buttons: ['&Delete', 'Cancel'] });
  await expect(rows()).toHaveCount(total - 1);
  await expect(rows().filter({ hasText: 'running' })).toHaveCount(total - 1);
}

/** Forward the port of the nginx-test service on the Port Forwarding page, then cancel the forward. */
async function checkPortForward(chosenPort?: string) {
  const row = page.locator('tr.main-row').filter({ hasText: 'nginx-test' });
  const forwardButton = row.getByRole('button', { name: 'Forward' });
  const portInput = row.locator('.listen-port-input');

  await navPage.navigateTo('PortForwarding');
  await forwardButton.click();
  // The page fills in a random port after the click.  Wait for it, because it
  // would overwrite a chosen port that was entered earlier.
  await expect(portInput).toHaveValue(/^\d+$/);
  if (chosenPort) {
    await portInput.fill(chosenPort);
  }

  const port = await portInput.inputValue();

  await row.locator('.icon-checkmark').click();
  await expect(row.locator('.listen-port-p')).toHaveText(port);
  await expect.poll(() => fetchPage(port)).toContain(welcome);

  await row.getByRole('button', { name: 'Cancel' }).click();
  await expect(forwardButton).toBeVisible();
  await expect.poll(() => fetchPage(port)).toBe('ECONNREFUSED');
}

for (const engine of [ContainerEngine.MOBY, ContainerEngine.CONTAINERD]) {
  const isContainerd = engine === ContainerEngine.CONTAINERD;
  const cli = isContainerd ? 'nerdctl' : 'docker';
  const podNamespace = isContainerd ? 'k8s.io' : undefined;

  test.describe.serial(`Port forwarding and containers with ${ engine }`, () => {
    test.beforeAll(async({ colorScheme }, testInfo) => {
      await resetData();
      createDefaultSettings({
        kubernetes:      { enabled: true, version: '1.33.3' },
        containerEngine: { name: engine, allowedImages: { enabled: false } },
      });
      electronApp = await startRancherDesktop(testInfo, { mock: false, timeout: 120_000, logVariant: engine });
      page = await electronApp.firstWindow();
      navPage = new NavPage(page);
      await navPage.progressBecomesReady();

      // The table moves bulk buttons into a menu if the window is too narrow.
      const window = await electronApp.browserWindow(page);

      await window.evaluate((window: Electron.BrowserWindow) => window.setSize(1280, 900));

      await retry(() => kubectl('create', 'deployment', 'nginx-test', `--image=${ image }`));
      await kubectl('create', 'service', 'clusterip', 'nginx-test', '--tcp=5000:80');
      await kubectl('rollout', 'status', 'deployment/nginx-test', '--timeout=300s');
      await tool(cli, 'run', '--detach', '--name', 'nginx-published', '--publish', `${ publishedPort }:80`, image);
    });

    test.afterAll(({ colorScheme }, testInfo) => teardown(electronApp, testInfo));

    // Port forwarding goes through the Kubernetes API, so one engine is enough.
    if (!isContainerd) {
      // https://app.qase.io/case/RD-43
      test('a service can be forwarded to a random port', () => checkPortForward());

      // https://app.qase.io/case/RD-44
      test('a service can be forwarded to a chosen port', () => checkPortForward('12345'));
    }

    // https://app.qase.io/case/RD-184
    // https://app.qase.io/case/RD-185
    test('the Containers page shows a container with a published port', async() => {
      await openContainers();
      await expect(containersPage.table.locator('thead .content')).toHaveText(['State', 'Name', 'Image', 'Port(s)', 'Uptime']);
      await expect(containersPage.namespaceSelector).toHaveCount(isContainerd ? 1 : 0);

      const cells = publishedRow().locator('td');

      await expect(stateCell(publishedRow())).toHaveText('running');
      await expect(cells.nth(2)).toHaveText('nginx-published');
      await expect(cells.nth(3)).toContainText(image);
      await expect(cells.nth(4)).toHaveText(`${ publishedPort }:80`);
      await expect(cells.nth(5)).toHaveText(/\w/);
      await checkPortLink();
    });

    // https://app.qase.io/case/RD-184
    // https://app.qase.io/case/RD-185
    test('the row menu stops and starts a container', async() => {
      await chooseAction(publishedRow(), runningActions, 'Stop');
      await expect(stateCell(publishedRow())).toHaveText('exited');
      await chooseAction(publishedRow(), stoppedActions, 'Start');
      await expect(stateCell(publishedRow())).toHaveText('running');
      await checkPortLink();
    });

    // https://app.qase.io/case/RD-184
    // https://app.qase.io/case/RD-185
    test('the Containers page shows that a container has exited on its own', async() => {
      const row = rows().filter({ hasText: 'nginx-exits' });

      await tool(cli, 'run', '--detach', '--name', 'nginx-exits', '--entrypoint', 'sleep', image, '30');
      await expect(stateCell(row)).toHaveText('running');
      await expect(stateCell(row)).toHaveText('exited');
      await tool(cli, 'rm', 'nginx-exits');
      await expect(row).toHaveCount(0);
    });

    if (isContainerd) {
      // https://app.qase.io/case/RD-185
      test('the Containers page shows only the containers in the selected namespace', async() => {
        const { namespaceSelector } = containersPage;

        await expect(namespaceSelector).toHaveValue('default');
        await expect(namespaceSelector.locator('option')).toContainText(['default', 'k8s.io']);
        await tool('nerdctl', '--namespace', 'demo', 'run', '--detach', '--name', 'nginx-demo', '--publish', '5600:80', image);

        await openContainers('demo');
        await expect(rows()).toHaveCount(1);
        await expect(rows()).toContainText('nginx-demo');

        await namespaceSelector.selectOption('default');
        await expect(publishedRow()).toBeVisible();
        await expect(rows()).toHaveCount(1);

        await namespaceSelector.selectOption('k8s.io');
        await expect(podRows()).toHaveCount(2);
        await expect(publishedRow()).toHaveCount(0);
      });

      // https://app.qase.io/case/RD-185
      test('the Images page shows the image of the pod in the k8s.io namespace', async() => {
        const { table, rows } = await navPage.navigateTo('Images');
        const imageRow = (name: string) => rows.locator('tr.main-row').filter({ hasText: name });

        await table.locator('.select-namespace').selectOption('k8s.io');
        // The default namespace has the nginx image too, so first wait for an image
        // that only Kubernetes uses.
        await expect(imageRow('mirrored-pause')).toBeVisible();
        // Kubernetes images also have a second row, without a tag.
        await expect(imageRow(image).filter({ hasText: 'latest' })).toBeVisible();
      });
    }

    // https://app.qase.io/case/RD-184
    // https://app.qase.io/case/RD-185
    test('the filter finds the containers of a pod by name and by image', async() => {
      await openContainers(podNamespace);
      await searchInput().fill('nginx-test');
      await expect(rows()).toHaveCount(2);
      await expect(podRows()).toHaveCount(2);
      await expect(podNginxRows()).toHaveCount(1);

      await searchInput().fill('pause');
      await expect(rows().filter({ hasNotText: 'pause' })).toHaveCount(0);
      await expect(podRows()).toHaveCount(1);

      // The next test checks the result, because that check is expected to fail.
      await searchInput().fill('running');
      await expect(searchInput()).toHaveValue('running');
    });

    // https://app.qase.io/case/RD-184
    // https://app.qase.io/case/RD-185
    // Known bug: https://github.com/rancher-sandbox/rancher-desktop/issues/9518
    test.fail('the filter finds containers by state', async() => {
      await expect(podNginxRows()).toBeVisible({ timeout: 10_000 });
    });

    // https://app.qase.io/case/RD-184
    // https://app.qase.io/case/RD-185
    test('hovering over a shortened image name shows the full name', async() => {
      await openContainers(podNamespace);

      const imageName = podNginxRows().locator('td').nth(3).locator('span');
      const shownName = (await imageName.innerText()).trim();

      test.skip(isContainerd && !shownName.includes('sha256:'), `${ engine } shows the image as ${ shownName }, without a digest`);
      expect(shownName).toMatch(/sha256:[0-9a-f]{3}\.\.[0-9a-f]{3}$/);
      await imageName.hover();
      await expect(page.getByText(new RegExp(shownName.replace('..', '[0-9a-f]{58}')))).toBeVisible();
    });

    // https://app.qase.io/case/RD-184
    // https://app.qase.io/case/RD-185
    test('the row menu stops only the selected container of a pod', async() => {
      await openContainers(podNamespace);

      const id = await podNginxRows().getAttribute('data-node-id');
      const stoppedRow = containersPage.getContainerRow(id ?? '');

      await chooseAction(stoppedRow, runningActions, 'Stop');
      // When a pod's container stops, containerd deletes its task, the object for
      // the running process.  nerdctl shows a container without a task as created.
      await expect(stateCell(stoppedRow)).toHaveText(isContainerd ? 'created' : 'exited');
      // Kubernetes starts a new container to replace the stopped one.
      await expect(podRows()).toHaveCount(3);
      await expect(podRows().filter({ hasText: 'running' })).toHaveCount(2);
    });

    if (isContainerd) {
      const errorBanner = () => page.locator('.containers .banner');
      const stoppedPodRow = () => podRows().filter({ hasText: 'created' });

      // https://app.qase.io/case/RD-185
      // nerdctl stops the container, but it also prints a message to stderr, because
      // Kubernetes created the container.  The page shows any output on stderr as an
      // error.
      test('stopping the container of a pod shows the message from nerdctl', async() => {
        await expect(errorBanner()).toContainText('unable to retrieve networking information for that container');
      });

      // https://app.qase.io/case/RD-185
      // Known bug: https://github.com/rancher-sandbox/rancher-desktop/issues/7952
      test.fail('stopping the container of a pod does not show an error', async() => {
        await expect(errorBanner()).toHaveCount(0, { timeout: 10_000 });
      });

      // https://app.qase.io/case/RD-185
      // nerdctl can delete a container only if it has nerdctl's network annotation,
      // and containers created by Kubernetes don't have it.
      test('deleting the stopped container of a pod asks for confirmation and shows the error from nerdctl', async() => {
        await answerMessageBox(electronApp, '&Delete');
        await chooseAction(stoppedPodRow(), stoppedActions, 'Delete');
        await expect.poll(() => getMessageBox(electronApp)).toMatchObject({ message: 'Delete 1 container?' });
        await expect(errorBanner()).toContainText('unexpected end of JSON input');
      });

      // https://app.qase.io/case/RD-185
      // Known bug: https://github.com/rancher-sandbox/rancher-desktop/issues/7952
      test.fail('the stopped container of a pod can be deleted', async() => {
        await expect(stoppedPodRow()).toHaveCount(0, { timeout: 10_000 });
      });

      // https://app.qase.io/case/RD-185
      test('a bulk Delete removes only the stopped container', async() => {
        // nerdctl can't delete the stopped container of the pod, so use another one.
        await tool('nerdctl', 'create', '--name', 'nginx-created', image);
        await openContainers('default');
        await bulkDelete(2);
        await expect(publishedRow()).toBeVisible();
      });
    } else {
      // https://app.qase.io/case/RD-184
      test('a bulk Delete removes only the stopped container of a pod', async() => {
        await openContainers();
        await searchInput().fill('nginx-test');
        await bulkDelete(3);
        await expect(podNginxRows()).toHaveCount(1);
      });
    }
  });
}
