import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import {
  VIDEO_ALGORITHM, VIDEO_LIMITS, DEFAULT_VIDEO_OUTPUT, videoProcessingSettingsSchema, videoOutputSettingsSchema, resolveVideoOutput, getVideoFrameWindow,
  type VideoAssignment, type VideoJobSnapshot, type VideoJoinResult,
  type VideoParticipant, type VideoRoomCreated, type VideoProcessingSettings, type VideoOutputSettings, type VideoSnapshot, type VideoSourceSnapshot,
} from '@tabcloud/shared';
import { processVideoPixel } from '@tabcloud/compute';
import type { ServerConfig } from './config.js';
import { MAX_VIDEO_OUTPUT_BYTES, MAX_VIDEO_THUMBNAIL_BYTES, SOURCE_AUDIO_BYTES, VideoFiles, VideoFileError, type VideoPipeline } from './video-files.js';
import type { Persistence, StoredVideoRoom } from './storage/index.js';

const id = () => randomBytes(16).toString('base64url');
const token = () => randomBytes(32).toString('base64url');
/** Secrets are kept only as hashes, in memory and in the durable state store. */
const hashSecret = (secret: string) => createHash('sha256').update(secret).digest('base64url');
function secretMatches(secret: string, hash: string): boolean {
  const actual = Buffer.from(hashSecret(secret)); const expected = Buffer.from(hash);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
const MAX_ALLOCATIONS = 1;
const MAX_DISK_BYTES = 4.5 * 1024 ** 3;
const JOB_DEADLINE_MS = 3 * 60 * 60 * 1000;
const ROOM_TTL_MS = 4 * 60 * 60 * 1000;
/** Restored rooms continue from a revision far above anything a client saw before the restart. */
const RESTORED_REVISION_GAP = 1_000_000_000;
const RESTART_MESSAGE = '서버가 다시 시작되어 작업이 중단됐어요. 같은 원본으로 다시 시작해 주세요.';
const SOURCE_LOST_MESSAGE = '서버가 다시 시작되어 원본을 복구하지 못했어요. 다시 업로드해 주세요.';

export class VideoError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) { super(message); }
}
function fail(status: number, code: string, message: string): never { throw new VideoError(status, code, message); }

/** Hooks for metrics, push notifications and logging. All are optional and must not throw. */
export interface VideoEvents {
  roomChanged?(roomId: string): void;
  frameAccepted?(engine: 'cpu' | 'gpu' | 'mixed', computeMs: number): void;
  frameRejected?(reason: 'invalid_pixels' | 'invalid_result'): void;
  frameReleased?(): void;
  jobFinished?(status: 'completed' | 'failed' | 'cancelled', wallMs: number | null): void;
  error?(error: unknown, context: string): void;
}
export interface VideoCoordinatorOptions {
  persistence?: Persistence;
  /** When set, new room IDs start with `<routingPrefix>.` so a proxy can pin a room to this process. */
  routingPrefix?: string;
  events?: VideoEvents;
}
export interface VideoStats {
  rooms: number; participantsConnected: number; participantsConsented: number;
  jobs: Record<VideoJobSnapshot['status'], number>; sourcesPreparing: number; reservedDiskBytes: number;
}

interface Participant extends VideoParticipant {
  tokenHash: string; lastSeen: number; revoked: boolean; activeAttempt: string | null;
}
interface Frame {
  index: number; owner: string | null; attemptId: string | null; startedAt: number; expiresAt: number;
  rows: number; attempts: number; done: boolean; uploading: boolean;
}
interface Job {
  public: VideoJobSnapshot; source: Source; directory: string; frames: Frame[]; reservedBytes: number;
  uploads: Set<Promise<void>>; controller: AbortController; pipeline: VideoPipeline | null; work: Promise<void> | null;
  eof: boolean; encodeMs: number;
  cleanup: Promise<void> | null;
  /** The completed MP4 is in the object store. */
  archived: boolean; archiving: Promise<void> | null;
}
interface Source {
  public: VideoSourceSnapshot; directory: string; reservedBytes: number; controller: AbortController;
  receiving: Promise<void>; preparation: Promise<void> | null; cleanup: Promise<void> | null;
  /** The original upload, audio and preview are in the object store. */
  archived: boolean; archiving: Promise<void> | null;
}
interface Room {
  id: string; inviteTokenHash: string; hostTokenHash: string; expiresAt: number; lastActiveAt: number;
  participants: Map<string, Participant>; job: Job | null; starting: boolean;
  revision: number; generation: number; source: Source | null; pendingSource: Source | null;
}
export interface VideoAuth { room: Room; participant: Participant }
export interface UploadReservation { auth: VideoAuth; job: Job; frame: Frame; finish: () => void }
export interface Attempt { jobId: string; taskId: string; attemptId: string }
export interface SourceUpload { auth: VideoAuth; source: Source; receivingStarted: boolean; finish: () => void }

export class VideoCoordinator {
  readonly rooms = new Map<string, Room>();
  private readonly allocations = new Set<Job>();
  private readonly sources = new Set<Source>();
  private preparing: Source | null = null;
  private readonly cleanups = new Set<Promise<void>>();
  private uploading = 0;
  private closed = false;
  private readonly persistence: Persistence | undefined;
  private readonly events: VideoEvents;
  private readonly routingPrefix: string | undefined;
  /** Rooms whose durable record must be rewritten (or deleted when the room is gone). */
  private readonly dirty = new Set<string>();
  private flushing: Promise<void> = Promise.resolve();
  private flushTimer: ReturnType<typeof setInterval> | null = null;

  constructor(readonly files: VideoFiles, private readonly config: ServerConfig, private readonly now: () => number, options: VideoCoordinatorOptions = {}) {
    this.persistence = options.persistence;
    this.events = options.events ?? {};
    this.routingPrefix = options.routingPrefix;
    if (this.persistence) {
      this.flushTimer = setInterval(() => { void this.flush(); }, 1000);
      this.flushTimer.unref();
    }
  }

  get persistent(): boolean { return Boolean(this.persistence); }

  /** Record that a room changed: clients are notified and the durable copy is rewritten. */
  private changed(room: Room | string): void {
    const roomId = typeof room === 'string' ? room : room.id;
    if (this.persistence) this.dirty.add(roomId);
    try { this.events.roomChanged?.(roomId); } catch { /* notifications are best effort */ }
  }

