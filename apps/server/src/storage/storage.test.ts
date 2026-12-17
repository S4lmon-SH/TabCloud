import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { instanceFromEnv, LocalObjectStore, ObjectNotFoundError, persistenceFromEnv } from './index.js';

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });

describe('storage configuration', () => {
  it('keeps the in-memory mode unless storage is configured and rejects partial setups', async () => {
    expect(await persistenceFromEnv({})).toBeUndefined();
    await expect(persistenceFromEnv({ S3_BUCKET: 'videos' })).rejects.toThrow('REDIS_URL');
    await expect(persistenceFromEnv({ REDIS_URL: 'redis://127.0.0.1:1' })).rejects.toThrow('S3_BUCKET or OBJECT_STORE_DIR');
    await expect(persistenceFromEnv({ REDIS_URL: 'redis://x', S3_BUCKET: 'a', OBJECT_STORE_DIR: '/tmp/a' })).rejects.toThrow('only one');
    await expect(persistenceFromEnv({ REDIS_URL: 'redis://x', S3_BUCKET: 'a', S3_CREATE_BUCKET: 'maybe' })).rejects.toThrow('Invalid boolean');
  });

  it('accepts only short lowercase instance IDs because they appear in room IDs and proxy rules', () => {
    expect(instanceFromEnv({})).toBeUndefined();
    expect(instanceFromEnv({ INSTANCE_ID: 'app2' })).toBe('app2');
    for (const bad of ['App1', 'app.1', 'a'.repeat(17), '../x']) expect(() => instanceFromEnv({ INSTANCE_ID: bad })).toThrow();
  });
});

describe('local object store', () => {
  it('stores files under server-generated keys only', async () => {
    const root = await mkdtemp(join(tmpdir(), 'tabcloud-local-')); directories.push(root);
    const store = new LocalObjectStore(root);
    await writeFile(join(root, 'input'), 'hello');
    await store.putFile('rooms/app1.abc/jobs/j/video.mp4', join(root, 'input'));
    expect((await store.getBuffer('rooms/app1.abc/jobs/j/video.mp4', 10)).toString()).toBe('hello');
    await expect(store.getBuffer('rooms/app1.abc/jobs/j/video.mp4', 2)).rejects.toThrow('allowed size');
    for (const key of ['../escape', 'rooms/../../x', '/abs', 'rooms//x', 'rooms/a b']) await expect(store.putFile(key, join(root, 'input'))).rejects.toThrow();
    await store.deletePrefix('rooms/app1.abc');
    await expect(store.getStream('rooms/app1.abc/jobs/j/video.mp4')).rejects.toBeInstanceOf(ObjectNotFoundError);
  });
});
