import {
  CredentialCheck,
  DeliveryReport,
  DeliveryStatus,
  OutboundSms,
  PermanentSendError,
  ProviderCredential,
  SendResult,
  SmsProvider,
  TransientSendError,
} from './types.js';

/**
 * Adapter Comtele.
 *
 * Existe aqui por um motivo: provar que a interface aguenta um fornecedor
 * de forma diferente da Infobip. Se este arquivo coube sem mexer em nada
 * fora de providers/, a abstracao esta certa.
 *
 * Diferenca que importa comercialmente: cadastro self-serve, credito por
 * PIX, chave na hora. E o adapter que fecha venda com operador pequeno.
 *
 * Confira os endpoints na doc vigente antes de subir para producao.
 */
export class ComteleProvider implements SmsProvider {
  readonly id = 'comtele';
  readonly displayName = 'Comtele';
  readonly selfServe = true;

  private static BASE = 'https://sms.comtele.com.br/api/v2';

  private headers(cred: ProviderCredential) {
    return {
      'auth-key': cred.apiKey,
      'Content-Type': 'application/json',
    };
  }

  async validateCredential(cred: ProviderCredential): Promise<CredentialCheck> {
    try {
      const res = await fetch(`${ComteleProvider.BASE}/users`, {
        headers: this.headers(cred),
      });
      if (!res.ok) {
        return { valid: false, message: `Comtele respondeu ${res.status}` };
      }
      const body = (await res.json()) as any;
      const balance = body?.Object?.Credits ?? body?.Object?.[0]?.Credits;
      return {
        valid: body?.Success !== false,
        balance: typeof balance === 'number' ? balance : undefined,
        currency: 'BRL',
      };
    } catch (err) {
      return { valid: false, message: `Falha de rede: ${(err as Error).message}` };
    }
  }

  async send(msg: OutboundSms, cred: ProviderCredential): Promise<SendResult> {
    // A Comtele espera o numero nacional, sem codigo do pais.
    const receiver = msg.to.startsWith('55') ? msg.to.slice(2) : msg.to;

    let res: Response;
    try {
      res = await fetch(`${ComteleProvider.BASE}/send`, {
        method: 'POST',
        headers: this.headers(cred),
        body: JSON.stringify({
          Sender: cred.sender,
          Receivers: receiver,
          Content: msg.text,
        }),
      });
    } catch (err) {
      throw new TransientSendError(`Comtele inacessivel: ${(err as Error).message}`);
    }

    if (res.status === 429) throw new TransientSendError('Rate limit da Comtele', 1000);
    if (res.status >= 500) throw new TransientSendError(`Comtele ${res.status}`);
    if (res.status === 401 || res.status === 403) {
      throw new PermanentSendError('Credencial Comtele invalida', 'bad_credential');
    }

    const body = (await res.json().catch(() => ({}))) as any;

    if (body?.Success === false) {
      const message = String(body?.Message ?? 'Envio recusado');
      // Saldo zerado nao adianta repetir; e problema de recarga.
      if (/credit|saldo/i.test(message)) {
        throw new PermanentSendError(message, 'no_balance');
      }
      return { status: 'rejected', errorMessage: message };
    }

    return {
      status: 'accepted',
      // A Comtele nao devolve id por mensagem no envio simples.
      // Usamos o nosso id como chave e casamos o callback por telefone.
      providerMessageId: msg.messageId,
      providerStatus: 'sent',
    };
  }

  parseDeliveryWebhook(
    body: unknown,
    _headers: Record<string, string | undefined>,
  ): DeliveryReport[] {
    const items = Array.isArray(body) ? body : [body];

    return items
      .filter(Boolean)
      .map((r: any): DeliveryReport => {
        const raw = String(r?.Status ?? r?.status ?? '').toUpperCase();
        const map: Record<string, DeliveryStatus> = {
          DELIVERED: 'delivered',
          ENTREGUE: 'delivered',
          NOTDELIVERED: 'undelivered',
          NAOENTREGUE: 'undelivered',
          EXPIRED: 'expired',
          REJECTED: 'rejected',
        };
        return {
          providerMessageId: String(r?.MessageId ?? r?.Id ?? r?.Receiver ?? ''),
          status: map[raw] ?? 'unknown',
          errorMessage: r?.Detail ?? r?.Error,
          occurredAt: r?.Date ? new Date(r.Date) : new Date(),
          raw: r,
        };
      })
      .filter((r) => r.providerMessageId);
  }
}
