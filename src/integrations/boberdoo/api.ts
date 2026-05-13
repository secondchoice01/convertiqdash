import xml2js from 'xml2js';
import { getConfig } from '../../config.js';
import { childLogger } from '../../utils/logger.js';

const log = childLogger({ module: 'boberdoo-api' });
const cfg = getConfig();

/**
 * Boberdoo API client.
 *
 * Boberdoo APIs live at /new_api/index.php and are scoped by API key permissions.
 * The available functions vary per installation - they are configured by your
 * Boberdoo admin and can include things like getFilterSets, getPartners,
 * getPartnerBalance, etc.
 *
 * Boberdoo APIs traditionally return XML but JSON is often available with &format=json.
 * We attempt JSON first, fall back to XML parsing.
 *
 * NOTE: The exact function names and field shapes are install-specific. If a
 * function returns 404 or "unknown function", check Settings > API Specs in your
 * Boberdoo system to see what's enabled, and adjust the function name constants
 * below. The hydration script (scripts/hydrate-state.ts) gracefully handles
 * missing endpoints.
 */
export class BoberdooApi {
  private baseUrl: string;
  private apiKey: string;

  constructor() {
    this.baseUrl = `${cfg.BOBERDOO_BASE_URL}/new_api/index.php`;
    this.apiKey = cfg.BOBERDOO_API_KEY;
  }

  /**
   * Generic call. Boberdoo APIs typically accept GET with function= and params.
   */
  async call(functionName: string, params: Record<string, string | number> = {}): Promise<unknown> {
    const url = new URL(this.baseUrl);
    url.searchParams.set('function', functionName);
    url.searchParams.set('api_key', this.apiKey);
    url.searchParams.set('format', 'json');
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, String(v));
    }
    log.debug({ functionName, params }, 'Boberdoo API call');

    const res = await fetch(url.toString(), { method: 'GET' });
    if (!res.ok) {
      throw new Error(`Boberdoo API ${functionName} returned HTTP ${res.status}`);
    }
    const text = await res.text();

    // Try JSON first
    try {
      return JSON.parse(text);
    } catch {
      // XML fallback
      try {
        return await xml2js.parseStringPromise(text, { explicitArray: false, mergeAttrs: true });
      } catch (err) {
        throw new Error(`Could not parse Boberdoo response (neither JSON nor XML): ${text.slice(0, 200)}`);
      }
    }
  }

  /**
   * Attempt to list partners and balances. Function name varies by install.
   * Returns null if the function isn't available.
   */
  async listPartners(): Promise<Array<{ id: string; name?: string; balanceCents?: number; isActive?: boolean }> | null> {
    const candidates = ['getPartners', 'listPartners', 'getBrokers', 'listBrokers'];
    for (const fn of candidates) {
      try {
        const result = await this.call(fn);
        return this.normalizePartners(result);
      } catch (err) {
        log.debug({ fn, err: (err as Error).message }, 'Function attempt failed, trying next');
      }
    }
    return null;
  }

  /**
   * Attempt to list filter sets across all partners. Function name varies.
   */
  async listFilterSets(): Promise<
    Array<{
      id: string;
      label?: string;
      partnerId: string;
      isActive?: boolean;
    }> | null
  > {
    const candidates = ['getFilterSets', 'listFilterSets', 'getPartnerFilterSets'];
    for (const fn of candidates) {
      try {
        const result = await this.call(fn);
        return this.normalizeFilterSets(result);
      } catch (err) {
        log.debug({ fn, err: (err as Error).message }, 'Function attempt failed, trying next');
      }
    }
    return null;
  }

  private normalizePartners(raw: unknown): Array<{ id: string; name?: string; balanceCents?: number; isActive?: boolean }> {
    const arr = this.extractArray(raw, ['partners', 'partner', 'brokers', 'broker', 'results', 'data']);
    return arr.map((p) => {
      const o = p as Record<string, unknown>;
      const idVal = o.id ?? o.partner_id ?? o.PartnerID ?? o.broker_id ?? o.BrokerID;
      const nameVal = o.name ?? o.partner_name ?? o.PartnerName ?? o.company ?? o.CompanyName;
      const balRaw = o.balance ?? o.account_balance ?? o.AccountBalance;
      const activeRaw = o.is_active ?? o.active ?? o.status ?? o.account_status;
      return {
        id: String(idVal ?? ''),
        name: nameVal ? String(nameVal) : undefined,
        balanceCents: this.parseBalanceCents(balRaw),
        isActive: this.parseBool(activeRaw),
      };
    }).filter((p) => p.id);
  }

  private normalizeFilterSets(raw: unknown): Array<{ id: string; label?: string; partnerId: string; isActive?: boolean }> {
    const arr = this.extractArray(raw, ['filter_sets', 'filterSets', 'filter_set', 'results', 'data']);
    return arr.map((p) => {
      const o = p as Record<string, unknown>;
      const idVal = o.id ?? o.filter_set_id ?? o.FilterSetID;
      const labelVal = o.label ?? o.filter_set_label ?? o.name;
      const partnerVal = o.partner_id ?? o.PartnerID ?? o.broker_id;
      const activeRaw = o.is_active ?? o.active ?? o.status ?? o.enabled;
      return {
        id: String(idVal ?? ''),
        label: labelVal ? String(labelVal) : undefined,
        partnerId: String(partnerVal ?? ''),
        isActive: this.parseBool(activeRaw),
      };
    }).filter((p) => p.id && p.partnerId);
  }

  private extractArray(raw: unknown, keys: string[]): unknown[] {
    if (Array.isArray(raw)) return raw;
    if (raw && typeof raw === 'object') {
      const o = raw as Record<string, unknown>;
      for (const k of keys) {
        if (Array.isArray(o[k])) return o[k] as unknown[];
        if (o[k] && typeof o[k] === 'object') {
          // Sometimes XML produces { item: [...] } or { item: {...} }
          const inner = o[k] as Record<string, unknown>;
          for (const k2 of ['item', 'row', 'record']) {
            if (Array.isArray(inner[k2])) return inner[k2] as unknown[];
            if (inner[k2]) return [inner[k2]];
          }
          // Treat the value itself as a single record
          return [o[k]];
        }
      }
    }
    return [];
  }

  private parseBalanceCents(v: unknown): number | undefined {
    if (typeof v === 'number') return Math.round(v * 100);
    if (typeof v === 'string') {
      const cleaned = v.replace(/[^0-9.\-]/g, '');
      const n = Number(cleaned);
      if (!Number.isNaN(n)) return Math.round(n * 100);
    }
    return undefined;
  }

  private parseBool(v: unknown): boolean | undefined {
    if (typeof v === 'boolean') return v;
    if (typeof v === 'string') {
      const l = v.toLowerCase();
      if (['true', 'active', '1', 'yes', 'on', 'enabled'].includes(l)) return true;
      if (['false', 'inactive', 'paused', '0', 'no', 'off', 'disabled'].includes(l)) return false;
    }
    if (typeof v === 'number') return v !== 0;
    return undefined;
  }
}

export const boberdooApi = new BoberdooApi();
