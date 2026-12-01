import { Request, Response, NextFunction } from 'express';
import { verifyToken } from '../config/jwt';

// The token comes from the Authorization header, or ?token= (WebSocket-style and download links)
export function tokenFrom(req: Request): string {
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) return authHeader.split(' ')[1];
    return typeof req.query.token === 'string' ? req.query.token : '';
}

// Verifies the token once per request, before rate limiting, so the limiter can key by user and
// requireAuth doesn't verify it a second time. Never rejects: requireAuth decides.
export const attachUser = (req: Request, _res: Response, next: NextFunction) => {
    const token = tokenFrom(req);
    if (token) {
        try {
            (req as any).user = verifyToken(token);
        } catch (error: any) {
            (req as any).authError = error.message;
        }
    }
    (req as any).authChecked = true;
    next();
};

export const requireAuth = (req: Request, res: Response, next: NextFunction) => {
    if (!(req as any).authChecked) {
        // Mounted somewhere attachUser didn't run: verify here
        return attachUser(req, res, () => requireAuth(req, res, next));
    }
    if ((req as any).user) return next();

    const authError: string | undefined = (req as any).authError;
    if (!authError) {
        return res.status(401).json({ error: 'Authentication required. No token provided.' });
    }
    return res.status(401).json({
        error: 'Invalid or expired token.',
        details: authError,
    });
};

export const requireRole = (requiredRole: 'ADMIN' | 'STUDENT') => {
    return (req: Request, res: Response, next: NextFunction) => {
        const user = (req as any).user;
        if (!user || !user.id) {
            return res.status(401).json({ error: 'Unauthorized' });
        }

        if (user.id.startsWith('guest-')) {
            if (requiredRole === 'ADMIN') {
                return res.status(403).json({ error: 'Guests cannot be ADMIN' });
            }
            return next();
        }

        if (user.role !== requiredRole) {
            return res.status(403).json({ error: `Forbidden: requires ${requiredRole} role` });
        }

        next();
    };
};