  createRoom(): VideoRoomCreated {
    this.sweep();
    if (this.closed || this.rooms.size >= this.config.maxRooms) fail(503, 'ROOM_LIMIT', '잠시 후 새 작업실을 만들어 주세요.');
    const inviteToken = token(); const hostToken = token();
    const room: Room = { id: this.routingPrefix ? `${this.routingPrefix}.${id()}` : id(), inviteTokenHash: hashSecret(inviteToken), hostTokenHash: hashSecret(hostToken),
      expiresAt: this.now() + Math.max(this.config.roomTtlMs, ROOM_TTL_MS),
      lastActiveAt: this.now(), participants: new Map(), job: null, starting: false, revision: 0, generation: 0, source: null, pendingSource: null };
    this.rooms.set(room.id, room);
    this.changed(room);
    return { roomId: room.id, inviteToken, hostToken, expiresAt: room.expiresAt };
  }

  stats(): VideoStats {
    const jobs: VideoStats['jobs'] = { rendering: 0, encoding: 0, completed: 0, failed: 0, cancelled: 0 };
    let participantsConnected = 0; let participantsConsented = 0; let sourcesPreparing = 0;
    for (const room of this.rooms.values()) {
      for (const p of room.participants.values()) { if (p.connected) participantsConnected += 1; if (p.consented) participantsConsented += 1; }
      if (room.job) jobs[room.job.public.status] += 1;
      if (room.pendingSource) sourcesPreparing += 1;
    }
    return { rooms: this.rooms.size, participantsConnected, participantsConsented, jobs, sourcesPreparing, reservedDiskBytes: this.allocatedBytes() };
  }

  private room(roomId: string): Room {
    const room = this.rooms.get(roomId);
    if (!room || room.expiresAt <= this.now()) fail(404, 'ROOM_NOT_FOUND', '작업실이 없거나 만료됐어요.');
    return room;
  }

  join(roomId: string, input: { inviteToken: string; hostToken?: string; name: string }): VideoJoinResult {
    this.sweep();
    const room = this.room(roomId);
    if (!secretMatches(input.inviteToken, room.inviteTokenHash)) fail(403, 'INVALID_INVITE', '초대 링크를 확인해 주세요.');
    if (input.hostToken !== undefined && !secretMatches(input.hostToken, room.hostTokenHash)) fail(403, 'INVALID_HOST', '방장 정보가 올바르지 않아요.');
    const connected = [...room.participants.values()].filter((p) => p.connected);
    if (connected.length >= this.config.maxParticipants || this.connectedCount() >= this.config.maxConnections) fail(503, 'PARTICIPANT_LIMIT', '참여 인원이 가득 찼어요.');
    if (room.participants.size >= this.config.maxParticipantHistory) {
      const old = [...room.participants.values()].find((p) => !p.connected && p.role !== 'host');
      if (old) room.participants.delete(old.id);
      else fail(503, 'PARTICIPANT_LIMIT', '참여 기록 한도에 도달했어요.');
    }
    const participantToken = token();
    const participant: Participant = { id: id(), tokenHash: hashSecret(participantToken), name: input.name, role: input.hostToken ? 'host' : 'participant', connected: true,
      consented: false, completedFrames: 0, computeMs: 0, activeFrame: null, activeAttempt: null, lastSeen: this.now(), revoked: false, gpuFrames: 0, cpuFrames: 0 };
    room.participants.set(participant.id, participant);
    room.lastActiveAt = this.now();
    this.changed(room);
    return { participantId: participant.id, participantToken, snapshot: this.snapshot({ room, participant }) };
  }

  auth(roomId: string, authorization: string | undefined): VideoAuth {
    const room = this.room(roomId);
    const credential = authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
    const tokenHash = credential ? hashSecret(credential) : null;
    const participant = tokenHash && [...room.participants.values()].find((p) => p.tokenHash === tokenHash && !p.revoked);
    if (!participant) fail(401, 'AUTH_REQUIRED', '초대 링크로 다시 참여해 주세요.');
    if (!participant.connected) {
      if ([...room.participants.values()].filter((p) => p.connected).length >= this.config.maxParticipants || this.connectedCount() >= this.config.maxConnections) fail(503, 'PARTICIPANT_LIMIT', '참여 인원이 가득 찼어요.');
      participant.connected = true;
      participant.consented = false;
      this.changed(room);
    }
    participant.lastSeen = this.now();
    room.lastActiveAt = this.now();
    return { room, participant };
  }

  private connectedCount(): number {
    let count = 0;
    for (const room of this.rooms.values()) for (const p of room.participants.values()) if (p.connected) count += 1;
    return count;
  }

  snapshot({ room, participant }: VideoAuth): VideoSnapshot {
    const recentFrames = room.job?.public.frames.slice(-120) ?? [];
    return {
      id: room.id, revision: ++room.revision, expiresAt: room.expiresAt, hostConnected: [...room.participants.values()].some((p) => p.connected && p.role === 'host'),
      selfId: participant.id, role: participant.role,
      participants: [...room.participants.values()].map(({ tokenHash: _tokenHash, lastSeen: _lastSeen, revoked: _revoked, activeAttempt: _activeAttempt, ...visible }) => ({ ...visible })),
      job: room.job ? { ...room.job.public, settings: { ...room.job.public.settings }, output: { ...room.job.public.output }, frames: recentFrames,
        frameOwners: Object.fromEntries(recentFrames.map((index) => [String(index), room.job!.public.frameOwners[String(index)]!])) } : null,
      source: room.pendingSource || room.source ? { ...(room.pendingSource ?? room.source)!.public } : null,
    };
  }

  consent(auth: VideoAuth, enabled: boolean): VideoSnapshot {
    if (!enabled) this.releaseParticipant(auth.room, auth.participant);
    auth.participant.consented = enabled;
    this.changed(auth.room);
    return this.snapshot(auth);
  }

  private requireHost(auth: VideoAuth): void { if (auth.participant.role !== 'host') fail(403, 'HOST_REQUIRED', '방장만 변경할 수 있어요.'); }

  private allocatedBytes(): number {
    return [...this.allocations].reduce((sum, job) => sum + job.reservedBytes, 0) + [...this.sources].reduce((sum, source) => sum + source.reservedBytes, 0);
  }

