import express, { type NextFunction, type Request, type RequestHandler, type Response } from 'express';

// Before a cross-origin call with an Authorization or JSON header, or a method other than GET and POST, a browser first
// asks the server for permission (a CORS preflight). That is one more trip to the server and back for nearly every call.
// A plain-text POST needs no permission, so the web client sends its calls as one (packages/client/src/api.ts):
// "<method> <token>" on the first line and the JSON body after it. Here they become the request they stand for, before
// anything else looks at them. Ordinary requests work as always.
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];

export const plainRequests: RequestHandler[] = [
    // Runs before the rate limiter (which needs the token inside), so it only accepts small bodies
    express.text({ type: 'text/plain', limit: '256kb' }),
    (req: Request, res: Response, next: NextFunction) => {
        if (typeof req.body !== 'string') return next();
        const end = req.body.indexOf('\n');
        const [method, token] = (end < 0 ? req.body : req.body.slice(0, end)).split(' ');
        const json = end < 0 ? '' : req.body.slice(end + 1);
        if (!METHODS.includes(method)) return res.status(400).json({ error: 'Malformed request' });
        try {
            req.body = json ? JSON.parse(json) : {};
        } catch {
            return res.status(400).json({ error: 'Malformed JSON' });
        }
        req.method = method;
        if (token) req.headers.authorization = `Bearer ${token}`;
        next();
    },
];
