import { afterAll, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { ObjectNotFoundError, persistenceFromEnv, type Persistence, type StoredVideoRoom } from './index.js';

/**
 * Runs against real services when they are configured, e.g. in CI:
 *   TEST_REDIS_URL=redis://127.0.0.1:6379 TEST_S3_ENDPOINT=http://127.0.0.1:8333 \
 *   TEST_S3_ACCESS_KEY_ID=... TEST_S3_SECRET_ACCESS_KEY=... pnpm test
 */
const configured = Boolean(process.env.TEST_REDIS_URL && process.env.TEST_S3_ENDPOINT);
const opened: Persistence[] = []; const directories: string[] = [];
afterAll(async () => {
  await Promise.all(opened.map(async (p) => { await p.state.close(); await p.objects.close(); }));
  await Promise.all(directories.map((d) => rm(d, { recursive: true, force: true })));
});

async function connect(instance: string): Promise<Persistence> {
  const persistence = await persistenceFromEnv({
    REDIS_URL: process.env.TEST_REDIS_URL, REDIS_PREFIX: `tabcloud-test-${randomBytes(4).toString('hex')}`,
    S3_BUCKET: process.env.TEST_S3_BUCKET ?? 'tabcloud-test', S3_ENDPOINT: process.env.TEST_S3_ENDPOINT, S3_CREATE_BUCKET: '1',
    S3_ACCESS_KEY_ID: process.env.TEST_S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY: process.env.TEST_S3_SECRET_ACCESS_KEY,
    INSTANCE_ID: instance, STORAGE_STARTUP_TIMEOUT_MS: '30000',
  });
  opened.push(persistence!); return persistence!;
}

describe.skipIf(!configured)('Redis and S3 storage', () => {
  it('saves, scopes by instance, expires and deletes room records in Redis', async () => {
    const one = await connect('one'); const two = await connect('two');
    const record = { version: 1, id: `one.${randomBytes(8).toString('hex')}`, instance: 'one', inviteTokenHash: 'a', hostTokenHash: 'b',
      expiresAt: Date.now() + 60_000, lastActiveAt: Date.now(), revision: 3, savedAt: Date.now(), participants: [], source: null, job: null } satisfies StoredVideoRoom;
    await one.state.save(record);
    expect(await one.state.load('one')).toEqual([record]);
    expect(await two.state.load('two')).toEqual([]);
    await one.state.save({ ...record, id: `${record.id}x`, expiresAt: Date.now() + 1_000 });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    // The expired key is dropped from the instance index on the next load.
    expect((await one.state.load('one')).map((room) => room.id)).toEqual([record.id]);
    await one.state.delete(record.id, 'one');
    expect(await one.state.load('one')).toEqual([]);
  });

  it('streams files to and from an S3-compatible bucket and deletes by prefix', async () => {
    const { objects } = await connect('files');
    const directory = await mkdtemp(join(tmpdir(), 'tabcloud-s3-')); directories.push(directory);
    const payload = randomBytes(9 * 1024 * 1024); // larger than one multipart part
    await writeFile(join(directory, 'in.bin'), payload);
    const prefix = `rooms/test-${randomBytes(6).toString('hex')}`;
    await objects.putFile(`${prefix}/sources/a/upload.bin`, join(directory, 'in.bin'));
    await objects.putFile(`${prefix}/jobs/b/video.mp4`, join(directory, 'in.bin'), 'video/mp4');
    await objects.download(`${prefix}/sources/a/upload.bin`, join(directory, 'out.bin'));
    expect((await readFile(join(directory, 'out.bin'))).equals(payload)).toBe(true);
    await expect(objects.getBuffer(`${prefix}/jobs/b/video.mp4`, 1024)).rejects.toThrow('allowed size');
    await objects.deletePrefix(prefix);
    await expect(objects.getStream(`${prefix}/jobs/b/video.mp4`)).rejects.toBeInstanceOf(ObjectNotFoundError);
  }, 60_000);
});
