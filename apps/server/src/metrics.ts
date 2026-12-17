import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import type { VideoEvents, VideoStats } from './video-coordinator.js';

/**
 * Prometheus metrics. Each server builds its own registry so tests and several
 * instances in one process never share counters.
 */
export function createMetrics(instance: string) {
  const registry = new Registry();
  // 'instance' is Prometheus' own target label, so the server name gets its own label.
  registry.setDefaultLabels({ server: instance });
  collectDefaultMetrics({ register: registry, prefix: 'tabcloud_process_' });

  const httpDuration = new Histogram({
    name: 'tabcloud_http_request_duration_seconds', help: 'HTTP request duration by route and status class',
    labelNames: ['method', 'route', 'status'] as const, buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30], registers: [registry],
  });
  const framesAccepted = new Counter({ name: 'tabcloud_video_frames_accepted_total', help: 'Processed frames accepted after validation', labelNames: ['engine'] as const, registers: [registry] });
  const frameComputeSeconds = new Counter({ name: 'tabcloud_video_frame_compute_seconds_total', help: 'Browser-reported compute time of accepted frames', registers: [registry] });
  const framesRejected = new Counter({ name: 'tabcloud_video_frames_rejected_total', help: 'Frames rejected by server validation', labelNames: ['reason'] as const, registers: [registry] });
  const framesReleased = new Counter({ name: 'tabcloud_video_frame_reassignments_total', help: 'Frame leases released for reassignment', registers: [registry] });
  const jobsFinished = new Counter({ name: 'tabcloud_video_jobs_finished_total', help: 'Video jobs by final status', labelNames: ['status'] as const, registers: [registry] });
  const jobDuration = new Histogram({ name: 'tabcloud_video_job_duration_seconds', help: 'Wall time from start to final MP4', buckets: [5, 15, 30, 60, 120, 300, 600, 1800, 3600, 10800], registers: [registry] });
  const internalErrors = new Counter({ name: 'tabcloud_internal_errors_total', help: 'Internal errors by context (storage, video pipeline)', labelNames: ['context'] as const, registers: [registry] });

  const rooms = new Gauge({ name: 'tabcloud_video_rooms', help: 'Open video rooms', registers: [registry] });
  const participants = new Gauge({ name: 'tabcloud_video_participants', help: 'Video participants', labelNames: ['state'] as const, registers: [registry] });
  const jobs = new Gauge({ name: 'tabcloud_video_jobs', help: 'Current video jobs by status', labelNames: ['status'] as const, registers: [registry] });
  const preparing = new Gauge({ name: 'tabcloud_video_sources_preparing', help: 'Uploads being received or prepared', registers: [registry] });
  const disk = new Gauge({ name: 'tabcloud_video_reserved_disk_bytes', help: 'Temporary disk reserved for video work', registers: [registry] });
  const sockets = new Gauge({ name: 'tabcloud_websocket_connections', help: 'Open WebSocket connections', labelNames: ['channel'] as const, registers: [registry] });

  const events: VideoEvents = {
    frameAccepted: (engine, computeMs) => { framesAccepted.inc({ engine }); frameComputeSeconds.inc(computeMs / 1000); },
    frameRejected: (reason) => framesRejected.inc({ reason }),
    frameReleased: () => framesReleased.inc(),
    jobFinished: (status, wallMs) => { jobsFinished.inc({ status }); if (status === 'completed' && wallMs !== null) jobDuration.observe(wallMs / 1000); },
    error: (_error, context) => internalErrors.inc({ context }),
  };

  return {
    registry,
    events,
    observeRequest(method: string, route: string, statusCode: number, seconds: number) {
      httpDuration.observe({ method, route, status: `${Math.floor(statusCode / 100)}xx` }, seconds);
    },
    /** Gauges are read from the live coordinators at scrape time. */
    update(stats: VideoStats, websocket: { video: number; legacy: number }) {
      rooms.set(stats.rooms);
      participants.set({ state: 'connected' }, stats.participantsConnected);
      participants.set({ state: 'consented' }, stats.participantsConsented);
      for (const [status, count] of Object.entries(stats.jobs)) jobs.set({ status }, count);
      preparing.set(stats.sourcesPreparing);
      disk.set(stats.reservedDiskBytes);
      sockets.set({ channel: 'video' }, websocket.video);
      sockets.set({ channel: 'fractal' }, websocket.legacy);
    },
  };
}
export type Metrics = ReturnType<typeof createMetrics>;
