import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import ffmpegStatic from 'ffmpeg-static';
import WebSocket from 'ws';
import { processVideoFrame } from '@tabcloud/compute';
import { DEFAULT_VIDEO_PROCESSING, type VideoAssignment, type VideoJoinResult, type VideoRoomCreated, type VideoSnapshot } from '@tabcloud/shared';
import { buildServer, type ServerOptions, type TabCloudServer } from './app.js';
import { LocalObjectStore, MemoryStateStore, type Persistence, type StoredVideoRoom } from './storage/index.js';

const ffmpeg = process.env.FFMPEG_PATH || ffmpegStatic!;
const servers: TabCloudServer[] = [];
const directories: string[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((app) => app.close()));
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

function clip(duration = 0.125): Buffer {
  const result = spawnSync(ffmpeg, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=64x64:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', String(duration),
    '-c:v', 'libx264', '-threads', '1', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
    '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'], { windowsHide: true, maxBuffer: 2_000_000 });
  expect(result.status, result.stderr.toString()).toBe(0); return result.stdout;
}
async function waitFor(predicate: () => Promise<boolean> | boolean, timeout = 10_000) {
  const deadline = Date.now() + timeout;
  while (!await predicate()) { if (Date.now() > deadline) throw new Error('Timed out.'); await new Promise((resolve) => setTimeout(resolve, 20)); }
}
async function persistence(instance = 'app1'): Promise<Persistence> {
  const directory = await mkdtemp(join(tmpdir(), 'tabcloud-objects-')); directories.push(directory);
  return { instance, state: new MemoryStateStore(), objects: new LocalObjectStore(directory) };
}
async function server(options: ServerOptions = {}) {
  const app = await buildServer({ sweepIntervalMs: 1_000_000, heartbeatTimeoutMs: 1_000_000, maxMessagesPerSecond: 10_000, ...options });
  servers.push(app); return app;
}
function stored(store: Persistence): StoredVideoRoom[] {
  return [...(store.state as MemoryStateStore).rooms.values()].map((value) => JSON.parse(value) as StoredVideoRoom);
}

function client(app: TabCloudServer, roomId: string, token: string) {
  const base = `/api/video/rooms/${roomId}`; const headers = { authorization: `Bearer ${token}` };
  const post = (suffix: string, payload: unknown = {}) => app.inject({ method: 'POST', url: base + suffix, headers, payload: payload as object });
  const state = async () => { const response = await app.inject({ url: base + '/state', headers }); expect(response.statusCode, response.body).toBe(200); return response.json<VideoSnapshot>(); };
  return { base, headers, post, state };
}
async function createRoom(app: TabCloudServer) {
  const create = await app.inject({ method: 'POST', url: '/api/video/rooms', payload: {} });
  expect(create.statusCode, create.body).toBe(201);
  const room = create.json<VideoRoomCreated>();
  const joined = await app.inject({ method: 'POST', url: `/api/video/rooms/${room.roomId}/join`, payload: { inviteToken: room.inviteToken, hostToken: room.hostToken, name: 'Host' } });
  expect(joined.statusCode, joined.body).toBe(200);
  const host = joined.json<VideoJoinResult>();
  return { room, host, ...client(app, room.roomId, host.participantToken) };
}
async function prepare(app: TabCloudServer, f: Awaited<ReturnType<typeof createRoom>>) {
  const upload = await app.inject({ method: 'PUT', url: f.base + '/upload', headers: { ...f.headers, 'content-type': 'application/octet-stream' }, payload: clip() });
  expect(upload.statusCode, upload.body).toBe(202);
  await waitFor(async () => (await f.state()).source?.status !== 'preparing');
  expect((await f.state()).source?.status).toBe('ready');
}
async function nextAssignment(f: ReturnType<typeof client>): Promise<VideoAssignment> {
  let assignment: VideoAssignment | null = null;
  await waitFor(async () => { assignment = (await f.post('/task')).json<{ assignment: VideoAssignment | null }>().assignment; return assignment !== null; });
  return assignment!;
}
/** Process every frame of the current job as the given client. */
async function processAll(app: TabCloudServer, f: ReturnType<typeof client>) {
  expect((await f.post('/consent', { enabled: true })).statusCode).toBe(200);
  for (;;) {
    await waitFor(async () => { const job = (await f.state()).job!; return job.phase === 'processing' || job.status !== 'rendering'; });
    if ((await f.state()).job?.status !== 'rendering') break;
    const assignment = await nextAssignment(f);
    const source = await app.inject({ url: `${f.base}/source/${assignment.task.jobId}/${assignment.task.frameIndex}.rgba?${new URLSearchParams({ taskId: assignment.task.taskId, attemptId: assignment.attemptId })}`, headers: f.headers });
    expect(source.statusCode, source.body).toBe(200);
    const output = Buffer.from(processVideoFrame(source.rawPayload, assignment.task));
    const result = await app.inject({ method: 'PUT', url: `${f.base}/result?${new URLSearchParams({ jobId: assignment.task.jobId, taskId: assignment.task.taskId, attemptId: assignment.attemptId, computeMs: '5' })}`,
      headers: { ...f.headers, 'content-type': 'application/octet-stream' }, payload: output });
    expect(result.statusCode, result.body).toBe(200);
  }
  await waitFor(async () => (await f.state()).job?.status !== 'encoding');
}