  async beginUpload(auth: VideoAuth, declaredBytes?: number): Promise<SourceUpload> {
    this.requireHost(auth);
    const room = auth.room;
    if (declaredBytes !== undefined && (!Number.isSafeInteger(declaredBytes) || declaredBytes < 1 || declaredBytes > VIDEO_LIMITS.maxUploadBytes)) fail(413, 'VIDEO_TOO_LARGE', '256 MiB 이하 동영상을 선택해 주세요.');
    if (room.starting || room.pendingSource || room.job && ['rendering', 'encoding'].includes(room.job.public.status)) fail(409, 'JOB_ACTIVE', '현재 작업을 마친 뒤 업로드해 주세요.');
    if (this.preparing || [...this.rooms.values()].some((entry) => entry.starting)
      || [...this.allocations].some((job) => job.public.status !== 'completed')) {
      fail(503, 'PREPARATION_BUSY', '다른 영상 작업과 정리가 끝난 뒤 다시 업로드해 주세요.');
    }
    if (this.allocatedBytes() + VIDEO_LIMITS.maxUploadBytes > MAX_DISK_BYTES) fail(503, 'STORAGE_CAPACITY', '동영상 보관 공간이 부족해요.');
    let resolveReceiving!: () => void;
    const source: Source = { public: { id: id(), status: 'preparing', width: 0, height: 0, frames: 0, fps: 24, durationSeconds: 0, sourceBytes: 0, hasAudio: false, failureReason: null },
      directory: '', reservedBytes: VIDEO_LIMITS.maxUploadBytes, controller: new AbortController(), receiving: new Promise((resolve) => { resolveReceiving = resolve; }), preparation: null, cleanup: null,
      archived: false, archiving: null };
    this.sources.add(source); this.preparing = source; room.pendingSource = source;
    this.changed(room);
    let finished = false;
    const finish = () => { if (!finished) { finished = true; resolveReceiving(); } };
    try {
      source.directory = await this.files.createDirectory(`source-${source.public.id}`);
      if (this.closed || source.controller.signal.aborted || this.rooms.get(room.id) !== room) fail(409, 'UPLOAD_CANCELLED', '동영상 업로드가 취소됐어요.');
      return { auth, source, receivingStarted: false, finish };
    } catch (error) {
      finish(); this.sourceFailed(room, source, error); throw error;
    }
  }

  async receiveUpload(reservation: SourceUpload, stream: Readable): Promise<VideoSnapshot> {
    reservation.receivingStarted = true;
    const { auth, source, finish } = reservation; const room = auth.room;
    try {
      const received = await this.files.receive(source.directory, stream, source.controller.signal);
      finish();
      if (this.closed || source.controller.signal.aborted || room.pendingSource !== source || this.rooms.get(room.id) !== room) fail(409, 'UPLOAD_CANCELLED', '동영상 업로드가 취소됐어요.');
      source.public.sourceBytes = received.bytes;
      source.preparation = (async () => {
        try {
          const metadata = await this.files.prepare(source.directory, received.format, received.bytes, source.controller.signal, (bytes) => {
            if (this.allocatedBytes() - source.reservedBytes + bytes > MAX_DISK_BYTES) fail(503, 'STORAGE_CAPACITY', '프레임을 준비할 저장 공간이 부족해요.');
            source.reservedBytes = bytes;
          });
          if (this.closed || source.controller.signal.aborted || room.pendingSource !== source || this.rooms.get(room.id) !== room) throw new Error('Video preparation cancelled.');
          const priorSource = room.source; const priorJob = room.job;
          source.public = { ...source.public, ...metadata, status: 'ready', failureReason: null };
          room.source = source; room.pendingSource = null; room.job = null;
          this.changed(room);
          this.archiveSource(room, source);
          if (priorJob) { await this.cleanup(priorJob); this.discardObjects(this.jobPrefix(room.id, priorJob.public.id), priorJob.archiving); }
          if (priorSource) { await this.cleanupSource(priorSource); this.discardObjects(this.sourcePrefix(room.id, priorSource.public.id), priorSource.archiving); }
        } catch (error) { this.sourceFailed(room, source, error); }
        // Failed/cancelled preparation keeps the global slot until cleanupSource
        // has closed its processes and removed its files; sourceFailed releases it.
        finally { if (this.preparing === source && source.public.status === 'ready') this.preparing = null; }
      })();
      return this.snapshot(auth);
    } catch (error) {
      this.sourceFailed(room, source, error); throw error;
    } finally { finish(); }
  }

  abortUpload(reservation: SourceUpload, error: unknown): void {
    if (reservation.source.preparation) return;
    // Once pipeline() owns a file descriptor, its finally block must finish the
    // reservation after abort has closed that descriptor, before cleanup deletes it.
    if (!reservation.receivingStarted) reservation.finish();
    this.sourceFailed(reservation.auth.room, reservation.source, error);
  }

  private sourceFailed(room: Room, source: Source, error: unknown): void {
    const alreadyFailed = source.public.status === 'failed';
    source.controller.abort();
    source.public.status = 'failed';
    if (!alreadyFailed) source.public.failureReason = error instanceof VideoError || error instanceof VideoFileError ? error.message : '동영상 준비가 중단됐어요. 파일을 확인하고 다시 업로드해 주세요.';
    if (room.pendingSource === source) {
      room.pendingSource = null;
      if (room.source?.public.status === 'ready') room.source.public.failureReason = source.public.failureReason;
      else room.source = source;
    }
    this.changed(room);
    const pending = this.cleanupSource(source);
    this.cleanups.add(pending);
    void pending.finally(() => { this.cleanups.delete(pending); if (this.preparing === source) this.preparing = null; }).catch(() => {});
  }

