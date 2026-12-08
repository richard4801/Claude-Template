// New Swap / Extend source prep keeps the clip's own frame timing (owner 2026-12-08: a HappyWan Motion Control swap came
// back with every 4th frame doubled and the last frames frozen). A phone clip is often variable rate (fewer real frames
// than its tag says); re-encoding it into MP4 without passthrough forced constant rate and padded duplicates in, which a
// model that follows its source video copies. Real ffmpeg on a generated clip; skipped where ffmpeg isn't installed.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cutRange, segment, upscaleTo } from '../src/suite/extendMedia.js';
import { probe } from '../src/replicate/media.js';

const has = (() => { try { execFileSync('ffmpeg', ['-version']); execFileSync('ffprobe', ['-version']); return true; } catch { return false; } })();
const frames = (f: string) => Number(execFileSync('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', f]).toString().trim());
/** Frame timestamps (s) as stored. */
const times = (f: string) => execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'packet=pts_time', '-of', 'csv=p=0', f]).toString().trim().split('\n').map(Number).sort((a, b) => a - b);

describe.skipIf(!has)('source prep keeps the clip’s frame timing (no padded duplicates)', () => {
  let dir = '', vfr = '';
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-timing-'));
    vfr = path.join(dir, 'vfr.mp4');
    // 6 s tagged 30 fps with every 3rd frame missing: 120 real frames (20 fps), gaps of 33 and 67 ms, like a phone clip.
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x568:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-t', '6',
      '-vf', "select='not(eq(mod(n\\,3)\\,2))',format=yuv420p", '-fps_mode', 'vfr', '-c:v', 'libx264', '-preset', 'veryfast', '-c:a', 'aac', '-shortest', vfr]);
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('the source really is variable rate (120 frames in 6 s, tagged 30 fps)', () => {
    expect(frames(vfr)).toBe(120);
  });
  it('New Swap’s trim: 4 s → the 80 real frames with their own times, not 120 (40 duplicates)', async () => {
    const out = path.join(dir, 'cut.mp4');
    await cutRange('ffmpeg', vfr, out, 1, 5, await probe('ffprobe', vfr));
    const n = frames(out);
    expect(n).toBeGreaterThanOrEqual(79);
    expect(n).toBeLessThanOrEqual(81);
    const t = times(out), gaps = t.slice(1).map((x, i) => x - t[i]!);
    expect(Math.min(...gaps)).toBeGreaterThan(0.025); // no frame shown twice at 1/30 s steps … (a padded copy sits in a 33 ms slot too,
    expect(gaps.filter(g => g > 0.05).length).toBeGreaterThan(30); // … so the 67 ms gaps must survive: the source's own timing)
    expect((await probe('ffprobe', out)).audioCodec).toBe('aac');
  });
  it('Extend’s segment and the size floor’s upscale keep it too', async () => {
    const seg = path.join(dir, 'seg.mp4');
    await segment('ffmpeg', vfr, seg, 3, 'end', await probe('ffprobe', vfr));
    expect(Math.abs(frames(seg) - 60)).toBeLessThanOrEqual(1);
    const big = path.join(dir, 'big.mp4');
    expect(await upscaleTo('ffmpeg', vfr, big, await probe('ffprobe', vfr), 720)).toBe(true);
    expect(frames(big)).toBe(120);
  });
});
