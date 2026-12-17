import { describe, expect, it } from 'vitest';
import { DEVICE_COLORS, UNKNOWN_DEVICE_COLOR, contributionShares, deviceColorMap, framesPerSecond } from './device-colors';

describe('device colors', () => {
  it('gives each participant a stable color and wraps after the palette', () => {
    const ids = Array.from({ length: DEVICE_COLORS.length + 1 }, (_, index) => `p${index}`);
    const colors = deviceColorMap(ids);
    expect(colors.get('p0')).toBe(DEVICE_COLORS[0]);
    expect(colors.get('p1')).toBe(DEVICE_COLORS[1]);
    expect(colors.get(`p${DEVICE_COLORS.length}`)).toBe(DEVICE_COLORS[0]);
  });

  it('computes contribution shares largest first and skips idle devices', () => {
    const colors = deviceColorMap(['a', 'b', 'c']);
    const shares = contributionShares([
      { id: 'a', name: 'A', completedFrames: 10, gpuFrames: 10, cpuFrames: 0 },
      { id: 'b', name: 'B', completedFrames: 30, gpuFrames: 0, cpuFrames: 30 },
      { id: 'c', name: 'C', completedFrames: 0, gpuFrames: 0, cpuFrames: 0 },
      { id: 'd', name: 'D', completedFrames: 10, gpuFrames: 5, cpuFrames: 5 },
    ], colors);
    expect(shares.map((share) => share.id)).toEqual(['b', 'a', 'd']);
    expect(shares[0]!.percent).toBe(60);
    expect(shares[2]!.color).toBe(UNKNOWN_DEVICE_COLOR);
    expect(contributionShares([], colors)).toEqual([]);
  });

  it('reports throughput only when there is elapsed time and work', () => {
    expect(framesPerSecond(120, 10_000)).toBe(12);
    expect(framesPerSecond(0, 10_000)).toBeNull();
    expect(framesPerSecond(5, 0)).toBeNull();
    expect(framesPerSecond(5, null)).toBeNull();
  });
});
