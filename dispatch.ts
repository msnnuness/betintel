import { getProvider } from './providers.js';
import { normalizeBrPhone, maskPhone } from './phone.js';
import { analyzeSegments, withOptOut } from './segments.js';
import {
  OutboundSms,
  PermanentSendError,
  ProviderCredential,
  SendResult,
  TransientSendError,
} from './types.js';

/**
 * Servico de disparo de um SMS.
 *
 * Ordem deliberada: valida numero, checa supressao, conta segmento,
 * debita credito, envia, e so entao confirma. Cada passo antes do envio
 * e barato; o envio e o unico que custa dinheiro e nao volta atras.
 */

export interface Ports {
  /** True se este numero nao pode mais receber deste tenant. */
  isSuppressed(tenantId: string, e164: string): Promise<boolean>;

  /** Credencial ativa do tenant, ja decifrada. */
  getCredential(tenantId: string): Promise<ProviderCredential>;

  /**
   * Reserva credito antes do envio, no modo house.
   * Deve ser atomico (UPDATE ... WHERE saldo >= valor) e devolver um
   * holdId. Sem isso, disparo concorrente fura o saldo.
   */
  holdCredit(
    tenantId: string,
    amount: number,
    ref: string,
  ): Promise<{ ok: boolean; holdId?: string; balance?: number }>;
  commitCredit(holdId: string): Promise<void>;
  releaseCredit(holdId: string): Promise<void>;

  /** Consome uma vaga da janela de envio. False = adiar. */
  tryConsumeRate(tenantId: string): Promise<boolean>;

  /** Preco por segmento cobrado deste tenant, ja com sua margem. */
  getSegmentPrice(tenantId: string): Promise<number>;

  persist(record: DispatchRecord): Promise<void>;
}

export interface DispatchInput {
  tenantId: string;
  messageId: string;
  campaignId?: string;
  rawPhone: string;
  text: string;
  callbackUrl?: string;
  /** Anexa opt-out. Ligado em marketing, desligado em transacional. */
  appendOptOut?: boolean;
}

export type DispatchOutcome =
  | 'sent'
  | 'suppressed'
  | 'invalid_phone'
  | 'no_credit'
  | 'rate_limited'
  | 'rejected'
  | 'error';

export interface DispatchRecord {
  tenantId: string;
  messageId: string;
  campaignId?: string;
  providerId: string;
  outcome: DispatchOutcome;
  phoneMasked: string;
  segments: number;
  encoding: string;
  chargedAmount: number;
  providerMessageId?: string;
  errorMessage?: string;
  createdAt: Date;
}

export class SmsDispatcher {
  constructor(private ports: Ports) {}

  async dispatch(input: DispatchInput): Promise<DispatchRecord> {
    const base: Omit<DispatchRecord, 'outcome'> = {
      tenantId: input.tenantId,
      messageId: input.messageId,
      campaignId: input.campaignId,
      providerId: '',
      phoneMasked: '***',
      segments: 0,
      encoding: '',
      chargedAmount: 0,
      createdAt: new Date(),
    };

    const finish = async (
      outcome: DispatchOutcome,
      extra: Partial<DispatchRecord> = {},
    ): Promise<DispatchRecord> => {
      const rec = { ...base, outcome, ...extra } as DispatchRecord;
      await this.ports.persist(rec);
      return rec;
    };

    // 1. Numero valido antes de qualquer coisa: e a checagem mais barata.
    const phone = normalizeBrPhone(input.rawPhone);
    if (!phone.ok) {
      return finish('invalid_phone', { errorMessage: `Telefone: ${phone.reason}` });
    }
    base.phoneMasked = maskPhone(phone.e164);

    // 2. Supressao. Mandar para quem pediu para sair queima o remetente
    //    e, dependendo do caso, e problema legal.
    if (await this.ports.isSuppressed(input.tenantId, phone.e164)) {
      return finish('suppressed');
    }

    // 3. Texto final e custo. O opt-out entra antes da contagem, senao
    //    voce cobra 1 segmento e paga 2.
    const prepared = input.appendOptOut
      ? withOptOut(input.text)
      : { text: input.text, info: analyzeSegments(input.text) };

    base.segments = prepared.info.segments;
    base.encoding = prepared.info.encoding;

    if (prepared.info.segments === 0) {
      return finish('error', { errorMessage: 'Mensagem vazia' });
    }

    // 4. Rate limit por tenant. Protege sua reputacao de um cliente
    //    que resolveu disparar 200 mil de uma vez.
    if (!(await this.ports.tryConsumeRate(input.tenantId))) {
      return finish('rate_limited');
    }

    const cred = await this.ports.getCredential(input.tenantId);
    base.providerId = cred.providerId;
    const provider = getProvider(cred.providerId);

    // 5. Credito so no modo house. Se a credencial e do proprio operador,
    //    quem cobra e o fornecedor dele, nao voce.
    let holdId: string | undefined;
    let charged = 0;

    if (cred.mode === 'house') {
      const price = await this.ports.getSegmentPrice(input.tenantId);
      charged = Number((price * prepared.info.segments).toFixed(4));
      const hold = await this.ports.holdCredit(input.tenantId, charged, input.messageId);
      if (!hold.ok) {
        return finish('no_credit', { errorMessage: 'Saldo insuficiente' });
      }
      holdId = hold.holdId;
      base.chargedAmount = charged;
    }

    // 6. Envio. Daqui para frente, todo caminho de erro precisa devolver
    //    o credito reservado.
    const msg: OutboundSms = {
      messageId: input.messageId,
      tenantId: input.tenantId,
      to: phone.e164,
      text: prepared.text,
      callbackUrl: input.callbackUrl,
    };

    let result: SendResult;
    try {
      result = await provider.send(msg, cred);
    } catch (err) {
      if (holdId) await this.ports.releaseCredit(holdId);

      if (err instanceof TransientSendError) {
        // Devolve para a fila tentar de novo. Nao e falha definitiva.
        throw err;
      }
      if (err instanceof PermanentSendError) {
        return finish('error', { chargedAmount: 0, errorMessage: (err as PermanentSendError).message });
      }
      return finish('error', { chargedAmount: 0, errorMessage: (err as Error).message });
    }

    if (result.status !== 'accepted') {
      if (holdId) await this.ports.releaseCredit(holdId);
      return finish('rejected', {
        chargedAmount: 0,
        errorMessage: result.errorMessage,
        providerMessageId: result.providerMessageId,
      });
    }

    if (holdId) await this.ports.commitCredit(holdId);

    return finish('sent', {
      chargedAmount: charged,
      providerMessageId: result.providerMessageId,
    });
  }
}
