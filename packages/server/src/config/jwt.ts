import jwt from 'jsonwebtoken';

// One place for the signing secret, so the HTTP middleware, the rate limiter and the WebSocket upgrade
// can't disagree about it.
export const JWT_SECRET = process.env.JWT_SECRET || 'secret';

if (!process.env.JWT_SECRET && process.env.NODE_ENV === 'production') {
    console.warn('[Auth] JWT_SECRET is not set: tokens are signed with an insecure default. Set JWT_SECRET.');
}

export const verifyToken = (token: string) => jwt.verify(token, JWT_SECRET);

export const signToken = (payload: object, options?: jwt.SignOptions) => jwt.sign(payload, JWT_SECRET, options);