  async start(auth: VideoAuth, input: VideoProcessingSettings, requestedOutput: VideoOutputSettings = DEFAULT_VIDEO_OUTPUT): Promise<VideoSnapshot> {
    this.requireHost(auth);
    const settings = videoProcessingSettingsSchema.parse(input);
    const output = videoOutputSettingsSchema.parse(requestedOutput);
    const room = auth.room;
    if (room.starting || room.pendingSource || room.job?.public.status === 'rendering' || room.job?.public.status === 'encoding') fail(409, 'JOB_ACTIVE', '현재 작업을 마친 뒤 시작해 주세요.');
    const source = room.source;
    if (!source || source.public.status !== 'ready') fail(409, 'SOURCE_REQUIRED', '동영상을 먼저 업로드해 주세요.');
    if (this.preparing) fail(503, 'PREPARATION_BUSY', '동영상 준비와 정리가 끝난 뒤 시작해 주세요.');
    const generation = room.generation;
    room.starting = true;
    try {
      if (room.job) {
        const prior = room.job;
        await this.cleanup(prior); room.job = null;
        this.discardObjects(this.jobPrefix(room.id, prior.public.id), prior.archiving);
      }
      // After a restart the source exists only in the object store until a job needs it again.
      if (!source.directory) await this.ensureLocalSource(room, source);
      if (this.closed || this.rooms.get(room.id) !== room) fail(404, 'ROOM_NOT_FOUND', '작업실이 만료됐어요.');
      if (generation !== room.generation) fail(409, 'JOB_CANCELLED', '작업 시작이 취소됐어요.');
      if (this.preparing) fail(503, 'PREPARATION_BUSY', '동영상 준비와 정리가 끝난 뒤 시작해 주세요.');
      const { width, height, fps } = resolveVideoOutput(source.public, output);
      const frames = Math.min(VIDEO_LIMITS.maxFrames, Math.max(1, Math.ceil(source.public.durationSeconds * fps)));
      // Only one byte-bounded source/result window exists on disk. Segment and final MP4
      // overlap during finalization; thumbnails survive window eviction for previews.
      const reservedBytes = (width * height * 7 + 128) * getVideoFrameWindow(width, height)
        + VIDEO_LIMITS.maxFrames * MAX_VIDEO_THUMBNAIL_BYTES + MAX_VIDEO_OUTPUT_BYTES * 2 + VIDEO_LIMITS.maxFrameBytes;
      const allocatedBytes = this.allocatedBytes();
      if ([...this.allocations].filter((job) => job.public.status !== 'completed').length >= MAX_ALLOCATIONS) fail(503, 'RENDER_CAPACITY', '다른 영상 작업과 정리가 끝난 뒤 다시 시작해 주세요.');
      if (allocatedBytes + reservedBytes > MAX_DISK_BYTES) fail(503, 'STORAGE_CAPACITY', '영상 보관 공간이 가득 찼어요. 이전 작업실이 만료된 뒤 다시 시도해 주세요.');
      const jobId = id();
      const job: Job = {
        public: { id: jobId, sourceId: source.public.id, width, height, fps, status: 'rendering', settings, output,
          phase: 'decoding', windowStart: 0, windowEnd: 0, frameCountExact: false,
          totalFrames: frames, completedFrames: 0, frames: [], frameOwners: {}, retries: 0,
          startedAt: this.now(), finishedAt: null, renderMs: null, encodeMs: null, wallMs: null, computeMs: 0, resultBytes: 0, videoBytes: 0, failureReason: null },
        source, directory: '', reservedBytes, frames: [], uploads: new Set(), controller: new AbortController(), pipeline: null, work: null, eof: false, encodeMs: 0, cleanup: null,
        archived: false, archiving: null,
      };
      this.allocations.add(job);
      try { job.directory = await this.files.createDirectory(`job-${jobId}`); }
      catch (error) { this.allocations.delete(job); throw error; }
      if (this.closed || this.rooms.get(room.id) !== room) { await this.cleanup(job); fail(404, 'ROOM_NOT_FOUND', '작업실이 만료됐어요.'); }
      if (generation !== room.generation) { await this.cleanup(job); fail(409, 'JOB_CANCELLED', '작업 시작이 취소됐어요.'); }
      room.job = job;
      for (const p of room.participants.values()) { p.completedFrames = 0; p.computeMs = 0; p.activeFrame = null; p.activeAttempt = null; p.cpuFrames = 0; p.gpuFrames = 0; }
      try {
        job.pipeline = this.files.startPipeline(job.directory, source.directory, source.public, output, job.controller.signal);
        this.advanceWindow(room, job, false);
      } catch (error) {
        this.finish(room, 'failed', error instanceof VideoFileError ? error.message : '동영상 처리를 시작하지 못했어요. 다시 시작해 주세요.');
      }
      this.changed(room);
      return this.snapshot(auth);
    } finally { room.starting = false; }
  }

  cancel(auth: VideoAuth): VideoSnapshot {
    this.requireHost(auth);
    auth.room.generation += 1;
    if (auth.room.pendingSource) this.sourceFailed(auth.room, auth.room.pendingSource, new VideoError(409, 'UPLOAD_CANCELLED', '동영상 준비를 취소했어요.'));
    if (auth.room.job && ['rendering', 'encoding'].includes(auth.room.job.public.status)) this.finish(auth.room, 'cancelled');
    this.changed(auth.room);
    return this.snapshot(auth);
  }

  task(auth: VideoAuth): VideoAssignment | null {
    if (!auth.participant.consented) fail(403, 'CONSENT_REQUIRED', '기기 자원 사용에 동의한 뒤 참여해 주세요.');
    const job = auth.room.job;
    if (!job || job.public.status !== 'rendering' || job.public.phase !== 'processing') return null;
    const existing = job.frames.find((frame) => frame.owner === auth.participant.id && frame.attemptId === auth.participant.activeAttempt && !frame.done);
    if (existing) {
      if (existing.expiresAt <= this.now() || this.now() - existing.startedAt >= this.config.animationMaxAttemptMs) this.release(auth.room, existing);
      else return this.assignment(job, existing);
    }
    const frame = job.frames.find((entry) => !entry.done && !entry.owner && !entry.uploading);
    if (!frame || job.public.status !== 'rendering') return null;
    frame.owner = auth.participant.id; frame.attemptId = id(); frame.startedAt = this.now(); frame.expiresAt = this.now() + Math.min(this.config.leaseMs, this.config.animationMaxAttemptMs);
    frame.rows = 0; frame.attempts += 1;
    auth.participant.activeFrame = frame.index; auth.participant.activeAttempt = frame.attemptId;
    this.changed(auth.room);
    return this.assignment(job, frame);
  }

  private assignment(job: Job, frame: Frame): VideoAssignment {
    return { task: { jobId: job.public.id, taskId: `${job.public.id}:${frame.index}`, frameIndex: frame.index, width: job.public.width, height: job.public.height, settings: job.public.settings, algorithmVersion: VIDEO_ALGORITHM }, attemptId: frame.attemptId!, leaseExpiresAt: frame.expiresAt };
  }

