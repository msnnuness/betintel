/**
 * Contrato de provedor de SMS.
 *
 * Todo o resto da plataforma (fila, supressao, log, cobranca) conversa
 * apenas com esta interface. Nenhum modulo fora de providers/ deve
 * importar SDK ou saber o nome de um fornecedor.
 */

/** Como a credencial usada no envio foi obtida. */
export type CredentialMode =
  /** Conta do proprio operador. Risco de politica e custo sao dele. */
  | 'tenant'
  /** Conta da casa. Voce e o remetente; debita credito do saldo do tenant. */
  | 'house';

export interface ProviderCredential {
  providerId: string;
  mode: CredentialMode;
  /** Chave de API. Guardar cifrada em repouso, nunca devolver pelo front. */
  apiKey: string;
  /** Base URL propria da conta (Infobip da uma por cliente). */
  baseUrl?: string;
  /** Remetente: alfanumerico, short code ou numero longo. */
  sender?: string;
}

export interface OutboundSms {
  /** Id interno da mensagem. Serve de chave de idempotencia. */
  messageId: string;
  tenantId: string;
  /** Destino ja normalizado em E.164 sem "+". Ex: 5511987654321 */
  to: string;
  text: string;
  /** URL que recebe o relatorio de entrega deste tenant. */
  callbackUrl?: string;
}

export type SendStatus =
  | 'accepted'
  | 'rejected'
  | 'failed';

export interface SendResult {
  status: SendStatus;
  /** Id atribuido pelo fornecedor. Necessario para casar o relatorio. */
  providerMessageId?: string;
  /** Codigo cru do fornecedor, para diagnostico. */
  providerStatus?: string;
  errorCode?: string;
  errorMessage?: string;
  /** Custo informado pelo fornecedor, quando disponivel. */
  reportedCost?: number;
  currency?: string;
}

export type DeliveryStatus =
  | 'delivered'
  | 'undelivered'
  | 'expired'
  | 'rejected'
  | 'unknown';

export interface DeliveryReport {
  providerMessageId: string;
  status: DeliveryStatus;
  /** Codigo de erro do fornecedor, quando houve falha. */
  errorCode?: string;
  errorMessage?: string;
  /** Segmentos efetivamente cobrados pelo fornecedor. */
  billedSegments?: number;
  occurredAt: Date;
  raw: unknown;
}

export interface CredentialCheck {
  valid: boolean;
  /** Saldo da conta, quando o fornecedor expoe. */
  balance?: number;
  currency?: string;
  message?: string;
}

export interface SmsProvider {
  /** Identificador estavel. Vai gravado em cada mensagem enviada. */
  readonly id: string;
  readonly displayName: string;

  /**
   * Se o fornecedor exige contrato comercial antes do primeiro envio.
   * Usado no front para separar "conecte e dispare hoje" de
   * "fale com o comercial".
   */
  readonly selfServe: boolean;

  validateCredential(cred: ProviderCredential): Promise<CredentialCheck>;

  send(msg: OutboundSms, cred: ProviderCredential): Promise<SendResult>;

  /**
   * Traduz o webhook de entrega do fornecedor para o formato interno.
   * Deve validar assinatura ou token quando o fornecedor oferecer.
   * Nunca confie no corpo sem verificar a origem.
   */
  parseDeliveryWebhook(
    body: unknown,
    headers: Record<string, string | undefined>,
  ): DeliveryReport[];
}

/** Erro que nao adianta repetir: credencial ruim, numero invalido, texto vazio. */
export class PermanentSendError extends Error {
  constructor(message: string, public readonly code = 'permanent') {
    super(message);
    this.name = 'PermanentSendError';
  }
}

/** Erro que vale repetir: timeout, 5xx, rate limit do fornecedor. */
export class TransientSendError extends Error {
  constructor(message: string, public readonly retryAfterMs?: number) {
    super(message);
    this.name = 'TransientSendError';
  }
}
