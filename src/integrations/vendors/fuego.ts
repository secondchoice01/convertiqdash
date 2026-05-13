import { Browser, BrowserContext, Page } from 'playwright';
import { VendorAdapter } from './adapter.js';
import { getConfig } from '../../config.js';
import { childLogger } from '../../utils/logger.js';

const log = childLogger({ adapter: 'fuego' });
const cfg = getConfig();

/**
 * Fuego Leads adapter.
 *
 * Portal: https://fuegoleads.leadportal.com (a Boberdoo-powered portal)
 *
 * Flow:
 *   1. POST credentials at /res_partners/$brRf/brpage.php
 *   2. Once logged in, the manage-lead-settings page is at ?pageID=501
 *   3. Each lead source row has a "Lead Flow" icon. Clicking it toggles.
 *      Red power icon = paused, green check = active. Toast confirms.
 *
 * The DOM structure is shared across Boberdoo-based portals, so this adapter
 * should be re-usable as a base for the other Boberdoo vendors with minor
 * config tweaks (different base URL, different source names).
 */
export class FuegoAdapter implements VendorAdapter {
  readonly code = 'fuego';
  readonly displayName = 'Fuego Leads';

  private context: BrowserContext | null = null;
  private lastLoginAt: Date | null = null;
  // Re-login after this many minutes regardless of session validity, to be safe.
  private readonly SESSION_TTL_MINUTES = 30;

