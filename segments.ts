/**
 * Contagem de segmentos de SMS.
 *
 * Isto e codigo de cobranca, nao utilitario de texto. Um acento tira a
 * mensagem de GSM-7 e derruba o limite de 160 para 70 caracteres, o que
 * dobra ou triplica o custo do disparo inteiro. O editor precisa mostrar
 * isso em tempo real, antes do cliente apertar enviar.
 */

const GSM7_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?' +
  '¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';

/** Estes ocupam dois caracteres no GSM-7. */
const GSM7_EXTENDED = '^{}\\[~]|€';

const GSM7_SET = new Set(GSM7_BASIC.split(''));
const GSM7_EXT_SET = new Set(GSM7_EXTENDED.split(''));

export type Encoding = 'GSM-7' | 'UCS-2';

export interface SegmentInfo {
  encoding: Encoding;
  /** Unidades cobradas (extendido do GSM-7 conta como 2). */
  length: number;
  segments: number;
  /** Quanto ainda cabe sem virar mais um segmento. */
  remaining: number;
  /** Caracteres que forcaram UCS-2. Mostre ao usuario para ele trocar. */
  offenders: string[];
}

export function analyzeSegments(text: string): SegmentInfo {
  const chars = [...text];
  const offenders: string[] = [];
  let length = 0;
  let gsm = true;

  for (const c of chars) {
    if (GSM7_SET.has(c)) {
      length += 1;
    } else if (GSM7_EXT_SET.has(c)) {
      length += 2;
    } else {
      gsm = false;
      if (!offenders.includes(c)) offenders.push(c);
    }
  }

  if (!gsm) {
    // UCS-2 conta unidades de codigo, entao emoji fora do BMP vale 2.
    length = 0;
    for (const c of chars) length += c.codePointAt(0)! > 0xffff ? 2 : 1;
  }

  const single = gsm ? 160 : 70;
  const concat = gsm ? 153 : 67;

  const segments = length === 0 ? 0 : length <= single ? 1 : Math.ceil(length / concat);
  const capacity = segments <= 1 ? single : segments * concat;

  return {
    encoding: gsm ? 'GSM-7' : 'UCS-2',
    length,
    segments,
    remaining: capacity - length,
    offenders,
  };
}

/**
 * Troca acento e simbolo comum por equivalente GSM-7.
 * Ofereca como sugestao no editor. Nunca aplique sozinho: mudar o texto
 * do cliente sem avisar e pior que deixar caro.
 */
export function suggestGsm7(text: string): string {
  const map: Record<string, string> = {
    ã: 'a', â: 'a', á: 'a', à: 'a', Ã: 'A', Â: 'A', Á: 'A', À: 'A',
    ê: 'e', é: 'e', Ê: 'E', É: 'E',
    í: 'i', Í: 'I',
    õ: 'o', ô: 'o', ó: 'o', Õ: 'O', Ô: 'O', Ó: 'O',
    ú: 'u', û: 'u', Ú: 'U',
    ç: 'c', Ç: 'C',
    '“': '"', '”': '"', '‘': "'", '’': "'", '–': '-', '—': '-', '…': '...',
  };
  return [...text].map((c) => map[c] ?? c).join('');
}

/**
 * Opt-out e obrigacao legal e come espaco real do orcamento.
 * Anexa so se ainda nao existir, e avisa se empurrou para outro segmento.
 */
export function withOptOut(
  text: string,
  optOut = 'Saia: responda SAIR',
): { text: string; info: SegmentInfo; addedSegment: boolean } {
  const before = analyzeSegments(text);
  const has = /\bSAIR\b/i.test(text);
  const finalText = has ? text : `${text.trimEnd()} ${optOut}`;
  const info = analyzeSegments(finalText);
  return { text: finalText, info, addedSegment: info.segments > before.segments };
}
