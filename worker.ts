import type { Pool } from 'pg';
import { SmsDispatcher } from './dispatch.js';
import { PgPorts } from './ports.js';
import { TransientSendError } from './types.js';

/**
 * Worker de envio.
 *
 * Fila em Postgres com SKIP LOCKED. Sem Redis, sem broker: um servico a
 * menos para manter no Render, e para o volume que voce tem sobra folga.
 * Se um dia passar de alguns milhoes por mes, troque por Redis sem mexer
 * no resto — o dispatcher nao sabe de onde vem a mensagem.
 *
 * Varios workers podem rodar em paralelo. SKIP LOCKED garante que dois
 * nunca peguem a mesma linha.
 */

const MAX_ATTEMPTS = 5;

export class SmsWorker {
  private dispatcher: SmsDispatcher;
  private running = false;

  constructor(
    private pool: Pool,
    private opts: { batchSize?: number; idleMs?: number } = {},
  ) {
    this.dispatcher = new SmsDispatcher(new PgPorts(pool));
  }

  async start() {
    this.running = true;
    while (this.running) {
      const n = await this.tick();
      if (n === 0) await sleep(this.opts.idleMs ?? 2000);
    }
  }

  stop() {
    this.running = false;
  }

  /** Processa um lote. Devolve quantas mensagens pegou. */
  async tick(): Promise<number> {
    const client = await this.pool.connect();
    let claimed: any[] = [];

    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `UPDATE sms_messages SET status = 'sending', attempts = attempts + 1
          WHERE id IN (
            SELECT id FROM sms_messages
             WHERE status = 'queued' AND run_after <= now()
             ORDER BY run_after
             FOR UPDATE SKIP LOCKED
             LIMIT $1
          )
        RETURNING id, tenant_id, campaign_id, phone_raw, body, attempts,
                  (SELECT append_opt_out FROM campaigns c WHERE c.id = campaign_id) AS opt_out`,
        [this.opts.batchSize ?? 50],
      );
      claimed = rows;
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }

    for (const m of claimed) {
      try {
        await this.dispatcher.dispatch({
          tenantId: m.tenant_id,
          messageId: m.id,
          campaignId: m.campaign_id ?? undefined,
          rawPhone: m.phone_raw,
          text: m.body,
          appendOptOut: m.opt_out ?? true,
          callbackUrl: await this.callbackUrl(m.tenant_id),
        });
      } catch (err) {
        // Erro transitorio volta para a fila com espera exponencial.
        // Erro permanente ja foi tratado dentro do dispatcher.
        if (err instanceof TransientSendError && m.attempts < MAX_ATTEMPTS) {
          const backoffSec = Math.min(300, 2 ** m.attempts * 5);
          await this.pool.query(
            `UPDATE sms_messages
                SET status = 'queued',
                    run_after = now() + ($2 || ' seconds')::interval,
                    error_message = $3
              WHERE id = $1`,
            [m.id, String(backoffSec), (err as Error).message],
          );
        } else {
          await this.pool.query(
            `UPDATE sms_messages SET status = 'error', error_message = $2 WHERE id = $1`,
            [m.id, (err as Error).message],
          );
        }
      }
    }

    return claimed.length;
  }

  private async callbackUrl(tenantId: string): Promise<string | undefined> {
    const base = process.env.PUBLIC_BASE_URL;
    if (!base) return undefined;
    const { rows } = await this.pool.query(
      `SELECT callback_token FROM provider_credentials
        WHERE tenant_id = $1 AND channel = 'sms' AND is_active`,
      [tenantId],
    );
    if (!rows[0]) return undefined;
    return `${base}/webhooks/sms/${tenantId}?t=${rows[0].callback_token}`;
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
