import type { Pool } from 'pg';
import { normalizeBrPhone } from './phone.js';

/**
 * Ingestao de evento da white label.
 *
 * Grava o evento cru primeiro, depois atualiza o perfil. Nessa ordem,
 * porque se a atualizacao do perfil falhar o evento nao se perde e da
 * para recalcular depois. O contrario nao e recuperavel.
 */

export interface WhiteLabelEvent {
  id: string;
  event: string;
  sent_at: string;
  site?: string;
  data: {
    email: string;
    name?: string | null;
    phone?: string | null;
    transaction_id?: string | null;
    amount?: number | null;
  };
}

export type IngestOutcome =
  | { ok: true; playerId: string; duplicate: boolean }
  | { ok: false; reason: string };

/** Eventos que mexem no perfil financeiro. */
const DEPOSIT_PAID = new Set(['deposit.paid']);
const WITHDRAW = new Set(['withdraw.paid', 'withdrawal.paid']);

export async function ingestEvent(
  pool: Pool,
  tenantId: string,
  ev: WhiteLabelEvent,
): Promise<IngestOutcome> {
  const email = ev?.data?.email?.trim().toLowerCase();
  if (!email) return { ok: false, reason: 'evento sem email' };

  const occurredAt = ev.sent_at ? new Date(ev.sent_at) : new Date();
  const amount = typeof ev.data.amount === 'number' ? ev.data.amount : null;

  // O telefone vem null com frequencia. Normaliza quando vier, mas nunca
  // sobrescreve um numero bom por um vazio.
  const phone = normalizeBrPhone(ev.data.phone);
  const phoneE164 = phone.ok ? phone.e164 : null;

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const up = await client.query(
      `INSERT INTO players (tenant_id, email, name, phone_e164, source, last_event_at)
       VALUES ($1, $2, $3, $4, 'webhook', $5)
       ON CONFLICT (tenant_id, lower(email)) DO UPDATE
         SET name          = COALESCE(EXCLUDED.name, players.name),
             phone_e164    = COALESCE(EXCLUDED.phone_e164, players.phone_e164),
             last_event_at = GREATEST(players.last_event_at, EXCLUDED.last_event_at),
             updated_at    = now()
       RETURNING id`,
      [tenantId, email, ev.data.name ?? null, phoneE164, occurredAt],
    );
    const playerId: string = up.rows[0].id;

    // external_id unico por tenant: reenvio da white label nao duplica.
    const ins = await client.query(
      `INSERT INTO player_events
         (tenant_id, player_id, event_type, external_id, amount, occurred_at, payload)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       -- O WHERE precisa repetir o do indice parcial, senao o Postgres
       -- nao consegue inferir qual indice usar.
       ON CONFLICT (tenant_id, external_id) WHERE external_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [tenantId, playerId, ev.event, ev.id ?? null, amount, occurredAt, JSON.stringify(ev)],
    );

    if (ins.rowCount === 0) {
      await client.query('COMMIT');
      return { ok: true, playerId, duplicate: true };
    }

    // So depósito confirmado mexe no consolidado. deposit.created e
    // intencao de pagar, nao dinheiro.
    if (DEPOSIT_PAID.has(ev.event) && amount !== null) {
      await client.query(
        `UPDATE players
            SET deposit_count    = deposit_count + 1,
                deposit_total    = deposit_total + $2,
                last_deposit_at  = GREATEST(COALESCE(last_deposit_at, $3), $3),
                first_deposit_at = COALESCE(first_deposit_at, $3),
                has_ftd          = true,
                updated_at       = now()
          WHERE id = $1`,
        [playerId, amount, occurredAt],
      );
    } else if (WITHDRAW.has(ev.event) && amount !== null) {
      await client.query(
        `UPDATE players
            SET withdraw_total = withdraw_total + $2, updated_at = now()
          WHERE id = $1`,
        [playerId, amount],
      );
    }

    await client.query('COMMIT');
    return { ok: true, playerId, duplicate: false };
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Recalcula o consolidado de um jogador a partir do log bruto.
 *
 * Use quando a regra de negocio mudar ou quando desconfiar de divergencia.
 * E o motivo de player_events existir separado.
 */
export async function recomputePlayer(pool: Pool, tenantId: string, playerId: string) {
  await pool.query(
    `UPDATE players p SET
       deposit_count    = s.cnt,
       deposit_total    = s.total,
       first_deposit_at = s.first_at,
       last_deposit_at  = s.last_at,
       has_ftd          = s.cnt > 0,
       withdraw_total   = s.wd,
       updated_at       = now()
     FROM (
       SELECT
         count(*) FILTER (WHERE event_type = 'deposit.paid')                    AS cnt,
         COALESCE(sum(amount) FILTER (WHERE event_type = 'deposit.paid'), 0)    AS total,
         min(occurred_at) FILTER (WHERE event_type = 'deposit.paid')            AS first_at,
         max(occurred_at) FILTER (WHERE event_type = 'deposit.paid')            AS last_at,
         COALESCE(sum(amount) FILTER (WHERE event_type LIKE 'withdraw%'), 0)    AS wd
       FROM player_events
       WHERE tenant_id = $1 AND player_id = $2
     ) s
     WHERE p.id = $2 AND p.tenant_id = $1`,
    [tenantId, playerId],
  );
}
