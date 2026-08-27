import type { Request, Response, NextFunction } from 'express';
import { safeEqual } from './crypto.js';

/**
 * Autenticacao das rotas /api/.
 *
 * Deliberadamente simples: uma chave administrativa unica, no header
 * Authorization. Isto NAO e login de usuario final — e o cadeado minimo
 * para o backend nao ficar aberto na internet enquanto o front nao existe.
 *
 * Quando o front chegar, troque por sessao de usuario com papel e
 * vinculo a tenant. O ponto de troca e este arquivo; nenhuma rota muda.
 */

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      tenantId?: string;
    }
  }
}

export function requireAdminKey(req: Request, res: Response, next: NextFunction) {
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const expected = process.env.ADMIN_API_KEY ?? '';

  // Falta de chave configurada e erro de servidor, nao autorizacao livre.
  // O modo "sem chave = tudo liberado" e como backend vaza em producao.
  if (!expected) {
    return res.status(500).json({ error: 'ADMIN_API_KEY nao configurada' });
  }
  if (!token || !safeEqual(token, expected)) {
    return res.status(401).json({ error: 'nao autorizado' });
  }
  next();
}

/**
 * Confere que o tenant da URL existe e esta ativo.
 *
 * Roda depois da autenticacao. Evita que um id digitado errado crie
 * mensagem orfa, e barra tenant suspenso por inadimplencia ou abuso.
 */
export function loadTenant(pool: { query: Function }) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const { tenantId } = req.params;
    if (!tenantId) return next();

    const { rows } = await pool.query(
      `SELECT id, status FROM tenants WHERE id = $1`,
      [tenantId],
    );
    if (!rows[0]) return res.status(404).json({ error: 'tenant inexistente' });
    if (rows[0].status === 'suspended') {
      return res.status(403).json({ error: 'tenant suspenso' });
    }
    req.tenantId = rows[0].id;
    next();
  };
}