describe('durable video rooms', () => {
  it('keeps rooms, participants, sources and finished videos across a restart and can process the source again', async () => {
    const store = await persistence();
    const first = await server({ persistence: store, routingPrefix: 'app1' });
    const f = await createRoom(first);
    expect(f.room.roomId).toMatch(/^app1\.[A-Za-z0-9_-]{22}$/);
    await prepare(first, f);
    const started = await f.post('/start', { settings: DEFAULT_VIDEO_PROCESSING }); expect(started.statusCode, started.body).toBe(200);
    await processAll(first, f);
    const finished = await f.state(); expect(finished.job?.status).toBe('completed');
    const original = await first.inject({ url: `${f.base}/video/${finished.job!.id}.mp4`, headers: f.headers });
    expect(original.statusCode).toBe(200);
    await waitFor(async () => { await first.video.flush(); return stored(store)[0]?.job?.archived === true && stored(store)[0]?.source?.archived === true; });

    // Secrets never reach the state store in plain text.
    const record = JSON.stringify(stored(store));
    for (const secret of [f.room.inviteToken, f.room.hostToken, f.host.participantToken]) expect(record).not.toContain(secret);

    await first.close(); servers.splice(servers.indexOf(first), 1);
    const second = await server({ persistence: store, routingPrefix: 'app1' });
    const g = client(second, f.room.roomId, f.host.participantToken);
    const restored = await g.state();
    expect(restored.revision).toBeGreaterThan(finished.revision);
    expect(restored.source).toMatchObject({ id: finished.source!.id, status: 'ready', hasAudio: true });
    expect(restored.job).toMatchObject({ id: finished.job!.id, status: 'completed', completedFrames: finished.job!.completedFrames });
    expect(restored.participants.find((p) => p.id === f.host.participantId)?.completedFrames).toBe(finished.job!.completedFrames);
    const video = await second.inject({ url: `${g.base}/video/${finished.job!.id}.mp4`, headers: g.headers });
    expect(video.statusCode).toBe(200); expect(video.rawPayload.equals(original.rawPayload)).toBe(true);
    const preview = await second.inject({ url: `${g.base}/source-preview/${finished.source!.id}.png`, headers: g.headers });
    expect(preview.statusCode).toBe(200); expect(preview.rawPayload.subarray(1, 4).toString()).toBe('PNG');
    // The invite link keeps working and the archived source is downloaded again for a new job.
    const peer = await second.inject({ method: 'POST', url: `${g.base}/join`, payload: { inviteToken: f.room.inviteToken, name: 'Peer' } });
    expect(peer.statusCode, peer.body).toBe(200);
    expect((await second.inject({ method: 'POST', url: `${g.base}/join`, payload: { inviteToken: 'x'.repeat(43), name: 'Bad' } })).statusCode).toBe(403);
    const again = await g.post('/start', { settings: { ...DEFAULT_VIDEO_PROCESSING, sharpen: 60 } });
    expect(again.statusCode, again.body).toBe(200);
    await processAll(second, g);
    const rerun = await g.state(); expect(rerun.job?.status).toBe('completed'); expect(rerun.job?.id).not.toBe(finished.job!.id);
    // The replaced job's archive is removed.
    await waitFor(async () => !(await readdir(join((store.objects as unknown as { root: string }).root, 'rooms', f.room.roomId, 'jobs')).catch((): string[] => [])).includes(finished.job!.id));
  }, 30_000);

  it('reports jobs interrupted by a restart and drops sources that were never archived', async () => {
    const store = await persistence();
    const first = await server({ persistence: store });
    const f = await createRoom(first);
    await prepare(first, f);
    expect((await f.post('/start', { settings: DEFAULT_VIDEO_PROCESSING })).statusCode).toBe(200);
    await first.close(); servers.splice(servers.indexOf(first), 1);
    const [record] = stored(store);
    expect(record!.job!.public.status).toBe('failed');

    // A crash leaves the job "rendering" and possibly an unarchived source.
    const crashed: StoredVideoRoom = { ...record!, source: { ...record!.source!, archived: false }, job: { ...record!.job!, public: { ...record!.job!.public, status: 'rendering', failureReason: null } } };
    await store.state.save(crashed);
    const second = await server({ persistence: store });
    const snapshot = await client(second, f.room.roomId, f.host.participantToken).state();
    expect(snapshot.job).toMatchObject({ status: 'failed' });
    expect(snapshot.job!.failureReason).toContain('다시 시작');
    expect(snapshot.source).toMatchObject({ status: 'failed' });
    expect((await client(second, f.room.roomId, f.host.participantToken).post('/start', { settings: DEFAULT_VIDEO_PROCESSING })).statusCode).toBe(409);
  }, 20_000);

  it('deletes the durable record and archived files when a room expires', async () => {
    const store = await persistence();
    let now = 5_000_000;
    const app = await server({ persistence: store, now: () => now, idleRoomTtlMs: 60_000 });
    const f = await createRoom(app);
    await prepare(app, f);
    await waitFor(async () => { await app.video.flush(); return stored(store)[0]?.source?.archived === true; });
    const root = (store.objects as unknown as { root: string }).root;
    expect(await readdir(join(root, 'rooms'))).toEqual([f.room.roomId]);
    now += 61_000; app.video.sweep();
    await waitFor(async () => { await app.video.flush(); return stored(store).length === 0 && (await readdir(join(root, 'rooms'))).length === 0; });
  }, 20_000);
});

