import express from 'express';
import session from 'express-session';
import helmet from 'helmet';
import path from 'path';
import { fileURLToPath } from 'url';
import { getConfig } from '../config.js';
import { logger } from '../utils/logger.js';
import { authRouter } from './auth.js';
import { dashboardRouter } from './dashboard.js';
import { boberdooWebhookRouter } from '../webhooks/boberdoo.js';

const cfg = getConfig();

export function buildApp() {
  const app = express();

  app.set('trust proxy', 1); // behind nginx
  app.use(
    helmet({
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", "'unsafe-inline'"], // dashboard uses inline script
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:'],
        },
      },
    }),
  );

  // Webhooks accept raw JSON without session
  app.use(express.json({ limit: '1mb' }));
  app.use(express.urlencoded({ extended: true }));

  app.use('/webhooks/boberdoo', boberdooWebhookRouter);

  // Sessions for dashboard
  app.use(
    session({
      secret: cfg.SESSION_SECRET,
      resave: false,
      saveUninitialized: false,
      cookie: {
        httpOnly: true,
        secure: cfg.NODE_ENV === 'production',
        sameSite: 'lax',
        maxAge: 1000 * 60 * 60 * 8, // 8h
      },
    }),
  );

  app.use('/api/auth', authRouter);
  app.use('/api', dashboardRouter);

  // Health
  app.get('/healthz', (_req, res) => res.json({ ok: true, ts: new Date().toISOString() }));

  // Serve dashboard
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const dashDir = path.resolve(__dirname, '../dashboard');
  app.use(express.static(dashDir));
  app.get('*', (_req, res) => res.sendFile(path.join(dashDir, 'index.html')));

  return app;
}

export function startServer() {
  const app = buildApp();
  return new Promise<void>((resolve) => {
    app.listen(cfg.PORT, () => {
      logger.info({ port: cfg.PORT }, 'HTTP server listening');
      resolve();
    });
  });
}
