import { createSecretKey } from 'crypto';
import jwt from 'jsonwebtoken';

// One place for the signing secret, so the HTTP middleware, the rate limiter and the WebSocket upgrade
// can't disagree about it.
export const JWT_SECRET = process.env.JWT_SECRET || 'secret';

if (!process.env.JWT_SECRET && process.env.NODE_ENV === 'production') {
    console.warn('[Auth] JWT_SECRET is not set: tokens are signed with an insecure default. Set JWT_SECRET.');
}

// Built once: given the secret as a string, jsonwebtoken first tries to read it as a public key on every call,
// which cost five times as much as the check itself
const key = createSecretKey(Buffer.from(JWT_SECRET));

export const verifyToken = (token: string) => jwt.verify(token, key);

export const signToken = (payload: object, options?: jwt.SignOptions) => jwt.sign(payload, key, options);
