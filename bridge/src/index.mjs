import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { WhaleBridge } from './bridge.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

const { cfg, cfgPath, exists } = loadConfig({ rootDir: ROOT });
if (!exists) {
  console.error(`Config file not found: ${cfgPath} (copy config.example.json to config.json first)`);
  process.exit(1);
}

const bridge = new WhaleBridge(cfg);

process.on('uncaughtException', (err) => {
  bridge.logger.error(`uncaughtException: ${err?.stack || err}`);
});
process.on('unhandledRejection', (err) => {
  bridge.logger.error(`unhandledRejection: ${err?.stack || err}`);
});

let shuttingDown = false;
async function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  bridge.logger.info(`received ${sig}, shutting down...`);
  await bridge.stop();
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

await bridge.start();