  private active(auth: VideoAuth, attempt: Attempt): { job: Job; frame: Frame } {
    const job = auth.room.job;
    const frame = job?.frames.find((entry) => `${job.public.id}:${entry.index}` === attempt.taskId);
    if (!job || job.public.id !== attempt.jobId || job.public.status !== 'rendering' || !frame || frame.done || frame.owner !== auth.participant.id || frame.attemptId !== attempt.attemptId
      || !auth.participant.consented || !auth.participant.connected || frame.expiresAt <= this.now() || this.now() - frame.startedAt >= this.config.animationMaxAttemptMs) fail(409, 'STALE_ATTEMPT', '다시 배정된 작업이에요.');
    return { job, frame };
  }

  progress(auth: VideoAuth, attempt: Attempt, rows: number): void {
    const { job, frame } = this.active(auth, attempt);
    if (!Number.isInteger(rows) || rows < 0 || rows > job.public.height) fail(400, 'INVALID_PROGRESS', '진행 정보가 올바르지 않아요.');
    // HTTP progress reports can arrive out of order; old rows never renew a lease.
    if (rows > frame.rows) {
      frame.rows = rows;
      // A late progress request must not shorten a lease already extended for a transfer.
      frame.expiresAt = Math.min(Math.max(frame.expiresAt, this.now() + this.config.leaseMs), frame.startedAt + this.config.animationMaxAttemptMs);
    }
  }

  reserveUpload(auth: VideoAuth, attempt: Attempt): UploadReservation {
    const { job, frame } = this.active(auth, attempt);
    if (frame.uploading) fail(409, 'UPLOAD_IN_PROGRESS', '이미 전송 중인 프레임이에요.');
    if (this.uploading >= 2) fail(429, 'UPLOAD_BUSY', '잠시 후 프레임을 다시 전송해 주세요.');
    frame.uploading = true; this.uploading += 1;
    frame.expiresAt = Math.min(this.now() + 90_000, frame.startedAt + this.config.animationMaxAttemptMs);
    let resolve!: () => void;
    const pending = new Promise<void>((done) => { resolve = done; });
    job.uploads.add(pending);
    let done = false;
    return { auth, job, frame, finish: () => {
      if (done) return;
      done = true; frame.uploading = false; this.uploading -= 1; job.uploads.delete(pending); resolve();
    } };
  }

  reserveSourceRead(auth: VideoAuth, attempt: Attempt): { finish: () => void } {
    const { job, frame } = this.active(auth, attempt);
    if (this.uploading >= 2) fail(429, 'TRANSFER_BUSY', '잠시 후 프레임을 다시 가져와 주세요.');
    this.uploading += 1;
    frame.expiresAt = Math.min(this.now() + 60_000, frame.startedAt + this.config.animationMaxAttemptMs);
    let resolve!: () => void;
    const pending = new Promise<void>((done) => { resolve = done; });
    job.uploads.add(pending);
    let done = false;
    return { finish: () => {
      if (done) return;
      done = true; this.uploading -= 1; job.uploads.delete(pending); resolve();
    } };
  }

  async result(reservation: UploadReservation, attempt: Attempt, pixels: Buffer, computeMs: number, engine: 'cpu' | 'gpu' | 'mixed' = 'cpu'): Promise<void> {
    const { auth, job, frame } = reservation;
    this.active(auth, attempt);
    const { width, height } = job.public;
    if (pixels.length !== width * height * 4 || !Number.isFinite(computeMs) || computeMs < 0 || computeMs > this.config.animationMaxAttemptMs) {
      this.events.frameRejected?.('invalid_result');
      this.release(auth.room, frame); fail(400, 'INVALID_RESULT', '프레임 크기 또는 계산 시간이 올바르지 않아요.');
    }
    const input = await this.files.sourceFrame(job.directory, frame.index, width, height);
    this.active(auth, attempt);
    const task = this.assignment(job, frame).task;
    for (let sample = 0; sample < 8; sample += 1) {
      const offset = randomInt(width * height);
      const expected = processVideoPixel(input, task, offset % width, Math.floor(offset / width));
      if (expected.some((value, channel) => value !== pixels[offset * 4 + channel])) {
        this.events.frameRejected?.('invalid_pixels');
        this.release(auth.room, frame); fail(422, 'INVALID_PIXELS', '계산 결과를 확인하지 못해 다시 배정했어요.');
      }
    }
    const prepared = await this.files.prepareFrame(job.directory, frame.index, attempt.attemptId, width, height, pixels);
    try {
      this.active(auth, attempt);
      await prepared.commit();
      // Cancellation, consent withdrawal and lease expiry may happen during disk I/O.
      this.active(auth, attempt);
      frame.done = true; frame.owner = null; frame.attemptId = null;
      auth.participant.activeFrame = null; auth.participant.activeAttempt = null;
      auth.participant.completedFrames += 1; auth.participant.computeMs += computeMs;
      // Engine contributions are client-reported; pixel validation does not prove hardware identity.
      if (engine !== 'gpu') auth.participant.cpuFrames += 1;
      if (engine !== 'cpu') auth.participant.gpuFrames += 1;
      job.public.completedFrames += 1; job.public.frames.push(frame.index); job.public.frames.sort((a, b) => a - b);
      job.public.frameOwners[String(frame.index)] = auth.participant.id;
      job.public.computeMs += computeMs; job.public.resultBytes += pixels.length;
      this.events.frameAccepted?.(engine, computeMs);
      this.changed(auth.room);
      if (job.frames.every((entry) => entry.done)) this.advanceWindow(auth.room, job, true);
    } finally { await prepared.discard(); }
  }

  taskError(auth: VideoAuth, attempt: Attempt): void { this.release(auth.room, this.active(auth, attempt).frame); }

  leave(auth: VideoAuth): void {
    this.releaseParticipant(auth.room, auth.participant);
    auth.participant.consented = false; auth.participant.connected = false; auth.participant.revoked = true;
    this.changed(auth.room);
  }

  private releaseParticipant(room: Room, participant: Participant): void {
    const frame = room.job?.frames.find((entry) => entry.owner === participant.id && !entry.done);
    if (frame) this.release(room, frame);
    participant.activeFrame = null; participant.activeAttempt = null;
  }

  private release(room: Room, frame: Frame): void {
    if (!frame.owner || frame.done) return;
    const owner = room.participants.get(frame.owner);
    if (owner?.activeAttempt === frame.attemptId) { owner.activeFrame = null; owner.activeAttempt = null; }
    frame.owner = null; frame.attemptId = null;
    const job = room.job!;
    job.public.retries += 1;
    this.events.frameReleased?.();
    this.changed(room);
    if (frame.attempts > this.config.maxRetries && job.public.status === 'rendering') this.finish(room, 'failed', '반복해서 중단된 프레임이 있어요. 다시 시작해 주세요.');
  }

