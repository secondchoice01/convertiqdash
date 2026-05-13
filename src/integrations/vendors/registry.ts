import { VendorAdapter } from './adapter.js';
import { FuegoAdapter } from './fuego.js';

const adapters: Record<string, VendorAdapter> = {
  fuego: new FuegoAdapter(),
};

export function getAdapter(code: string): VendorAdapter | null {
  return adapters[code] ?? null;
}

export function listAdapters(): VendorAdapter[] {
  return Object.values(adapters);
}
