import nodemailer, { Transporter } from 'nodemailer';
import { getConfig } from '../config.js';
import { childLogger } from './logger.js';

const log = childLogger({ module: 'notifications' });
const cfg = getConfig();

let transporter: Transporter | null = null;

function getTransporter(): Transporter | null {
  if (transporter) return transporter;
  if (!cfg.SMTP_HOST || !cfg.SMTP_PORT) return null;
  transporter = nodemailer.createTransport({
    host: cfg.SMTP_HOST,
    port: cfg.SMTP_PORT,
    secure: cfg.SMTP_SECURE,
    auth: cfg.SMTP_USER && cfg.SMTP_PASS ? { user: cfg.SMTP_USER, pass: cfg.SMTP_PASS } : undefined,
  });
  return transporter;
}

export interface Alert {
  subject: string;
  body: string;
  severity: 'info' | 'warn' | 'critical';
}

export async function sendAlert(alert: Alert): Promise<void> {
  await Promise.allSettled([sendEmailAlert(alert), sendSlackAlert(alert)]);
}

async function sendEmailAlert(alert: Alert): Promise<void> {
  const t = getTransporter();
  if (!t || !cfg.ALERT_EMAIL_RECIPIENTS || !cfg.SMTP_FROM) {
    log.warn('Email alert skipped (SMTP not configured)');
    return;
  }
  try {
    await t.sendMail({
      from: cfg.SMTP_FROM,
      to: cfg.ALERT_EMAIL_RECIPIENTS,
      subject: alert.subject,
      text: alert.body,
    });
    log.info({ subject: alert.subject }, 'Email alert sent');
  } catch (err) {
    log.error({ err, subject: alert.subject }, 'Failed to send email alert');
  }
}

async function sendSlackAlert(alert: Alert): Promise<void> {
  if (!cfg.SLACK_WEBHOOK_URL) return;
  const emoji =
    alert.severity === 'critical' ? ':rotating_light:' : alert.severity === 'warn' ? ':warning:' : ':information_source:';
  try {
    const res = await fetch(cfg.SLACK_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: `${emoji} *${alert.subject}*\n\`\`\`${alert.body}\`\`\``,
      }),
    });
    if (!res.ok) {
      log.error({ status: res.status }, 'Slack alert failed');
    } else {
      log.info({ subject: alert.subject }, 'Slack alert sent');
    }
  } catch (err) {
    log.error({ err }, 'Slack alert error');
  }
}
