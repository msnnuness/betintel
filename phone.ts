/**
 * Normalizacao de telefone brasileiro para E.164 sem "+".
 *
 * Mesma regra que voce ja usa no import de CSV do Infobip, aplicada
 * tambem ao que chega pelo webhook da white label. A fonte muda,
 * a regra e a mesma.
 */

/** DDDs em uso no Brasil. Qualquer coisa fora disso e dado sujo. */
const VALID_DDD = new Set([
  11, 12, 13, 14, 15, 16, 17, 18, 19,
  21, 22, 24, 27, 28,
  31, 32, 33, 34, 35, 37, 38,
  41, 42, 43, 44, 45, 46, 47, 48, 49,
  51, 53, 54, 55,
  61, 62, 63, 64, 65, 66, 67, 68, 69,
  71, 73, 74, 75, 77, 79,
  81, 82, 83, 84, 85, 86, 87, 88, 89,
  91, 92, 93, 94, 95, 96, 97, 98, 99,
]);

export type PhoneRejection =
  | 'empty'
  | 'too_short'
  | 'too_long'
  | 'invalid_ddd'
  | 'not_mobile'
  | 'repeated_digits';

export type PhoneResult =
  | { ok: true; e164: string; ddd: number; changed: boolean }
  | { ok: false; reason: PhoneRejection; input: string };

/**
 * Aceita as formas que aparecem na pratica:
 *   +55 (11) 98765-4321 / 5511987654321 / 11987654321 / 11 8765-4321
 *
 * Devolve sempre 55 + DDD + 9 digitos, ou uma rejeicao explicita.
 * Nao lanca excecao: numero ruim e dado, nao acidente.
 */
export function normalizeBrPhone(raw: string | null | undefined): PhoneResult {
  const input = String(raw ?? '');
  let d = input.replace(/\D/g, '');

  if (!d) return { ok: false, reason: 'empty', input };

  // Alguns exports vem com 0 de operadora ou 0 de DDD na frente.
  d = d.replace(/^0+/, '');

  // Codigo do pais so conta se o que sobra tiver tamanho de numero nacional.
  if (d.startsWith('55') && (d.length === 12 || d.length === 13)) {
    d = d.slice(2);
  }

  if (d.length < 10) return { ok: false, reason: 'too_short', input };
  if (d.length > 11) return { ok: false, reason: 'too_long', input };

  const ddd = Number(d.slice(0, 2));
  if (!VALID_DDD.has(ddd)) return { ok: false, reason: 'invalid_ddd', input };

  let subscriber = d.slice(2);
  let changed = false;

  // Legado de 10 digitos: celular antigo ganha o nono digito.
  // Fixo (comeca em 2-5) nao recebe SMS e e descartado.
  if (subscriber.length === 8) {
    const first = subscriber[0];
    if (!'6789'.includes(first)) {
      return { ok: false, reason: 'not_mobile', input };
    }
    subscriber = '9' + subscriber;
    changed = true;
  }

  if (subscriber[0] !== '9') {
    return { ok: false, reason: 'not_mobile', input };
  }

  // 11999999999 e afins sao lixo de formulario, nao numero.
  if (/^(\d)\1+$/.test(subscriber)) {
    return { ok: false, reason: 'repeated_digits', input };
  }

  return { ok: true, e164: `55${ddd}${subscriber}`, ddd, changed };
}

/** Mascara para log e tela. Nunca logue telefone inteiro em texto puro. */
export function maskPhone(e164: string): string {
  if (e164.length < 8) return '***';
  return `${e164.slice(0, 4)}****${e164.slice(-4)}`;
}
