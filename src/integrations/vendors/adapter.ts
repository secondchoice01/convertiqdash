import { Browser, BrowserContext } from 'playwright';

export interface VendorAdapter {
  readonly code: string;
  readonly displayName: string;

  /**
   * Ensure we're logged in. Returns a context with an authenticated session.
   * Adapter should reuse an existing session if still valid.
   */
  ensureSession(browser: Browser): Promise<BrowserContext>;

  /**
   * Set the lead flow state for a given source. Idempotent: if it's already
   * in the desired state, just verify and return.
   */
  setSourceState(
    context: BrowserContext,
    portalSourceName: string,
    desired: 'active' | 'paused',
  ): Promise<{
    success: boolean;
    previousState?: 'active' | 'paused' | 'unknown';
    newState?: 'active' | 'paused';
    message: string;
  }>;

  /**
   * Read the current state of all sources visible in the portal.
   * Used for initial hydration and periodic verification.
   */
  readAllSourceStates(
    context: BrowserContext,
  ): Promise<Array<{ portalSourceName: string; state: 'active' | 'paused' }>>;
}
