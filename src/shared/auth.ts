import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { config } from './config.js';

export type Role = 'candidate' | 'admin' | 'hub' | 'department';
export type Principal = { sub: string; role: Role };

// Small signed token (HMAC-SHA256). Enough for a demo with one login per role; a real deployment
// would use the state's SSO / OTP login. The point here is that every endpoint checks who you are.
const sign = (body: string) => createHmac('sha256', config.tokenSecret).update(body).digest('base64url');

export function issueToken(p: Principal, ttlSec = 12 * 3600) {
  const body = Buffer.from(JSON.stringify({ ...p, exp: Date.now() + ttlSec * 1000 })).toString('base64url');
  return `${body}.${sign(body)}`;
}

export function verifyToken(token: string): Principal | null {
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expected = Buffer.from(sign(body));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  const p = JSON.parse(Buffer.from(body, 'base64url').toString());
  if (p.exp < Date.now()) return null;
  return { sub: p.sub, role: p.role };
}

export const requireRole = (...roles: Role[]) => (req: Request, res: Response, next: NextFunction) => {
  const p = verifyToken((req.headers.authorization ?? '').replace(/^Bearer /, ''));
  if (!p || !roles.includes(p.role)) return res.status(401).json({ error: 'unauthorised' });
  (req as any).user = p;
  next();
};

/** Invariant 10: a candidate may only read their own records. Admins may read anyone's. */
export function canSee(req: Request, applicantId: string) {
  const u = (req as any).user as Principal;
  return u.role === 'admin' || (u.role === 'candidate' && u.sub === applicantId);
}

export const adminToken = () => issueToken({ sub: 'admin', role: 'admin' });
