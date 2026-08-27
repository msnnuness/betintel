import { SmsProvider } from './types.js';
import { InfobipProvider } from './infobip.js';
import { ComteleProvider } from './comtele.js';

const registry = new Map<string, SmsProvider>();

function register(p: SmsProvider) {
  registry.set(p.id, p);
}

register(new InfobipProvider());
register(new ComteleProvider());

export function getProvider(id: string): SmsProvider {
  const p = registry.get(id);
  if (!p) throw new Error(`Provedor desconhecido: ${id}`);
  return p;
}

/** Alimenta a tela de "conectar credencial" no front. */
export function listProviders() {
  return [...registry.values()].map((p) => ({
    id: p.id,
    displayName: p.displayName,
    selfServe: p.selfServe,
  }));
}

export { InfobipProvider, ComteleProvider };
