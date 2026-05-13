import bcrypt from 'bcrypt';
import { Request, Response, NextFunction, Router } from 'express';
import { pool } from '../db/pool.js';
import { audit } from '../db/audit.js';

declare module 'express-session' {
  interface SessionData {
    userId?: number;
    username?: string;
    role?: string;
  }
}

export const authRouter = Router();

authRouter.post('/login', async (req: Request, res: Response) => {
  const { username, password } = req.body ?? {};
  if (typeof username !== 'string' || typeof password !== 'string') {
    return res.status(400).json({ error: 'username and password required' });
  }
  const { rows } = await pool.query<{ id: number; password_hash: string; role: string; is_active: boolean }>(
    `SELECT id, password_hash, role, is_active FROM users WHERE username = $1`,
    [username],
  );
  const user = rows[0];
  if (!user || !user.is_active) {
    await audit({ category: 'auth', level: 'warn', action: 'login', result: 'failure', actor: username, message: 'unknown or inactive user' });
    return res.status(401).json({ error: 'invalid credentials' });
  }
  const ok = await bcrypt.compare(password, user.password_hash);
  if (!ok) {
    await audit({ category: 'auth', level: 'warn', action: 'login', result: 'failure', actor: username, message: 'bad password' });
    return res.status(401).json({ error: 'invalid credentials' });
  }
  req.session.userId = user.id;
  req.session.username = username;
  req.session.role = user.role;
  await pool.query(`UPDATE users SET last_login_at = NOW() WHERE id = $1`, [user.id]);
  await audit({ category: 'auth', action: 'login', result: 'success', actor: username });
  res.json({ ok: true, username, role: user.role });
});

authRouter.post('/logout', (req: Request, res: Response) => {
  req.session.destroy(() => {
    res.json({ ok: true });
  });
});

authRouter.get('/me', (req: Request, res: Response) => {
  if (!req.session.userId) return res.status(401).json({ authenticated: false });
  res.json({
    authenticated: true,
    username: req.session.username,
    role: req.session.role,
  });
});

export function requireAuth(req: Request, res: Response, next: NextFunction) {
  if (!req.session.userId) return res.status(401).json({ error: 'unauthorized' });
  next();
}

export function requireAdmin(req: Request, res: Response, next: NextFunction) {
  if (!req.session.userId) return res.status(401).json({ error: 'unauthorized' });
  if (req.session.role !== 'admin') return res.status(403).json({ error: 'admin required' });
  next();
}
