-- Schema multi-tenant da plataforma de CRM.
--
-- Regra que nao se quebra: toda tabela de negocio carrega tenant_id e
-- toda consulta filtra por ele. Vazamento de base entre operadores
-- concorrentes acaba com o produto.

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ---------------------------------------------------------------
-- Tenancy
-- ---------------------------------------------------------------

CREATE TABLE tenants (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active'
                CHECK (status IN ('active','suspended','trial')),
  -- Teto de envio por minuto. Cliente novo comeca baixo e sobe com
  -- historico. E o que te protege de alguem disparar 200 mil de uma vez.
  rate_per_min  INTEGER NOT NULL DEFAULT 60,
  -- Preco por segmento cobrado deste tenant no modo house, ja com margem.
  sms_price     NUMERIC(10,5) NOT NULL DEFAULT 0.08000,
  -- Segredo da URL de webhook da white label. Ela nao assina o payload,
  -- entao este token e a unica prova de origem.
  ingest_token  TEXT NOT NULL DEFAULT encode(gen_random_bytes(24),'hex'),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Credenciais de fornecedor. Cifradas na aplicacao antes de chegar aqui.
CREATE TABLE provider_credentials (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  channel       TEXT NOT NULL CHECK (channel IN ('sms','email')),
  provider_id   TEXT NOT NULL,
  mode          TEXT NOT NULL CHECK (mode IN ('tenant','house')),
  api_key_enc   BYTEA NOT NULL,
  base_url      TEXT,
  sender        TEXT,
  is_active     BOOLEAN NOT NULL DEFAULT true,
  -- Token secreto que vai na URL de callback. A Infobip nao assina o
  -- webhook, entao esta e a unica prova de origem que temos.
  callback_token TEXT NOT NULL DEFAULT encode(gen_random_bytes(24),'hex'),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX ux_cred_active
  ON provider_credentials (tenant_id, channel)
  WHERE is_active;

-- ---------------------------------------------------------------
-- Base de jogadores
-- ---------------------------------------------------------------

-- A white label nao manda id de jogador, entao a chave natural e o email.
-- Se um dia ela passar a mandar, adicione external_id e migre.
CREATE TABLE players (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  email             TEXT NOT NULL,
  phone_e164        TEXT,
  name              TEXT,
  source            TEXT NOT NULL DEFAULT 'webhook'
                    CHECK (source IN ('webhook','import','manual')),

  -- Atributos consolidados. Recalculados a partir de player_events.
  -- Existem para a segmentacao ser uma query e nao um agregado caro.
  first_deposit_at  TIMESTAMPTZ,
  last_deposit_at   TIMESTAMPTZ,
  deposit_count     INTEGER NOT NULL DEFAULT 0,
  deposit_total     NUMERIC(14,2) NOT NULL DEFAULT 0,
  withdraw_total    NUMERIC(14,2) NOT NULL DEFAULT 0,
  has_ftd           BOOLEAN NOT NULL DEFAULT false,
  last_event_at     TIMESTAMPTZ,

  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX ux_players_tenant_email ON players (tenant_id, lower(email));
CREATE INDEX ix_players_phone   ON players (tenant_id, phone_e164) WHERE phone_e164 IS NOT NULL;
CREATE INDEX ix_players_seg     ON players (tenant_id, has_ftd, last_deposit_at);
CREATE INDEX ix_players_total   ON players (tenant_id, deposit_total);

-- Log bruto e imutavel. Nunca se edita, nunca se deleta.
-- E daqui que os atributos acima sao recalculados quando a regra muda,
-- e e o que permite criar segmento novo retroativo.
CREATE TABLE player_events (
  id            BIGSERIAL PRIMARY KEY,
  tenant_id     TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  player_id     UUID REFERENCES players(id) ON DELETE SET NULL,
  event_type    TEXT NOT NULL,
  -- id do evento na origem. Garante idempotencia se a white label reenviar.
  external_id   TEXT,
  amount        NUMERIC(14,2),
  occurred_at   TIMESTAMPTZ NOT NULL,
  payload       JSONB NOT NULL,
  received_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX ux_events_external
  ON player_events (tenant_id, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX ix_events_player ON player_events (tenant_id, player_id, occurred_at DESC);
CREATE INDEX ix_events_type   ON player_events (tenant_id, event_type, occurred_at DESC);

-- ---------------------------------------------------------------
-- Supressao
-- ---------------------------------------------------------------

-- Quem deu bounce duro, marcou spam ou pediu para sair. Consultada antes
-- de todo envio. Sem isso voce queima a conta do cliente na terceira campanha.
CREATE TABLE suppressions (
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  channel     TEXT NOT NULL CHECK (channel IN ('sms','email')),
  address     TEXT NOT NULL,
  reason      TEXT NOT NULL
              CHECK (reason IN ('opt_out','hard_bounce','spam_report','invalid','manual')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, channel, address)
);

-- ---------------------------------------------------------------
-- Credito (modo house)
-- ---------------------------------------------------------------

CREATE TABLE credit_accounts (
  tenant_id   TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  -- Saldo em reais, nao em quantidade de SMS. Segmento varia com acento
  -- e tamanho; vender "1.000 SMS" que viram 2.000 segmentos gera briga.
  balance     NUMERIC(14,4) NOT NULL DEFAULT 0 CHECK (balance >= 0),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Extrato. Toda movimentacao vira linha; o saldo acima e so um cache.
CREATE TABLE credit_transactions (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL CHECK (kind IN ('topup','hold','commit','release','adjust')),
  amount      NUMERIC(14,4) NOT NULL,
  ref         TEXT,
  status      TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('held','done','released')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX ix_credit_tx ON credit_transactions (tenant_id, created_at DESC);
CREATE UNIQUE INDEX ux_credit_hold_ref
  ON credit_transactions (tenant_id, ref) WHERE kind = 'hold';

-- ---------------------------------------------------------------
-- Campanhas e mensagens
-- ---------------------------------------------------------------

CREATE TABLE campaigns (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  channel     TEXT NOT NULL CHECK (channel IN ('sms','email')),
  body        TEXT NOT NULL,
  -- Filtro guardado como regra, nao como lista congelada.
  segment     JSONB,
  status      TEXT NOT NULL DEFAULT 'draft'
              CHECK (status IN ('draft','queued','running','done','failed','cancelled')),
  append_opt_out BOOLEAN NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  started_at  TIMESTAMPTZ,
  finished_at TIMESTAMPTZ
);

-- Fila e log ao mesmo tempo. Consumida com SKIP LOCKED, sem Redis.
CREATE TABLE sms_messages (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  campaign_id         UUID REFERENCES campaigns(id) ON DELETE SET NULL,
  player_id           UUID REFERENCES players(id) ON DELETE SET NULL,

  phone_raw           TEXT NOT NULL,
  phone_e164          TEXT,
  body                TEXT NOT NULL,

  status              TEXT NOT NULL DEFAULT 'queued'
                      CHECK (status IN ('queued','sending','sent','delivered',
                                        'undelivered','suppressed','invalid_phone',
                                        'no_credit','rejected','error')),
  attempts            SMALLINT NOT NULL DEFAULT 0,
  run_after           TIMESTAMPTZ NOT NULL DEFAULT now(),

  provider_id         TEXT,
  provider_message_id TEXT,
  segments            SMALLINT NOT NULL DEFAULT 0,
  encoding            TEXT,
  charged_amount      NUMERIC(14,4) NOT NULL DEFAULT 0,
  error_message       TEXT,

  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at             TIMESTAMPTZ,
  delivered_at        TIMESTAMPTZ
);

-- Indice parcial: a fila so olha o que esta pendente, entao ele fica
-- pequeno mesmo com milhoes de mensagens ja enviadas.
CREATE INDEX ix_sms_queue ON sms_messages (run_after, id)
  WHERE status IN ('queued','sending');
CREATE INDEX ix_sms_campaign ON sms_messages (campaign_id, status);
CREATE INDEX ix_sms_provider_msg ON sms_messages (provider_id, provider_message_id)
  WHERE provider_message_id IS NOT NULL;

-- ---------------------------------------------------------------
-- Rate limit
-- ---------------------------------------------------------------

-- Janela por minuto, por tenant. Simples e suficiente ate uns milhoes/mes.
CREATE TABLE rate_windows (
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  window_at   TIMESTAMPTZ NOT NULL,
  used        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant_id, window_at)
);
