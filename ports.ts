import type { Pool } from 'pg';
import { Ports, DispatchRecord } from './dispatch.js';
import { ProviderCredential } from './types.js';
import { decryptSecret } from './crypto.js';

/**
 * Implementacao das Ports contra Postgres.
 *
 * O ponto delicado deste arquivo e o credito. Tudo o mais e CRUD.
 */
export class PgPorts implements Ports {
  constructor(private pool: Pool) {}

  async isSuppressed(tenantId: string, e164: string): Promise<boolean> {
    const { rowCount } = await this.pool.query(
      `SELECT 1 FROM suppressions
        WHERE tenant_id = $1 AND channel = 'sms' AND address = $2`,
      [tenantId, e164],
    );
    return rowCount! > 0;
  }

  async getCredential(tenantId: string): Promise<ProviderCredential> {
    const { rows } = await this.pool.query(
      `SELECT provider_id, mode, api_key_enc, base_url, sender
         FROM provider_credentials
        WHERE tenant_id = $1 AND channel = 'sms' AND is_active`,
      [tenantId],
    );
    const r = rows[0];
    if (!r) throw new Error(`Tenant ${tenantId} sem credencial de SMS ativa`);

    return {
      providerId: r.provider_id,
      mode: r.mode,
      apiKey: decryptSecret(r.api_key_enc),
      baseUrl: r.base_url ?? undefined,
      sender: r.sender ?? undefined,
    };
  }

  /**
   * Reserva atomica.
   *
   * O UPDATE ... WHERE balance >= amount e o coracao disso: o banco
   * decide, num unico comando, se ha saldo e ja o abate. Ler o saldo,
   * comparar na aplicacao e depois escrever furaria o limite assim que
   * dois workers rodassem em paralelo.
   *
   * O ref unico por hold torna a operacao idempotente: se a mensagem for
   * reprocessada, nao debita duas vezes.
   */
  async holdCredit(tenantId: string, amount: number, ref: string) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const dup = await client.query(
        `SELECT id, status FROM credit_transactions
          WHERE tenant_id = $1 AND ref = $2 AND kind = 'hold'`,
        [tenantId, ref],
      );
      if (dup.rowCount! > 0) {
        await client.query('COMMIT');
        const row = dup.rows[0];
        // Ja reservado antes: devolve o mesmo hold em vez de cobrar de novo.
        return { ok: row.status !== 'released', holdId: row.id };
      }

      const upd = await client.query(
        `UPDATE credit_accounts
            SET balance = balance - $2, updated_at = now()
          WHERE tenant_id = $1 AND balance >= $2
        RETURNING balance`,
        [tenantId, amount],
      );

      if (upd.rowCount === 0) {
        await client.query('ROLLBACK');
        return { ok: false };
      }

      const tx = await client.query(
        `INSERT INTO credit_transactions (tenant_id, kind, amount, ref, status)
         VALUES ($1, 'hold', $2, $3, 'held') RETURNING id`,
        [tenantId, amount, ref],
      );

      await client.query('COMMIT');
      return { ok: true, holdId: tx.rows[0].id, balance: Number(upd.rows[0].balance) };
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** Confirma: o saldo ja foi abatido no hold, so muda o estado. */
  async commitCredit(holdId: string): Promise<void> {
    await this.pool.query(
      `UPDATE credit_transactions SET kind = 'commit', status = 'done'
        WHERE id = $1 AND status = 'held'`,
      [holdId],
    );
  }

  /** Devolve o valor reservado quando o envio nao aconteceu. */
  async releaseCredit(holdId: string): Promise<void> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `UPDATE credit_transactions SET status = 'released'
          WHERE id = $1 AND status = 'held'
        RETURNING tenant_id, amount`,
        [holdId],
      );
      if (rows[0]) {
        await client.query(
          `UPDATE credit_accounts
              SET balance = balance + $2, updated_at = now()
            WHERE tenant_id = $1`,
          [rows[0].tenant_id, rows[0].amount],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  /** Janela de 1 minuto. UPSERT com condicao faz o controle num round-trip. */
  async tryConsumeRate(tenantId: string): Promise<boolean> {
    const { rows } = await this.pool.query(
      `INSERT INTO rate_windows (tenant_id, window_at, used)
       VALUES ($1, date_trunc('minute', now()), 1)
       ON CONFLICT (tenant_id, window_at) DO UPDATE
         SET used = rate_windows.used + 1
       WHERE rate_windows.used < (SELECT rate_per_min FROM tenants WHERE id = $1)
       RETURNING used`,
      [tenantId],
    );
    return rows.length > 0;
  }

  async getSegmentPrice(tenantId: string): Promise<number> {
    const { rows } = await this.pool.query(
      `SELECT sms_price FROM tenants WHERE id = $1`,
      [tenantId],
    );
    if (!rows[0]) throw new Error(`Tenant ${tenantId} inexistente`);
    return Number(rows[0].sms_price);
  }

  async persist(rec: DispatchRecord): Promise<void> {
    const statusMap: Record<string, string> = {
      sent: 'sent',
      suppressed: 'suppressed',
      invalid_phone: 'invalid_phone',
      no_credit: 'no_credit',
      rate_limited: 'queued',
      rejected: 'rejected',
      error: 'error',
    };

    await this.pool.query(
      `UPDATE sms_messages
          SET status = $2,
              provider_id = COALESCE($3, provider_id),
              provider_message_id = $4,
              segments = $5,
              encoding = $6,
              charged_amount = $7,
              error_message = $8,
              phone_e164 = COALESCE(phone_e164, $9),
              sent_at = CASE WHEN $2 = 'sent' THEN now() ELSE sent_at END,
              -- Rate limit nao e falha: volta para a fila daqui a 1 minuto.
              run_after = CASE WHEN $2 = 'queued' THEN now() + interval '1 minute'
                               ELSE run_after END
        WHERE id = $1`,
      [
        rec.messageId,
        statusMap[rec.outcome] ?? 'error',
        rec.providerId || null,
        rec.providerMessageId ?? null,
        rec.segments,
        rec.encoding || null,
        rec.chargedAmount,
        rec.errorMessage ?? null,
        rec.phoneMasked === '***' ? null : null,
      ],
    );
  }
}
