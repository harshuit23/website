import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import nodemailer from 'nodemailer';

export function createClinicSecurity(config) {
  const smtpConfigured = Boolean(config.smtpHost && config.smtpFrom);
  const mailSinkEnabled = !smtpConfigured && config.localDevelopmentMode;
  const transporter = smtpConfigured
    ? nodemailer.createTransport({
      host: config.smtpHost,
      port: config.smtpPort,
      secure: config.smtpSecure,
      auth: config.smtpUser ? { user: config.smtpUser, pass: config.smtpPassword } : undefined,
      connectionTimeout: 10000,
      socketTimeout: 15000
    })
    : null;

  return {
    async sendMail({ to, subject, text }) {
      if (transporter) {
        await transporter.sendMail({ from: config.smtpFrom, to, subject, text });
        return;
      }
      if (mailSinkEnabled) {
        console.info(`\n[LOCAL DEVELOPMENT EMAIL]\nTo: ${to}\nSubject: ${subject}\n\n${text}\n[END LOCAL DEVELOPMENT EMAIL]\n`);
        return;
      }
      throw new Error('SMTP notifications are not configured');
    },
    isMailConfigured: () => smtpConfigured || mailSinkEnabled,
    encrypt(value) {
      if (!config.clinicalDataEncryptionKey) throw new Error('Clinical data encryption is not configured');
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', config.clinicalDataEncryptionKey, nonce);
      const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
    },
    encryptBytes(value) {
      if (!config.clinicalDataEncryptionKey) throw new Error('Clinical data encryption is not configured');
      const nonce = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', config.clinicalDataEncryptionKey, nonce);
      const ciphertext = Buffer.concat([cipher.update(value), cipher.final()]);
      return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
    },
    decryptBytes(value) {
      if (!config.clinicalDataEncryptionKey) throw new Error('Clinical data encryption is not configured');
      const encrypted = Buffer.from(value);
      if (encrypted.length < 29) throw new Error('Encrypted clinical file is invalid');
      const decipher = createDecipheriv(
        'aes-256-gcm',
        config.clinicalDataEncryptionKey,
        encrypted.subarray(0, 12)
      );
      decipher.setAuthTag(encrypted.subarray(12, 28));
      return Buffer.concat([
        decipher.update(encrypted.subarray(28)),
        decipher.final()
      ]);
    },
    decrypt(value) {
      if (!config.clinicalDataEncryptionKey) throw new Error('Clinical data encryption is not configured');
      const encrypted = Buffer.from(value);
      if (encrypted.length < 29) throw new Error('Encrypted clinical record is invalid');
      const decipher = createDecipheriv(
        'aes-256-gcm',
        config.clinicalDataEncryptionKey,
        encrypted.subarray(0, 12)
      );
      decipher.setAuthTag(encrypted.subarray(12, 28));
      const plaintext = Buffer.concat([
        decipher.update(encrypted.subarray(28)),
        decipher.final()
      ]);
      return JSON.parse(plaintext.toString('utf8'));
    }
  };
}

export function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

export function newToken() {
  return randomBytes(32).toString('base64url');
}