describe('video change notifications', () => {
  it('pushes room changes to authenticated WebSocket subscribers and rejects bad credentials', async () => {
    const app = await server();
    await app.listen({ port: 0, host: '127.0.0.1' });
    const origin = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    const f = await createRoom(app);
    const url = `${origin.replace('http', 'ws')}/api/video/rooms/${f.room.roomId}/events`;
    const open = (token: string) => new Promise<{ socket: WebSocket; messages: string[]; closed: Promise<number> }>((resolve, reject) => {
      const socket = new WebSocket(url, { origin }); const messages: string[] = [];
      const closed = new Promise<number>((done) => socket.on('close', (code) => done(code)));
      socket.on('message', (data) => messages.push(data.toString()));
      socket.on('open', () => { socket.send(JSON.stringify({ type: 'auth', token })); resolve({ socket, messages, closed }); });
      socket.on('error', reject);
    });
    const subscriber = await open(f.host.participantToken);
    await waitFor(() => subscriber.messages.includes('{"type":"ready"}'));
    const joined = await app.inject({ method: 'POST', url: `${f.base}/join`, payload: { inviteToken: f.room.inviteToken, name: 'Peer' } });
    expect(joined.statusCode).toBe(200);
    await waitFor(() => subscriber.messages.includes('{"type":"changed"}'));
    subscriber.socket.send('{"type":"ping"}');
    await waitFor(() => subscriber.messages.includes('{"type":"pong"}'));
    subscriber.socket.close();

    const intruder = await open('y'.repeat(43));
    expect(await intruder.closed).toBe(4401);
    const foreign = await new Promise<number>((resolve) => {
      const socket = new WebSocket(url, { origin: 'https://evil.example' });
      socket.on('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0));
      socket.on('error', () => {});
    });
    expect(foreign).toBe(403);
  });
});

describe('operations endpoints', () => {
  it('serves readiness and token-protected Prometheus metrics', async () => {
    const store = await persistence();
    const app = await server({ persistence: store, metrics: { enabled: true, token: 'scrape-secret' } });
    expect((await app.inject({ url: '/readyz' })).json()).toEqual({ status: 'ready', storage: 'memory+local' });
    await createRoom(app);
    expect((await app.inject({ url: '/metrics' })).statusCode).toBe(401);
    const metrics = await app.inject({ url: '/metrics', headers: { authorization: 'Bearer scrape-secret' } });
    expect(metrics.statusCode).toBe(200);
    expect(metrics.body).toContain('tabcloud_video_rooms{server="app1"} 1');
    expect(metrics.body).toContain('tabcloud_http_request_duration_seconds_bucket');
    expect(metrics.body).toContain('route="/api/video/rooms/:roomId/join"');

    store.state.ping = async () => { throw new Error('redis down'); };
    expect((await app.inject({ url: '/readyz' })).statusCode).toBe(503);
  });

  it('does not expose metrics unless enabled', async () => {
    const app = await server();
    expect((await app.inject({ url: '/metrics' })).statusCode).toBe(404);
    expect((await app.inject({ url: '/readyz' })).json()).toEqual({ status: 'ready', storage: 'memory' });
  });
});
