import { expect } from '@playwright/test';

import type { Locator, Page } from '@playwright/test';

export class ContainerStatsPage {
  readonly page:             Page;
  readonly tab:              Locator;
  readonly cpuChart:         Locator;
  readonly memoryChart:      Locator;
  readonly networkChart:     Locator;
  readonly ioChart:          Locator;
  readonly processTable:     Locator;
  readonly refreshSelect:    Locator;
  readonly notRunningBanner: Locator;

  constructor(page: Page) {
    this.page = page;
    this.tab = page.getByTestId('tab-stats');
    this.cpuChart = page.getByTestId('stats-cpu-chart');
    this.memoryChart = page.getByTestId('stats-memory-chart');
    this.networkChart = page.getByTestId('stats-network-chart');
    this.ioChart = page.getByTestId('stats-io-chart');
    this.processTable = page.getByTestId('stats-process-table');
    this.refreshSelect = page.getByTestId('stats-refresh-select');
    this.notRunningBanner = page.getByTestId('stats-not-running');
  }

  async clickTab() {
    await this.tab.click();
  }

  /**
   * Copy the text in each chart to a `data-drawn-text` attribute of its canvas,
   * where a test can read it. Call this before the charts are drawn.
   */
  async recordChartText() {
    await this.page.evaluate(() => {
      const { clearRect, fillText } = CanvasRenderingContext2D.prototype;

      // Chart.js clears the canvas before it redraws the chart, so drop the old text too.
      CanvasRenderingContext2D.prototype.clearRect = function(...args) {
        this.canvas.dataset.drawnText = '';
        clearRect.apply(this, args);
      };
      CanvasRenderingContext2D.prototype.fillText = function(...args) {
        this.canvas.dataset.drawnText += `${ args[0] }\n`;
        fillText.apply(this, args);
      };
    });
  }

  /**
   * Hover over a chart and wait until its tooltip shows a value other than zero for the series.
   * This only works after a call to `recordChartText`.
   */
  async waitForChartValue(chart: Locator, series: string, timeout = 30_000) {
    const canvas = chart.locator('canvas');

    await canvas.hover();
    await expect(canvas).toHaveAttribute('data-drawn-text', new RegExp(`^ ?${ series }: .*[1-9]`, 'm'), { timeout });
  }

  async waitForCharts(timeout = 20_000) {
    await expect(this.cpuChart).toBeVisible({ timeout });
    await expect(this.memoryChart).toBeVisible({ timeout });
    await expect(this.networkChart).toBeVisible({ timeout });
    await expect(this.ioChart).toBeVisible({ timeout });
    // Wait for at least one poll cycle to complete (process table row proves data arrived).
    await expect(this.processTable.locator('tbody tr').first()).toBeVisible({ timeout });
  }
}