  private clearConsent(room: Room): void {
    for (const p of room.participants.values()) { p.consented = false; p.activeFrame = null; p.activeAttempt = null; }
  }

  private finish(room: Room, status: 'cancelled' | 'failed', reason: string | null = null): void {
    const job = room.job!;
    job.public.status = status; job.public.failureReason = reason;
    job.public.finishedAt = this.now(); job.public.wallMs = this.now() - job.public.startedAt;
    this.clearConsent(room);
    for (const frame of job.frames) { frame.owner = null; frame.attemptId = null; }
    this.events.jobFinished?.(status, job.public.wallMs);
    this.changed(room);
    this.scheduleCleanup(job);
  }

  private advanceWindow(room: Room, job: Job, encodePrevious: boolean): void {
    if (job.work || job.public.status !== 'rendering') return;
    job.public.phase = encodePrevious ? 'encoding-segment' : 'decoding';
    this.changed(room);
    const current =() => room.job === job && !job.controller.signal.aborted && !this.closed
      && ['rendering', 'encoding'].includes(job.public.status);
    const finalize = async () => {
      job.public.totalFrames = job.public.completedFrames;
      job.public.frameCountExact = true;
      if (!job.public.totalFrames) throw new VideoFileError(422, 'INVALID_VIDEO', '처리할 영상 프레임이 없어요.');
      job.public.status = 'encoding'; job.public.phase = 'finalizing';
      job.public.renderMs = this.now() - job.public.startedAt - job.encodeMs;
      this.clearConsent(room);
      const started = this.now();
      await job.pipeline!.finalize(job.public.totalFrames);
      if (!current()) return;
      const bytes = (await stat(join(job.directory, 'video.mp4'))).size;
      if (!current()) return;
      await job.pipeline!.close();
      if (!current()) return;
      // Finalization removed source/result windows and intermediate segments. Keep
      // capacity only for the retained MP4, bounded thumbnails and file overhead.
      job.reservedBytes = bytes + job.public.totalFrames * MAX_VIDEO_THUMBNAIL_BYTES + 65_536;
      job.encodeMs += this.now() - started;
      job.public.videoBytes = bytes; job.public.status = 'completed'; job.public.finishedAt = this.now();
      job.public.encodeMs = job.encodeMs; job.public.wallMs = this.now() - job.public.startedAt;
      this.events.jobFinished?.('completed', job.public.wallMs);
      this.changed(room);
      this.archiveJob(room, job);
    };
    job.work = (async () => {
      try {
        if (encodePrevious) {
          await Promise.all([...job.uploads]);
          if (!current()) return;
          const started = this.now();
          await job.pipeline!.encodeWindow(job.public.windowStart, job.public.windowEnd);
          if (!current()) return;
          job.encodeMs += this.now() - started;
          if (job.eof) { await finalize(); return; }
        }
        job.public.phase = 'decoding';
        const window = await job.pipeline!.readWindow(job.public.windowEnd);
        if (!current()) return;
        if (!Number.isInteger(window.start) || window.start !== job.public.windowEnd || !Number.isInteger(window.end)
          || window.end < window.start || window.end - window.start > getVideoFrameWindow(job.public.width, job.public.height) || window.end > VIDEO_LIMITS.maxFrames
          || window.end === window.start && !window.eof) throw new Error('Invalid video frame window.');
        job.eof = window.eof;
        job.public.windowStart = window.start; job.public.windowEnd = window.end;
        job.public.frameCountExact = window.eof;
        job.public.totalFrames = window.eof ? window.end : Math.max(job.public.totalFrames, window.end);
        job.frames = Array.from({ length: window.end - window.start }, (_, offset) => ({ index: window.start + offset,
          owner: null, attemptId: null, startedAt: 0, expiresAt: 0, rows: 0, attempts: 0, done: false, uploading: false }));
        if (!job.frames.length) { await finalize(); return; }
        job.public.phase = 'processing';
        // Waiting participants can request the new frames immediately.
        this.changed(room);
      } catch (error) {
        if (current()) {
          // Operators need the real cause (FFmpeg output, disk errors); users get a short message.
          this.events.error?.(error, 'video pipeline');
          this.finish(room, 'failed', error instanceof VideoFileError ? error.message : '영상을 준비하거나 저장하지 못했어요. 다시 시작해 주세요.');
        }
      } finally { job.work = null; }
    })();
  }

  preview(auth: VideoAuth, jobId: string, frameIndex: number) {
    const job = auth.room.job;
    if (!job || job.public.id !== jobId || !Number.isInteger(frameIndex) || !job.public.frames.includes(frameIndex) || !['rendering', 'encoding', 'completed'].includes(job.public.status)) fail(404, 'FRAME_NOT_FOUND', '아직 완성되지 않은 프레임이에요.');
    return this.files.preview(job.directory, frameIndex, job.public.width, job.public.height);
  }

  async sourceFrame(auth: VideoAuth, attempt: Attempt, frameIndex: number): Promise<Buffer> {
    const { job, frame } = this.active(auth, attempt);
    if (frame.index !== frameIndex) fail(409, 'STALE_ATTEMPT', '배정된 프레임만 가져올 수 있어요.');
    const input = await this.files.sourceFrame(job.directory, frameIndex, job.public.width, job.public.height);
    this.active(auth, attempt);
    return input;
  }

  async sourcePreview(auth: VideoAuth, sourceId: string): Promise<Buffer> {
    this.requireHost(auth);
    const source = auth.room.source;
    if (!source || source.public.id !== sourceId || source.public.status !== 'ready') fail(404, 'SOURCE_NOT_READY', '아직 원본 준비가 끝나지 않았어요.');
    if (source.directory) return this.files.sourcePreview(source.directory);
    if (this.persistence && source.archived) return this.persistence.objects.getBuffer(`${this.sourcePrefix(auth.room.id, source.public.id)}/preview.png`, MAX_VIDEO_THUMBNAIL_BYTES);
    return fail(404, 'SOURCE_NOT_READY', '원본 미리보기를 찾을 수 없어요.');
  }

