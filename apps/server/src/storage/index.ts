import { LocalObjectStore, S3ObjectStore, type ObjectStore } from './object-store.js';
import { RedisStateStore, type StateStore } from './state-store.js';

export * from './object-store.js';
export * from './state-store.js';

/**
 * Optional durable storage. Without it, TabCloud keeps its original single-process
 * behaviour (rooms in memory, files in the OS temp directory).
 */
export interface Persistence {
  /** Owner name for rooms created by this process; also the routing prefix of room IDs when set explicitly. */
  instance: string;
  state: StateStore;
  objects: ObjectStore;
}

const INSTANCE = /^[a-z0-9]{1,16}$/;

/** Room IDs carry the owning instance (`app1.<random>`) so a proxy can route every request of a room to one process. */
export function instanceFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env.INSTANCE_ID?.trim();
  if (!value) return undefined;
  if (!INSTANCE.test(value)) throw new Error('INSTANCE_ID must be 1-16 lowercase letters or digits');
  return value;
}

function flag(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value === '') return fallback;
  if (['1', 'true', 'yes'].includes(value.toLowerCase())) return true;
  if (['0', 'false', 'no'].includes(value.toLowerCase())) return false;
  throw new Error(`Invalid boolean value: ${value}`);
}

export async function persistenceFromEnv(env: NodeJS.ProcessEnv = process.env): Promise<Persistence | undefined> {
  const redisUrl = env.REDIS_URL?.trim();
  const bucket = env.S3_BUCKET?.trim();
  const directory = env.OBJECT_STORE_DIR?.trim();
  if (!redisUrl && !bucket && !directory) return undefined;
  if (!redisUrl) throw new Error('S3_BUCKET/OBJECT_STORE_DIR require REDIS_URL for room state');
  if (!bucket && !directory) throw new Error('REDIS_URL requires S3_BUCKET or OBJECT_STORE_DIR for video files');
  if (bucket && directory) throw new Error('Set only one of S3_BUCKET and OBJECT_STORE_DIR');
  const objects: ObjectStore = bucket
    ? new S3ObjectStore({
      bucket, endpoint: env.S3_ENDPOINT?.trim() || undefined, region: env.S3_REGION?.trim() || undefined,
      accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      forcePathStyle: flag(env.S3_FORCE_PATH_STYLE, Boolean(env.S3_ENDPOINT)), createBucket: flag(env.S3_CREATE_BUCKET, false),
    })
    : new LocalObjectStore(directory!);
  const state = new RedisStateStore(redisUrl, env.REDIS_PREFIX?.trim() || 'tabcloud');
  // Storage services may still be booting next to us (Compose, Kubernetes): retry for a while.
  const deadline = Date.now() + Number(env.STORAGE_STARTUP_TIMEOUT_MS ?? 60_000);
  for (let attempt = 1; ; attempt += 1) {
    try {
      await state.ping();
      await objects.ping();
      break;
    } catch (error) {
      if (Date.now() >= deadline) { await state.close(); await objects.close(); throw error; }
      console.warn(`storage not ready (attempt ${attempt}): ${error instanceof Error ? error.message : String(error)}`);
      await new Promise((resolve) => setTimeout(resolve, Math.min(5_000, 500 * attempt)));
    }
  }
  return { instance: instanceFromEnv(env) ?? 'default', state, objects };
}
