import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  S3Client, GetObjectCommand, HeadBucketCommand, CreateBucketCommand, ListObjectsV2Command, DeleteObjectsCommand,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';

/** Keys are server-generated (`rooms/<roomId>/...`); never derived from user file names. */
const KEY = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
function assertKey(key: string): string {
  if (!KEY.test(key) || key.split('/').some((part) => part === '.' || part === '..')) throw new Error(`Invalid object key: ${key}`);
  return key;
}

export interface ObjectStore {
  readonly kind: string;
  putFile(key: string, path: string, contentType?: string): Promise<void>;
  getStream(key: string): Promise<Readable>;
  getBuffer(key: string, maxBytes: number): Promise<Buffer>;
  download(key: string, path: string): Promise<void>;
  deletePrefix(prefix: string): Promise<void>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

export class ObjectNotFoundError extends Error {}

/** A persistent directory (for example a Docker volume). Useful for single-server deployments and tests. */
export class LocalObjectStore implements ObjectStore {
  readonly kind = 'local';
  private readonly root: string;
  constructor(root: string) { this.root = resolve(root); }
  private path(key: string): string {
    const path = resolve(this.root, assertKey(key));
    const child = relative(this.root, path);
    if (!child || child.startsWith('..') || isAbsolute(child)) throw new Error('Object key escapes the store root.');
    return path;
  }
  async putFile(key: string, path: string): Promise<void> {
    const target = this.path(key); await mkdir(dirname(target), { recursive: true });
    const temporary = `${target}.${process.pid}.tmp`;
    await pipeline(createReadStream(path), createWriteStream(temporary));
    await rename(temporary, target);
  }
  async getStream(key: string): Promise<Readable> {
    const path = this.path(key);
    await stat(path).catch(() => { throw new ObjectNotFoundError(key); });
    return createReadStream(path);
  }
  async getBuffer(key: string, maxBytes: number): Promise<Buffer> {
    const path = this.path(key);
    const info = await stat(path).catch(() => { throw new ObjectNotFoundError(key); });
    if (info.size > maxBytes) throw new Error('Object exceeds the allowed size.');
    return readFile(path);
  }
  async download(key: string, path: string): Promise<void> {
    await pipeline(await this.getStream(key), createWriteStream(path, { flags: 'wx' }));
  }
  async deletePrefix(prefix: string): Promise<void> {
    await rm(this.path(prefix.replace(/\/+$/, '')), { recursive: true, force: true });
  }
  async ping(): Promise<void> { await mkdir(this.root, { recursive: true }); }
  async close(): Promise<void> {}
}

export interface S3Options {
  bucket: string; endpoint?: string; region?: string; accessKeyId?: string; secretAccessKey?: string;
  forcePathStyle?: boolean; createBucket?: boolean;
}

/** Any S3-compatible service: AWS S3, MinIO, Cloudflare R2, Backblaze B2 ... */
export class S3ObjectStore implements ObjectStore {
  readonly kind = 's3';
  private readonly client: S3Client;
  constructor(private readonly options: S3Options) {
    this.client = new S3Client({
      region: options.region ?? 'us-east-1',
      ...(options.endpoint ? { endpoint: options.endpoint } : {}),
      forcePathStyle: options.forcePathStyle ?? Boolean(options.endpoint),
      ...(options.accessKeyId && options.secretAccessKey ? { credentials: { accessKeyId: options.accessKeyId, secretAccessKey: options.secretAccessKey } } : {}),
    });
  }
  async putFile(key: string, path: string, contentType = 'application/octet-stream'): Promise<void> {
    // lib-storage switches to multipart uploads for large files and streams from disk.
    await new Upload({ client: this.client, params: { Bucket: this.options.bucket, Key: assertKey(key), Body: createReadStream(path), ContentType: contentType },
      queueSize: 2, partSize: 8 * 1024 * 1024 }).done();
  }
  async getStream(key: string): Promise<Readable> {
    try {
      const result = await this.client.send(new GetObjectCommand({ Bucket: this.options.bucket, Key: assertKey(key) }));
      return result.Body as Readable;
    } catch (error) {
      if (error instanceof Error && ['NoSuchKey', 'NotFound'].includes(error.name)) throw new ObjectNotFoundError(key);
      throw error;
    }
  }
  async getBuffer(key: string, maxBytes: number): Promise<Buffer> {
    const chunks: Buffer[] = []; let bytes = 0;
    for await (const chunk of await this.getStream(key)) {
      const buffer = Buffer.from(chunk as Uint8Array); bytes += buffer.length;
      if (bytes > maxBytes) throw new Error('Object exceeds the allowed size.');
      chunks.push(buffer);
    }
    return Buffer.concat(chunks, bytes);
  }
  async download(key: string, path: string): Promise<void> {
    await pipeline(await this.getStream(key), createWriteStream(path, { flags: 'wx' }));
  }
  async deletePrefix(prefix: string): Promise<void> {
    const Prefix = `${assertKey(prefix.replace(/\/+$/, ''))}/`;
    let ContinuationToken: string | undefined;
    do {
      const page = await this.client.send(new ListObjectsV2Command({ Bucket: this.options.bucket, Prefix, ContinuationToken }));
      const keys = (page.Contents ?? []).flatMap((entry) => entry.Key ? [{ Key: entry.Key }] : []);
      if (keys.length) await this.client.send(new DeleteObjectsCommand({ Bucket: this.options.bucket, Delete: { Objects: keys, Quiet: true } }));
      ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (ContinuationToken);
  }
  async ping(): Promise<void> {
    try { await this.client.send(new HeadBucketCommand({ Bucket: this.options.bucket })); }
    catch (error) {
      if (!this.options.createBucket) throw error;
      await this.client.send(new CreateBucketCommand({ Bucket: this.options.bucket }));
    }
  }
  async close(): Promise<void> { this.client.destroy(); }
}
