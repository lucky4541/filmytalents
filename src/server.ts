import http from 'http';
import { createApp } from './app';
import { env, isProd } from './config/env';
import { logger } from './lib/logger';
import { pool } from './db';
import { attachRealtime } from './realtime';
import { startJobs, stopJobs } from './jobs';
import { loadStorageConfig } from './lib/storage';
import { runMigrations } from './db/migrate';

const app = createApp();
const server = http.createServer(app);
attachRealtime(server);

// Bring the database up to date before taking requests, so new code never runs against old tables.
runMigrations()
  .then(async () => {
    logger.info('Database is up to date');
    const st = await loadStorageConfig();
    logger.info(`Media storage: ${st.driver === 's3' && st.bucket ? `S3 bucket ${st.bucket}` : 'server disk'} (${st.source === 'admin' ? 'set in admin panel' : 'server settings'})`);
    if (isProd && !(st.driver === 's3' && st.bucket)) logger.warn('Media storage is the server disk: uploads are lost on every deploy. Set S3 or R2 in Admin → Settings → Media storage.');
    startJobs();
    server.listen(env.PORT, () => logger.info(`🎬 FilmyTalents API on http://localhost:${env.PORT} (OTP: ${env.OTP_PROVIDER})`));
  })
  .catch((err) => {
    logger.error({ err }, 'Database update failed. Fix the error above, or run "npm run db:migrate" to see details.');
    process.exit(1);
  });

const shutdown = async () => {
  logger.info('Shutting down…');
  stopJobs();
  server.close();
  await pool.end();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