  async ensureSession(browser: Browser): Promise<BrowserContext> {
    const stale =
      !this.lastLoginAt ||
      Date.now() - this.lastLoginAt.getTime() > this.SESSION_TTL_MINUTES * 60_000;

    if (this.context && !stale) {
      // Verify session by hitting the manage page; if it redirects to login, re-login.
      const page = await this.context.newPage();
      try {
        await page.goto(this.manageLeadSettingsUrl(), { waitUntil: 'domcontentloaded', timeout: 20_000 });
        const loggedIn = await this.isLoggedIn(page);
        if (loggedIn) {
          await page.close();
          return this.context;
        }
        log.info('Session expired, re-logging in');
      } finally {
        await page.close().catch(() => {});
      }
    }

    if (this.context) {
      await this.context.close().catch(() => {});
      this.context = null;
    }

    this.context = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      userAgent:
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
    });

    const page = await this.context.newPage();
    try {
      await this.login(page);
      this.lastLoginAt = new Date();
      return this.context;
    } finally {
      await page.close().catch(() => {});
    }
  }

  private loginUrl(): string {
    return `${cfg.FUEGO_BASE_URL}/res_partners/$brRf/brpage.php`;
  }

  private manageLeadSettingsUrl(): string {
    return `${cfg.FUEGO_BASE_URL}/res_partners/$brRf/brpage.php?pageID=501`;
  }

  private async login(page: Page): Promise<void> {
    log.info({ url: this.loginUrl() }, 'Logging in to Fuego');
    await page.goto(this.loginUrl(), { waitUntil: 'domcontentloaded', timeout: 30_000 });

    // The login form has two inputs (email-ish first, password second) and a submit.
    // We use multiple fallback selectors because Boberdoo-based portals vary slightly.
    const usernameSelectors = [
      'input[name="username"]',
      'input[name="email"]',
      'input[type="email"]',
      'input[type="text"]:visible',
    ];
    const passwordSelectors = ['input[name="password"]', 'input[type="password"]'];

    const usernameField = await this.firstVisible(page, usernameSelectors);
    const passwordField = await this.firstVisible(page, passwordSelectors);
    if (!usernameField || !passwordField) {
      throw new Error('Could not locate Fuego login fields');
    }

    await usernameField.fill(cfg.FUEGO_USERNAME);
    await passwordField.fill(cfg.FUEGO_PASSWORD);

    await Promise.all([
      page.waitForLoadState('domcontentloaded', { timeout: 30_000 }),
      page.keyboard.press('Enter'),
    ]).catch(async () => {
      // Some installs require explicit submit button click
      const submit = await this.firstVisible(page, [
        'button[type="submit"]',
        'input[type="submit"]',
        'button:has-text("Login")',
        'button:has-text("Log In")',
      ]);
      if (submit) await submit.click();
      await page.waitForLoadState('domcontentloaded', { timeout: 30_000 });
    });

    if (!(await this.isLoggedIn(page))) {
      throw new Error('Fuego login failed — still on login page or unrecognized landing');
    }
    log.info('Fuego login successful');
  }

  private async isLoggedIn(page: Page): Promise<boolean> {
    // Logged-in pages contain "Manage Lead Settings" in the sidebar.
    // Login page contains the "Login" heading inside the login card.
    const url = page.url();
    if (/login|brpage\.php$/.test(url) && !url.includes('pageID')) {
      const hasManage = await page
        .locator('text=Manage Lead Settings')
        .first()
        .isVisible()
        .catch(() => false);
      if (hasManage) return true;
      const hasLogin = await page
        .locator('text=Login')
        .first()
        .isVisible()
        .catch(() => false);
      return !hasLogin;
    }
    return true;
  }

  private async firstVisible(page: Page, selectors: string[]) {
    for (const sel of selectors) {
      const loc = page.locator(sel).first();
      if (await loc.isVisible().catch(() => false)) return loc;
    }
    return null;
  }

  /**
   * Navigate to the manage page and find the row for `portalSourceName`.
   * Returns the row locator, and a state guess based on the Lead Flow icon.
   */
  private async openManageAndFindRow(
    page: Page,
    portalSourceName: string,
  ): Promise<{ row: ReturnType<Page['locator']>; state: 'active' | 'paused' | 'unknown' }> {
    await page.goto(this.manageLeadSettingsUrl(), { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForSelector('text=Manage Lead Settings', { timeout: 15_000 });

    // Each row is a <tr> containing the source label. We match by exact text on the label.
    const row = page.locator('tr', { hasText: portalSourceName }).first();
    if (!(await row.isVisible().catch(() => false))) {
      throw new Error(`Source row not found in Fuego portal: "${portalSourceName}"`);
    }

    // Determine state from the Lead Flow icon inside this row.
    // Active: green check icon (class contains 'fa-check' or similar / color green)
    // Paused: red power icon (class contains 'fa-power-off')
    const state = await this.readRowState(row);
    return { row, state };
  }

  private async readRowState(
    row: ReturnType<Page['locator']>,
  ): Promise<'active' | 'paused' | 'unknown'> {
    // We look at the last cell in the row (Lead Flow column) for icon hints.
    const html = await row.innerHTML().catch(() => '');
    if (/fa-power-off|power_off|paused/i.test(html) && !/fa-check|active/i.test(html)) {
      return 'paused';
    }
    if (/fa-check|check_circle|active/i.test(html) && !/fa-power-off|power_off/i.test(html)) {
      return 'active';
    }
    // Color-based fallback: red ≈ paused, green ≈ active
    if (/(#dc3545|#d9534f|red|tomato)/i.test(html)) return 'paused';
    if (/(#28a745|#5cb85c|green|limegreen)/i.test(html)) return 'active';
    return 'unknown';
  }

  async setSourceState(
    context: BrowserContext,
    portalSourceName: string,
    desired: 'active' | 'paused',
  ): Promise<{
    success: boolean;
    previousState?: 'active' | 'paused' | 'unknown';
    newState?: 'active' | 'paused';
    message: string;
  }> {
    const page = await context.newPage();
    try {
      const { row, state } = await this.openManageAndFindRow(page, portalSourceName);

      if (state === desired) {
        return {
          success: true,
          previousState: state,
          newState: desired,
          message: `Already ${desired}; no action taken`,
        };
      }

      // Find the clickable Lead Flow icon in the last column of this row.
      // We try a few likely locators since this is a single-click toggle.
      const toggleCandidates = [
        row.locator('a:has(i.fa-power-off)').first(),
        row.locator('a:has(i.fa-check)').first(),
        row.locator('i.fa-power-off').first(),
        row.locator('i.fa-check').first(),
        row.locator('td').last().locator('a, button, i').first(),
      ];
      let clicked = false;
      for (const cand of toggleCandidates) {
        if (await cand.isVisible().catch(() => false)) {
          await cand.click({ timeout: 5_000 });
          clicked = true;
          break;
        }
      }
      if (!clicked) {
        throw new Error(`Could not locate Lead Flow toggle for "${portalSourceName}"`);
      }

      // Wait for the success toast: "Lead Flow successfully changed."
      const toast = page.locator('text=Lead Flow successfully changed').first();
      const toastShown = await toast.waitFor({ state: 'visible', timeout: 10_000 })
        .then(() => true)
        .catch(() => false);

      // Re-read state to confirm.
      await page.waitForTimeout(500); // small grace period for DOM to settle
      const newState = await this.readRowState(row);

      if (newState === desired) {
        return {
          success: true,
          previousState: state,
          newState: desired,
          message: toastShown ? 'Toggle confirmed by success toast and state check' : 'Toggle confirmed by state check',
        };
      }

      // If state didn't flip, something's wrong.
      return {
        success: false,
        previousState: state,
        message: `Clicked toggle but state did not change to ${desired} (still ${newState})`,
      };
    } finally {
      await page.close().catch(() => {});
    }
  }

  async readAllSourceStates(
    context: BrowserContext,
  ): Promise<Array<{ portalSourceName: string; state: 'active' | 'paused' }>> {
    const page = await context.newPage();
    try {
      await page.goto(this.manageLeadSettingsUrl(), { waitUntil: 'domcontentloaded', timeout: 30_000 });
      await page.waitForSelector('text=Manage Lead Settings', { timeout: 15_000 });

      // We scope to rows that look like real source rows (have a label and a lead flow cell).
      const rows = page.locator('tr').filter({ has: page.locator('td') });
      const count = await rows.count();
      const results: Array<{ portalSourceName: string; state: 'active' | 'paused' }> = [];
      for (let i = 0; i < count; i++) {
        const row = rows.nth(i);
        // First cell typically contains label text; we read the row's text content.
        const text = (await row.locator('td').first().innerText().catch(() => '')).trim();
        if (!text || text.length < 3) continue;
        const state = await this.readRowState(row);
        if (state !== 'unknown') {
          results.push({ portalSourceName: text, state });
        }
      }
      return results;
    } finally {
      await page.close().catch(() => {});
    }
  }
}
