import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { db } from '../db.js';
import { hasSecureJwtSecret, JWT_SECRET } from '../middleware/auth.js';

export function isDriverPin(value: unknown): value is string {
  return typeof value === 'string' && /^\d{6}$/.test(value);
}

function encryptionKey(): Buffer {
  const hex = process.env.DRIVER_PIN_ENCRYPTION_KEY;
  if (!hex || !/^[0-9a-f]{64}$/i.test(hex)) {
    throw new Error('DRIVER_PIN_ENCRYPTION_KEY must contain 64 hexadecimal characters.');
  }
  return Buffer.from(hex, 'hex');
}

export function saveDriverPin(driverId: number, pin: string) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKey(), nonce);
  cipher.setAAD(Buffer.from(String(driverId)));
  const ciphertext = Buffer.concat([cipher.update(pin, 'utf8'), cipher.final()]);
  const encrypted = Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
  db.prepare('INSERT INTO driver_pins (driver_id, encrypted_pin) VALUES (?, ?)').run(driverId, encrypted);
}

export function readDriverPin(driverId: number, encrypted: Uint8Array): string {
  const data = Buffer.from(encrypted);
  const decipher = createDecipheriv('aes-256-gcm', encryptionKey(), data.subarray(0, 12));
  decipher.setAAD(Buffer.from(String(driverId)));
  decipher.setAuthTag(data.subarray(12, 28));
  return Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString('utf8');
}

export function signDriverPinSession(id: number, phone: string, name: string): string {
  if (!hasSecureJwtSecret) {
    throw new Error('Set a custom JWT_SECRET with at least 32 characters.');
  }
  return jwt.sign({ id, phone, name, role: 'driver', pinVerified: true }, JWT_SECRET, { expiresIn: '30d' });
}
