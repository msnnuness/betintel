import crypto from 'node:crypto';

/**
 * Cifra de credencial em repouso.
 *
 * Chave de API de cliente em texto puro no banco e vazamento esperando
 * acontecer: um dump, um backup mal guardado, um SELECT de suporte.
 *
 * AES-256-GCM: cifra e autentica. Se alguem editar o registro no banco,
 * a decifragem falha em vez de devolver lixo.
 *
 * MASTER_KEY: 32 bytes em hex, via variavel de ambiente.
 *   node -e "console.log(crypto.randomBytes(32).toString('hex'))"
 * Em producao, prefira KMS a variavel de ambiente.
 */

const ALGO = 'aes-256-gcm';

function masterKey(): Buffer {
  const hex = process.env.MASTER_KEY;
  if (!hex) throw new Error('MASTER_KEY nao definida');
  const key = Buffer.from(hex, 'hex');
  if (key.length !== 32) throw new Error('MASTER_KEY deve ter 32 bytes em hex');
  return key;
}

/** Layout: [iv 12][tag 16][ciphertext] */
export function encryptSecret(plain: string): Buffer {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGO, masterKey(), iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]);
}

export function decryptSecret(blob: Buffer): string {
  const iv = blob.subarray(0, 12);
  const tag = blob.subarray(12, 28);
  const data = blob.subarray(28);
  const decipher = crypto.createDecipheriv(ALGO, masterKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

/** Comparacao de token de callback sem vazar tempo. */
export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}
