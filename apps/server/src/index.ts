import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildServer } from './app.js';
import { configFromEnv } from './config.js';
import { instanceFromEnv, persistenceFromEnv } from './storage/index.js';

function trustProxyFromEnv(value: string | undefined): boolean | number | string {
  if (!value) return false;
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (/^\d+$/.test(value)) return Number(value);
  return value; // comma-separated addresses or CIDR ranges
}

async function main(): Promise<void> {
  const rootCandidate = resolve(process.cwd(), 'apps/web/dist');
  const workspaceCandidate = resolve(process.cwd(), '../web/dist');
  const staticDir = process.env.STATIC_DIR
    ? resolve(process.env.STATIC_DIR)
    : existsSync(rootCandidate) ? rootCandidate : existsSync(workspaceCandidate) ? workspaceCandidate : undefined;
  const port = Number(process.env.PORT ?? 3001);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('PORT must be an integer between 1 and 65535');
  const metricsToken = process.env.METRICS_TOKEN?.trim() || undefined;
  const app = await buildServer({
    ...configFromEnv(),
    staticDir,
    logger: true,
    persistence: await persistenceFromEnv(),
    routingPrefix: instanceFromEnv(),
    metrics: { enabled: process.env.METRICS_ENABLED === '1' || Boolean(metricsToken), token: metricsToken },
    trustProxy: trustProxyFromEnv(process.env.TRUST_PROXY?.trim()),
  });
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
    if (stopping) return;
    stopping = true;
    app.log.info({ signal }, 'shutting down');
    // Saving rooms and finishing archive uploads may take a while; never hang forever.
    const deadline = setTimeout(() => { app.log.error('shutdown timed out'); process.exit(1); }, Number(process.env.SHUTDOWN_TIMEOUT_MS ?? 30_000));
    deadline.unref();
    app.close().then(() => process.exit(0), (error: unknown) => { app.log.error(error); process.exit(1); });
  });
  await app.listen({ port, host: process.env.HOST ?? '0.0.0.0' });
}

main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
