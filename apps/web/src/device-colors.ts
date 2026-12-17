/** Distinct colors that tell participating devices apart on the frame timeline and contribution bar. */
export const DEVICE_COLORS = ['#3182f6', '#f04452', '#00b386', '#ff9f00', '#8b5cf6', '#00a8cc', '#e8488f', '#7a8a00'] as const;
/** Completed frames whose device is no longer known (older windows, restored rooms). */
export const UNKNOWN_DEVICE_COLOR = '#9fb3c8';

/** Colors follow the participant order of the room snapshot, which the server keeps stable. */
export function deviceColorMap(participantIds: readonly string[]): Map<string, string> {
  return new Map(participantIds.map((id, index) => [id, DEVICE_COLORS[index % DEVICE_COLORS.length]!]));
}

export interface ContributionShare { id: string; name: string; color: string; frames: number; gpuFrames: number; cpuFrames: number; percent: number }

/** Each device's share of the accepted frames, largest first; devices without frames are left out. */
export function contributionShares(
  participants: readonly { id: string; name: string; completedFrames: number; gpuFrames: number; cpuFrames: number }[],
  colors: ReadonlyMap<string, string>,
): ContributionShare[] {
  const total = participants.reduce((sum, participant) => sum + participant.completedFrames, 0);
  if (total === 0) return [];
  return participants
    .filter((participant) => participant.completedFrames > 0)
    .map((participant) => ({
      id: participant.id, name: participant.name, color: colors.get(participant.id) ?? UNKNOWN_DEVICE_COLOR,
      frames: participant.completedFrames, gpuFrames: participant.gpuFrames, cpuFrames: participant.cpuFrames,
      percent: participant.completedFrames / total * 100,
    }))
    .sort((a, b) => b.frames - a.frames);
}

/** Accepted frames per second of wall-clock processing time, or null before there is anything to divide. */
export function framesPerSecond(frames: number, elapsedMs: number | null): number | null {
  if (elapsedMs === null || elapsedMs <= 0 || frames <= 0) return null;
  return frames / (elapsedMs / 1000);
}
