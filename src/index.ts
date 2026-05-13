import { logger } from './utils/logger.js';
import { startServer } from './api/server.js';
import { startPoller, stopPoller } from './jobs/poller.js';
import { shutdownDb } from './db/pool.js';
import { shutdownBrowser } from './core/sync-executor.js';
import { audit } from './db/audit.js';

async function main() {
  logger.info('Starting ConvertIQ Sync');

  await startServer();
  startPoller();

  await audit({
    category: 'system',
    action: 'startup',
    result: 'success',
    message: 'ConvertIQ Sync started',
  });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutting down');
    stopPoller();
    await shutdownBrowser();
    await shutdownDb();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.fatal({ err }, 'Fatal startup error');
  process.exit(1);
});