  async video(auth: VideoAuth, jobId: string): Promise<Readable> {
    const job = auth.room.job;
    if (!job || job.public.id !== jobId || job.public.status !== 'completed') fail(404, 'VIDEO_NOT_READY', '아직 영상이 완성되지 않았어요.');
    if (job.directory) return this.files.video(job.directory);
    // Restored after a restart: stream the archived MP4 from the object store.
    if (this.persistence && job.archived) return this.persistence.objects.getStream(`${this.jobPrefix(auth.room.id, job.public.id)}/video.mp4`);
    return fail(404, 'VIDEO_NOT_READY', '완성 영상을 찾을 수 없어요.');
  }

  sweep(): void {
    for (const room of this.rooms.values()) {
      if (room.expiresAt <= this.now() || this.now() - room.lastActiveAt >= this.config.idleRoomTtlMs) {
        this.rooms.delete(room.id);
        if (room.job) { if (['rendering', 'encoding'].includes(room.job.public.status)) this.finish(room, 'cancelled'); else this.scheduleCleanup(room.job); }
        if (room.pendingSource) this.sourceFailed(room, room.pendingSource, new Error('Room expired.'));
        if (room.source) this.scheduleSourceCleanup(room.source);
        // The durable record and every archived file of the room go with it.
        this.changed(room.id);
        this.discardObjects(`rooms/${room.id}`, Promise.all([room.source?.archiving, room.job?.archiving]));
        continue;
      }
      for (const participant of room.participants.values()) if (participant.connected && this.now() - participant.lastSeen >= this.config.heartbeatTimeoutMs) {
        this.releaseParticipant(room, participant); participant.connected = false; participant.consented = false;
        this.changed(room);
      }
      const job = room.job;
      if (!job || !['rendering', 'encoding'].includes(job.public.status)) continue;
      if (this.now() - job.public.startedAt >= JOB_DEADLINE_MS) { this.finish(room, 'failed', '작업 시간이 3시간을 넘었어요. 더 가벼운 설정으로 다시 시작해 주세요.'); continue; }
      for (const frame of job.frames) if (frame.owner && (frame.expiresAt <= this.now() || this.now() - frame.startedAt >= this.config.animationMaxAttemptMs)) this.release(room, frame);
    }
  }

  private scheduleCleanup(job: Job): void {
    const pending = this.cleanup(job);
    this.cleanups.add(pending);
    void pending.finally(() => this.cleanups.delete(pending)).catch(() => { /* close retries removing the private root */ });
  }

  private cleanup(job: Job): Promise<void> {
    if (!job.cleanup) job.cleanup = (async () => {
      job.controller.abort(); job.pipeline?.stop();
      // An upload to the object store still reads the local MP4.
      await job.archiving?.catch(() => {});
      await Promise.all([...job.uploads]);
      if (job.work) await job.work;
      if (job.pipeline) await job.pipeline.close();
      if (job.directory) await this.files.removeDirectory(job.directory);
      this.allocations.delete(job);
    })();
    return job.cleanup;
  }

  private scheduleSourceCleanup(source: Source): void {
    const pending = this.cleanupSource(source);
    this.cleanups.add(pending);
    void pending.finally(() => this.cleanups.delete(pending)).catch(() => {});
  }

