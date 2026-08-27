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
 * Adapter Infobip.
 *
 * Cada conta Infobip tem a propria base URL, entregue no painel do cliente.
 * Sem contrato self-serve: o operador precisa passar pelo comercial deles
 * antes do primeiro envio. Por isso selfServe = false.
 *
 * Confira os endpoints na doc vigente antes de subir para producao.
 */
export class InfobipProvider implements SmsProvider {
  readonly id = 'infobip';
  readonly displayName = 'Infobip';
  readonly selfServe = false;

  private base(cred: ProviderCredential): string {
    if (!cred.baseUrl) {
      throw new PermanentSendError('Infobip exige baseUrl da conta', 'missing_base_url');
    }
    return cred.baseUrl.replace(/\/+$/, '');
  }

  private headers(cred: ProviderCredential) {
    return {
      Authorization: `App ${cred.apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
  }

  async validateCredential(cred: ProviderCredential): Promise<CredentialCheck> {
    try {
      const res = await fetch(`${this.base(cred)}/account/1/balance`, {
        headers: this.headers(cred),
      });
      if (res.status === 401 || res.status === 403) {
        return { valid: false, message: 'Chave recusada pela Infobip' };
      }
      if (!res.ok) {
        return { valid: false, message: `Infobip respondeu ${res.status}` };
      }
      const body = (await res.json()) as { balance?: number; currency?: string };
      return { valid: true, balance: body.balance, currency: body.currency };
    } catch (err) {
      return { valid: false, message: `Falha de rede: ${(err as Error).message}` };
    }
  }

  async send(msg: OutboundSms, cred: ProviderCredential): Promise<SendResult> {
    const payload = {
      messages: [
        {
          destinations: [{ to: msg.to, messageId: msg.messageId }],
          from: cred.sender,
          text: msg.text,
          notifyUrl: msg.callbackUrl,
          notifyContentType: 'application/json',
        },
      ],
    };

    let res: Response;
    try {
      res = await fetch(`${this.base(cred)}/sms/2/text/advanced`, {
        method: 'POST',
        headers: this.headers(cred),
        body: JSON.stringify(payload),
      });
    } catch (err) {
      throw new TransientSendError(`Infobip inacessivel: ${(err as Error).message}`);
    }

    if (res.status === 429) {
      const retry = Number(res.headers.get('Retry-After') ?? 1);
      throw new TransientSendError('Rate limit da Infobip', retry * 1000);
    }
    if (res.status >= 500) {
      throw new TransientSendError(`Infobip ${res.status}`);
    }
    if (res.status === 401 || res.status === 403) {
      throw new PermanentSendError('Credencial Infobip invalida', 'bad_credential');
    }

    const body = (await res.json().catch(() => ({}))) as any;
    const m = body?.messages?.[0];

    if (!res.ok || !m) {
      return {
        status: 'rejected',
        errorCode: body?.requestError?.serviceException?.messageId ?? String(res.status),
        errorMessage: body?.requestError?.serviceException?.text ?? 'Resposta inesperada',
      };
    }

    // groupName PENDING/DELIVERED indicam aceite. O resultado final vem no webhook.
    const group = String(m.status?.groupName ?? '').toUpperCase();
    const accepted = group === 'PENDING' || group === 'DELIVERED';

    return {
      status: accepted ? 'accepted' : 'rejected',
      providerMessageId: m.messageId,
      providerStatus: m.status?.name,
      errorMessage: accepted ? undefined : m.status?.description,
    };
  }

  parseDeliveryWebhook(
    body: unknown,
    headers: Record<string, string | undefined>,
  ): DeliveryReport[] {
    // A Infobip nao assina o callback. Proteja com token secreto por tenant
    // na querystring ou header, validado antes de chamar este metodo.
    const results = (body as any)?.results;
    if (!Array.isArray(results)) return [];

    return results.map((r: any): DeliveryReport => {
      const group = String(r?.status?.groupName ?? '').toUpperCase();
      const map: Record<string, DeliveryStatus> = {
        DELIVERED: 'delivered',
        UNDELIVERABLE: 'undelivered',
        EXPIRED: 'expired',
        REJECTED: 'rejected',
        PENDING: 'unknown',
      };
      return {
        providerMessageId: r?.messageId,
        status: map[group] ?? 'unknown',
        errorCode: r?.error?.id ? String(r.error.id) : undefined,
        errorMessage: r?.error?.description,
        billedSegments: typeof r?.smsCount === 'number' ? r.smsCount : undefined,
        occurredAt: r?.doneAt ? new Date(r.doneAt) : new Date(),
        raw: r,
      };
    });
  }
}
