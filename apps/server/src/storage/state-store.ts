import { Redis } from 'ioredis';
import type { VideoJobSnapshot, VideoSourceSnapshot } from '@tabcloud/shared';

/**
 * Durable description of one video room. Secrets are stored only as SHA-256
 * hashes, so a leaked state store does not grant access to rooms.
 */
export interface StoredVideoParticipant {
  id: string; tokenHash: string; name: string; role: 'host' | 'participant'; revoked: boolean;
  completedFrames: number; computeMs: number; gpuFrames: number; cpuFrames: number;
}
export interface StoredVideoRoom {
  version: 1;
  id: string;
  instance: string;
  inviteTokenHash: string;
  hostTokenHash: string;
  expiresAt: number;
  lastActiveAt: number;
  revision: number;
  savedAt: number;
  participants: StoredVideoParticipant[];
  /** A source is restorable only after its files reached the object store. */
  source: { public: VideoSourceSnapshot; archived: boolean } | null;
  /** A completed job is restorable only after its MP4 reached the object store. */
  job: { public: VideoJobSnapshot; archived: boolean } | null;
}

export interface StateStore {
  readonly kind: string;
  load(instance: string): Promise<StoredVideoRoom[]>;
  save(room: StoredVideoRoom): Promise<void>;
  delete(roomId: string, instance: string): Promise<void>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

/** Process-local store. Shared between server instances in tests to simulate restarts. */
export class MemoryStateStore implements StateStore {
  readonly kind = 'memory';
  readonly rooms = new Map<string, string>();
  async load(instance: string): Promise<StoredVideoRoom[]> {
    return [...this.rooms.values()].map((value) => JSON.parse(value) as StoredVideoRoom).filter((room) => room.instance === instance);
  }
  async save(room: StoredVideoRoom): Promise<void> { this.rooms.set(room.id, JSON.stringify(room)); }
  async delete(roomId: string): Promise<void> { this.rooms.delete(roomId); }
  async ping(): Promise<void> {}
  async close(): Promise<void> {}
}

export class RedisStateStore implements StateStore {
  readonly kind = 'redis';
  private readonly redis: Redis;
  constructor(url: string, private readonly prefix = 'tabcloud') {
    // ioredis connects in the background and reconnects on its own; commands wait in its offline queue.
    this.redis = new Redis(url, { maxRetriesPerRequest: 3, enableOfflineQueue: true });
    this.redis.on('error', () => { /* reported through failing commands and /readyz */ });
  }
  private roomKey(roomId: string) { return `${this.prefix}:video:room:${roomId}`; }
  private indexKey(instance: string) { return `${this.prefix}:video:instance:${instance}:rooms`; }

  async load(instance: string): Promise<StoredVideoRoom[]> {
    const ids = await this.redis.smembers(this.indexKey(instance));
    if (!ids.length) return [];
    const values = await this.redis.mget(ids.map((roomId) => this.roomKey(roomId)));
    const rooms: StoredVideoRoom[] = []; const stale: string[] = [];
    values.forEach((value, index) => {
      if (!value) { stale.push(ids[index]!); return; }
      try {
        const room = JSON.parse(value) as StoredVideoRoom;
        if (room.version === 1 && room.instance === instance) rooms.push(room); else stale.push(ids[index]!);
      } catch { stale.push(ids[index]!); }
    });
    if (stale.length) await this.redis.srem(this.indexKey(instance), ...stale);
    return rooms;
  }

  async save(room: StoredVideoRoom): Promise<void> {
    // The key expires with the room, so an abandoned record never outlives its TTL.
    await this.redis.multi()
      .set(this.roomKey(room.id), JSON.stringify(room), 'PXAT', Math.max(room.expiresAt, Date.now() + 1000))
      .sadd(this.indexKey(room.instance), room.id)
      .exec();
  }

  async delete(roomId: string, instance: string): Promise<void> {
    await this.redis.multi().del(this.roomKey(roomId)).srem(this.indexKey(instance), roomId).exec();
  }

  async ping(): Promise<void> { await this.redis.ping(); }
  async close(): Promise<void> { await this.redis.quit().catch(() => this.redis.disconnect()); }
}
