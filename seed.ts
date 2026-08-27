import { Pool } from 'pg';

/**
 * Cria um tenant e imprime as URLs que ele precisa.
 *
 *   npm run build && node dist/src/seed.js vibebet "VibeBet"
 *
 * Existe porque criar tenant na mao significa esquecer a conta de credito
 * e descobrir isso no primeiro disparo, com erro de saldo em vez de erro
 * de configuracao.
 */

const [, , id, name, priceArg] = process.argv;

if (!id || !name) {
  console.error('uso: node dist/src/seed.js <id> "<nome>" [preco_por_segmento]');
  process.exit(1);
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes('render.com') ? { rejectUnauthorized: false } : undefined,
});

const price = priceArg ? Number(priceArg) : 0.08;

const { rows } = await pool.query(
  `INSERT INTO tenants (id, name, sms_price)
   VALUES ($1, $2, $3)
   ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name
   RETURNING id, name, sms_price, ingest_token`,
  [id, name, price],
);

// Sem isto, o modo house falha com "saldo insuficiente" mesmo antes de
// existir saldo para ser insuficiente.
await pool.query(
  `INSERT INTO credit_accounts (tenant_id, balance) VALUES ($1, 0)
   ON CONFLICT (tenant_id) DO NOTHING`,
  [id],
);

const t = rows[0];
const base = process.env.PUBLIC_BASE_URL ?? 'https://SEU_DOMINIO';

console.log(`\nTenant: ${t.name} (${t.id})`);
console.log(`Preco por segmento: R$ ${Number(t.sms_price).toFixed(5)}`);
console.log(`\nURL para configurar no painel da white label:`);
console.log(`  ${base}/webhooks/whitelabel/${t.id}/${t.ingest_token}`);
console.log(`\nGuarde este token. Ele nao volta a ser exibido.\n`);

await pool.end();