  private cleanupSource(source: Source): Promise<void> {
    if (!source.cleanup) source.cleanup = (async () => {
      source.controller.abort();
      await source.receiving;
      if (source.preparation) await source.preparation;
      await source.archiving?.catch(() => {});
      // A retained source is also an input to active output encoding and sample checks.
      await Promise.all([...this.allocations].filter((job) => job.source === source).map((job) => this.cleanup(job)));
      if (source.directory) { await this.files.removeDirectory(source.directory); source.directory = ''; }
      this.sources.delete(source);
    })();
    return source.cleanup;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const room of this.rooms.values()) if (room.pendingSource) this.sourceFailed(room, room.pendingSource, new Error('Server stopped.'));
    // With durable storage the room survives the restart, so tell its users what happened to the job.
    for (const room of this.rooms.values()) if (room.job && ['rendering', 'encoding'].includes(room.job.public.status)) {
      if (this.persistence) this.finish(room, 'failed', RESTART_MESSAGE); else this.finish(room, 'cancelled');
    }
    // Cleanup waits for archives that are still uploading, so their records can be saved as archived.
    await Promise.all([...this.allocations].map((job) => this.cleanup(job)));
    await Promise.all([...this.sources].map((source) => this.cleanupSource(source)));
    await Promise.all(this.cleanups);
    if (this.flushTimer) clearInterval(this.flushTimer);
    if (this.persistence) { for (const roomId of this.rooms.keys()) this.dirty.add(roomId); await this.flush(); }
    this.rooms.clear();
    await this.files.close();
  }

  // ---------------------------------------------------------------- durable storage

  private sourcePrefix(roomId: string, sourceId: string) { return `rooms/${roomId}/sources/${sourceId}`; }
  private jobPrefix(roomId: string, jobId: string) { return `rooms/${roomId}/jobs/${jobId}`; }

  private archiveSource(room: Room, source: Source): void {
    const persistence = this.persistence;
    if (!persistence || source.archiving) return;
    const prefix = this.sourcePrefix(room.id, source.public.id); const directory = source.directory;
    source.archiving = (async () => {
      try {
        await persistence.objects.putFile(`${prefix}/upload.bin`, join(directory, 'upload.bin'));
        await persistence.objects.putFile(`${prefix}/preview.png`, join(directory, 'preview.png'), 'image/png');
        if (source.public.hasAudio) await persistence.objects.putFile(`${prefix}/audio.m4a`, join(directory, 'audio.m4a'), 'audio/mp4');
        source.archived = true;
        this.changed(room);
      } catch (error) { this.events.error?.(error, 'archive source'); }
    })();
  }

  private archiveJob(room: Room, job: Job): void {
    const persistence = this.persistence;
    if (!persistence || job.archiving) return;
    const key = `${this.jobPrefix(room.id, job.public.id)}/video.mp4`; const path = join(job.directory, 'video.mp4');
    job.archiving = (async () => {
      try {
        await persistence.objects.putFile(key, path, 'video/mp4');
        job.archived = true;
        this.changed(room);
      } catch (error) { this.events.error?.(error, 'archive video'); }
    })();
  }

  /** Delete archived files after any upload of them has settled, so nothing is re-created afterwards. */
  private discardObjects(prefix: string, after?: Promise<unknown> | null): void {
    const persistence = this.persistence;
    if (!persistence) return;
    const pending = (async () => {
      await after?.catch(() => {});
      await persistence.objects.deletePrefix(prefix);
    })().catch((error: unknown) => { this.events.error?.(error, 'delete archived files'); });
    this.cleanups.add(pending);
    void pending.finally(() => this.cleanups.delete(pending));
  }

  private async ensureLocalSource(room: Room, source: Source): Promise<void> {
    const persistence = this.persistence;
    if (!persistence || !source.archived) fail(409, 'SOURCE_REQUIRED', '동영상을 다시 업로드해 주세요.');
    const bytes = source.public.sourceBytes + SOURCE_AUDIO_BYTES + MAX_VIDEO_THUMBNAIL_BYTES;
    if (this.allocatedBytes() + bytes > MAX_DISK_BYTES) fail(503, 'STORAGE_CAPACITY', '동영상 보관 공간이 부족해요. 잠시 후 다시 시도해 주세요.');
    source.reservedBytes = bytes; this.sources.add(source);
    let directory = '';
    try {
      directory = await this.files.createDirectory(`source-${source.public.id}`);
      const prefix = this.sourcePrefix(room.id, source.public.id);
      await persistence.objects.download(`${prefix}/upload.bin`, join(directory, 'upload.bin'));
      await persistence.objects.download(`${prefix}/preview.png`, join(directory, 'preview.png'));
      if (source.public.hasAudio) await persistence.objects.download(`${prefix}/audio.m4a`, join(directory, 'audio.m4a'));
      source.directory = directory;
    } catch (error) {
      this.events.error?.(error, 'restore source');
      if (directory) await this.files.removeDirectory(directory).catch(() => {});
      this.sources.delete(source); source.reservedBytes = 0;
      fail(503, 'SOURCE_UNAVAILABLE', '보관된 원본을 불러오지 못했어요. 잠시 후 다시 시도하거나 다시 업로드해 주세요.');
    }
  }

  private serialize(room: Room): StoredVideoRoom {
    return {
      version: 1, id: room.id, instance: this.persistence!.instance, inviteTokenHash: room.inviteTokenHash, hostTokenHash: room.hostTokenHash,
      expiresAt: room.expiresAt, lastActiveAt: room.lastActiveAt, revision: room.revision, savedAt: this.now(),
      participants: [...room.participants.values()].map((p) => ({ id: p.id, tokenHash: p.tokenHash, name: p.name, role: p.role, revoked: p.revoked,
        completedFrames: p.completedFrames, computeMs: p.computeMs, gpuFrames: p.gpuFrames, cpuFrames: p.cpuFrames })),
      // An upload still being received or prepared cannot survive a restart and is not stored.
      source: room.source ? { public: { ...room.source.public }, archived: room.source.archived } : null,
      // Frame lists and per-frame previews stay local; a restored job only offers its MP4.
      job: room.job ? { public: { ...room.job.public, settings: { ...room.job.public.settings }, output: { ...room.job.public.output }, frames: [], frameOwners: {} }, archived: room.job.archived } : null,
    };
  }

  /** Write changed rooms to the state store. Runs every second, on shutdown and in tests. */
  flush(): Promise<void> {
    const persistence = this.persistence;
    if (!persistence) return Promise.resolve();
    this.flushing = this.flushing.then(async () => {
      const ids = [...this.dirty]; this.dirty.clear();
      for (const roomId of ids) {
        const room = this.rooms.get(roomId);
        try {
          if (room) await persistence.state.save(this.serialize(room));
          else await persistence.state.delete(roomId, persistence.instance);
        } catch (error) {
          this.dirty.add(roomId);
          this.events.error?.(error, 'save room state');
        }
      }
    });
    return this.flushing;
  }

  private restoredSource(snapshot: VideoSourceSnapshot, archived: boolean): Source {
    return { public: snapshot, directory: '', reservedBytes: 0, controller: new AbortController(), receiving: Promise.resolve(), preparation: null, cleanup: null, archived, archiving: null };
  }

  /** Load this instance's rooms after a restart. Jobs that were running are reported as interrupted. */
  async restore(): Promise<number> {
    const persistence = this.persistence;
    if (!persistence) return 0;
    const records = await persistence.state.load(persistence.instance);
    const now = this.now();
    for (const record of records) {
      if (record.expiresAt <= now || this.rooms.has(record.id)) {
        if (!this.rooms.has(record.id)) { this.changed(record.id); this.discardObjects(`rooms/${record.id}`); }
        continue;
      }
      const room: Room = {
        id: record.id, inviteTokenHash: record.inviteTokenHash, hostTokenHash: record.hostTokenHash, expiresAt: record.expiresAt,
        // Give everyone the idle window to reconnect after the restart.
        lastActiveAt: now, revision: record.revision + RESTORED_REVISION_GAP, generation: 0, starting: false, pendingSource: null, source: null, job: null,
        participants: new Map(record.participants.map((p) => [p.id, { ...p, connected: false, consented: false, activeFrame: null, activeAttempt: null, lastSeen: now }])),
      };
      if (record.source) {
        const snapshot = { ...record.source.public };
        if (snapshot.status === 'ready' && !record.source.archived) Object.assign(snapshot, { status: 'failed', failureReason: SOURCE_LOST_MESSAGE });
        if (snapshot.status === 'preparing') Object.assign(snapshot, { status: 'failed', failureReason: SOURCE_LOST_MESSAGE });
        room.source = this.restoredSource(snapshot, record.source.archived && snapshot.status === 'ready');
      }
      if (record.job) {
        const snapshot = { ...record.job.public, frames: [], frameOwners: {} };
        const archived = record.job.archived && snapshot.status === 'completed';
        if (['rendering', 'encoding'].includes(snapshot.status) || snapshot.status === 'completed' && !archived) {
          Object.assign(snapshot, { status: 'failed', failureReason: RESTART_MESSAGE, finishedAt: snapshot.finishedAt ?? now });
        }
        room.job = {
          public: snapshot, source: room.source ?? this.restoredSource({ id: snapshot.sourceId, status: 'failed', width: 0, height: 0, frames: 0, fps: 24,
            durationSeconds: 0, sourceBytes: 0, hasAudio: false, failureReason: SOURCE_LOST_MESSAGE }, false),
          directory: '', frames: [], reservedBytes: 0, uploads: new Set(), controller: new AbortController(), pipeline: null, work: null,
          eof: true, encodeMs: snapshot.encodeMs ?? 0, cleanup: null, archived, archiving: null,
        };
      }
      this.rooms.set(room.id, room);
      this.changed(room);
    }
    await this.flush();
    return this.rooms.size;
  }
}
