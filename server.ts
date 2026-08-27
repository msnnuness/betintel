import express from 'express';
import { Pool } from 'pg';
import { ingestEvent, WhiteLabelEvent } from './ingest.js';
import { PgPorts } from './ports.js';
import { getProvider, listProviders } from './providers.js';
import { encryptSecret, safeEqual } from './crypto.js';
import { analyzeSegments, withOptOut } from './segments.js';
import { normalizeBrPhone } from './phone.js';
import { requireAdminKey, loadTenant } from './auth.js';

export function createServer(pool: Pool) {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  // Tudo sob /api/ exige chave administrativa e tenant valido.
  // Os webhooks ficam de fora: eles se autenticam pelo token da URL,
  // porque quem chama e a white label e o fornecedor, nao voce.
  app.use('/api/:tenantId', requireAdminKey, loadTenant(pool));

  // -------------------------------------------------------------
  // Ingestao da white label
  // -------------------------------------------------------------

  // URL por tenant, com token no path. A white label nao assina o payload,
  // entao o segredo na URL e a unica prova de origem.
  app.post('/webhooks/whitelabel/:tenantId/:token', async (req, res) => {
    const { tenantId, token } = req.params;

    const { rows } = await pool.query(
      `SELECT ingest_token FROM tenants WHERE id = $1 AND status <> 'suspended'`,
      [tenantId],
    );

    const expected = rows[0]?.ingest_token;
    // 404 e nao 401 de proposito: nao confirma para um curioso que o
    // tenant existe.
    if (!expected || !safeEqual(token, expected)) {
      return res.status(404).end();
    }

    // Responde rapido. Se a white label tiver timeout curto, ficar
    // processando aqui gera reenvio e evento duplicado.
    res.status(202).json({ received: true });

    try {
      await ingestEvent(pool, tenantId, req.body as WhiteLabelEvent);
    } catch (err) {
      console.error('[ingest]', tenantId, (err as Error).message);
    }
  });

  // -------------------------------------------------------------
  // Relatorio de entrega do fornecedor
  // -------------------------------------------------------------

  app.post('/webhooks/sms/:tenantId', async (req, res) => {
    const { tenantId } = req.params;
    const token = String(req.query.t ?? '');

    const { rows } = await pool.query(
      `SELECT provider_id, callback_token FROM provider_credentials
        WHERE tenant_id = $1 AND channel = 'sms' AND is_active`,
      [tenantId],
    );
    const cred = rows[0];
    if (!cred || !safeEqual(token, cred.callback_token)) {
      return res.status(404).end();
    }

    res.status(200).end();

    try {
      const reports = getProvider(cred.provider_id)
        .parseDeliveryWebhook(req.body, req.headers as Record<string, string>);

      for (const r of reports) {
        await pool.query(
          `UPDATE sms_messages
              SET status = $2,
                  error_message = COALESCE($3, error_message),
                  delivered_at = CASE WHEN $2 = 'delivered' THEN $4 ELSE delivered_at END
            WHERE tenant_id = $1 AND provider_message_id = $5`,
          [tenantId, r.status === 'unknown' ? 'sent' : r.status,
           r.errorMessage ?? null, r.occurredAt, r.providerMessageId],
        );

        // Numero que nao existe mais nao deve receber de novo.
        if (r.status === 'undelivered' && /unknown|invalid|inexist/i.test(r.errorMessage ?? '')) {
          await pool.query(
            `INSERT INTO suppressions (tenant_id, channel, address, reason)
             SELECT $1, 'sms', phone_e164, 'invalid' FROM sms_messages
              WHERE tenant_id = $1 AND provider_message_id = $2 AND phone_e164 IS NOT NULL
             ON CONFLICT DO NOTHING`,
            [tenantId, r.providerMessageId],
          );
        }
      }
    } catch (err) {
      console.error('[dlr]', tenantId, (err as Error).message);
    }
  });

  // -------------------------------------------------------------
  // Credenciais
  // -------------------------------------------------------------

  app.get('/api/providers', (_req, res) => res.json(listProviders()));

  app.post('/api/:tenantId/credentials/sms', async (req, res) => {
    const { tenantId } = req.params;
    const { providerId, mode, apiKey, baseUrl, sender } = req.body ?? {};

    if (!providerId || !apiKey || !mode) {
      return res.status(400).json({ error: 'providerId, mode e apiKey sao obrigatorios' });
    }

    // Valida antes de gravar. Chave errada salva vira campanha inteira
    // falhando as 3 da manha.
    const check = await getProvider(providerId).validateCredential({
      providerId, mode, apiKey, baseUrl, sender,
    });
    if (!check.valid) {
      return res.status(400).json({ error: check.message ?? 'Credencial recusada' });
    }

    await pool.query(
      `UPDATE provider_credentials SET is_active = false
        WHERE tenant_id = $1 AND channel = 'sms'`,
      [tenantId],
    );
    const { rows } = await pool.query(
      `INSERT INTO provider_credentials
         (tenant_id, channel, provider_id, mode, api_key_enc, base_url, sender)
       VALUES ($1,'sms',$2,$3,$4,$5,$6)
       RETURNING id, callback_token`,
      [tenantId, providerId, mode, encryptSecret(apiKey), baseUrl ?? null, sender ?? null],
    );

    res.json({
      id: rows[0].id,
      balance: check.balance,
      callbackUrl: process.env.PUBLIC_BASE_URL
        ? `${process.env.PUBLIC_BASE_URL}/webhooks/sms/${tenantId}?t=${rows[0].callback_token}`
        : undefined,
    });
  });

  // -------------------------------------------------------------
  // Previa: custo antes de disparar
  // -------------------------------------------------------------

  app.post('/api/:tenantId/sms/preview', async (req, res) => {
    const { tenantId } = req.params;
    const { body, appendOptOut = true, segment } = req.body ?? {};
    if (!body) return res.status(400).json({ error: 'body obrigatorio' });

    const prepared = appendOptOut ? withOptOut(body) : { text: body, info: analyzeSegments(body) };
    const audience = await countAudience(pool, tenantId, segment);
    const price = await new PgPorts(pool).getSegmentPrice(tenantId);

    res.json({
      encoding: prepared.info.encoding,
      length: prepared.info.length,
      segments: prepared.info.segments,
      remaining: prepared.info.remaining,
      // Mostrar isso no editor evita o cliente estourar orcamento sem entender.
      offenders: prepared.info.offenders,
      audience,
      estimatedCost: Number((audience * prepared.info.segments * price).toFixed(2)),
      finalText: prepared.text,
    });
  });

  // -------------------------------------------------------------
  // Disparo unico
  // -------------------------------------------------------------

  app.post('/api/:tenantId/campaigns/sms', async (req, res) => {
    const { tenantId } = req.params;
    const { name, body, segment, appendOptOut = true } = req.body ?? {};
    if (!name || !body) return res.status(400).json({ error: 'name e body obrigatorios' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      const c = await client.query(
        `INSERT INTO campaigns (tenant_id, name, channel, body, segment, status, append_opt_out)
         VALUES ($1,$2,'sms',$3,$4,'queued',$5) RETURNING id`,
        [tenantId, name, body, segment ? JSON.stringify(segment) : null, appendOptOut],
      );
      const campaignId = c.rows[0].id;

      // Materializa a fila resolvendo o segmento agora. A definicao fica
      // guardada em campaigns.segment para auditoria e reuso.
      const { where, params } = buildSegmentWhere(tenantId, segment);
      const enqueued = await client.query(
        `INSERT INTO sms_messages (tenant_id, campaign_id, player_id, phone_raw, body)
         SELECT $1, $2, p.id, p.phone_e164, $3
           FROM players p
          WHERE ${where}
            AND p.phone_e164 IS NOT NULL
            AND NOT EXISTS (
              SELECT 1 FROM suppressions s
               WHERE s.tenant_id = p.tenant_id AND s.channel = 'sms'
                 AND s.address = p.phone_e164
            )
         RETURNING id`,
        [tenantId, campaignId, body, ...params],
      );

      await client.query(
        `UPDATE campaigns SET status = 'running', started_at = now() WHERE id = $1`,
        [campaignId],
      );
      await client.query('COMMIT');

      res.json({ campaignId, enqueued: enqueued.rowCount });
    } catch (err) {
      await client.query('ROLLBACK');
      res.status(500).json({ error: (err as Error).message });
    } finally {
      client.release();
    }
  });

  // Envio avulso, sem campanha. Serve para teste e para transacional.
  app.post('/api/:tenantId/sms/send', async (req, res) => {
    const { tenantId } = req.params;
    const { phone, body } = req.body ?? {};
    if (!phone || !body) return res.status(400).json({ error: 'phone e body obrigatorios' });

    const norm = normalizeBrPhone(phone);
    if (!norm.ok) return res.status(400).json({ error: `Telefone invalido: ${norm.reason}` });

    const { rows } = await pool.query(
      `INSERT INTO sms_messages (tenant_id, phone_raw, phone_e164, body)
       VALUES ($1,$2,$3,$4) RETURNING id`,
      [tenantId, phone, norm.e164, body],
    );
    res.json({ messageId: rows[0].id, to: norm.e164 });
  });

  app.get('/api/:tenantId/campaigns/:id/stats', async (req, res) => {
    const { rows } = await pool.query(
      `SELECT status, count(*)::int AS n, COALESCE(sum(charged_amount),0) AS cost
         FROM sms_messages
        WHERE tenant_id = $1 AND campaign_id = $2
        GROUP BY status`,
      [req.params.tenantId, req.params.id],
    );
    res.json(rows);
  });

  app.get('/health', (_req, res) => res.json({ ok: true }));

  return app;
}

/**
 * Traduz o segmento declarativo para SQL.
 *
 * Deliberadamente restrito: so os campos consolidados de players. Aceitar
 * SQL livre vindo do front seria injecao esperando acontecer, e todo
 * filtro util de iGaming cabe aqui.
 */
function buildSegmentWhere(tenantId: string, segment: any): { where: string; params: any[] } {
  const clauses = ['p.tenant_id = $1'];
  const params: any[] = [];
  let i = 4; // $1..$3 ja usados no INSERT

  const push = (sql: string, val: any) => {
    params.push(val);
    clauses.push(sql.replace('?', `$${i++}`));
  };

  if (segment?.hasFtd === true) clauses.push('p.has_ftd');
  if (segment?.hasFtd === false) clauses.push('NOT p.has_ftd');

  if (typeof segment?.minDeposit === 'number') push('p.deposit_total >= ?', segment.minDeposit);
  if (typeof segment?.maxDeposit === 'number') push('p.deposit_total <= ?', segment.maxDeposit);
  if (typeof segment?.minDepositCount === 'number')
    push('p.deposit_count >= ?', segment.minDepositCount);

  // Inatividade: jogador que nao deposita ha N dias.
  if (typeof segment?.inactiveDays === 'number')
    push("p.last_deposit_at < now() - (? || ' days')::interval", String(segment.inactiveDays));

  // Recencia: cadastrado nos ultimos N dias.
  if (typeof segment?.createdWithinDays === 'number')
    push("p.created_at >= now() - (? || ' days')::interval", String(segment.createdWithinDays));

  return { where: clauses.join(' AND '), params };
}

async function countAudience(pool: Pool, tenantId: string, segment: any): Promise<number> {
  const { where, params } = buildSegmentWhere(tenantId, segment);
  // O preview usa $1 no lugar dos 3 primeiros; reindexa para a contagem.
  const sql = where.replace(/\$(\d+)/g, (_m, n) => `$${Number(n) === 1 ? 1 : Number(n) - 2}`);
  const { rows } = await pool.query(
    `SELECT count(*)::int AS n FROM players p
      WHERE ${sql} AND p.phone_e164 IS NOT NULL`,
    [tenantId, ...params],
  );
  return rows[0].n;
}
