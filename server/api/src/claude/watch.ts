// Claude watches videos (plans/claude-video-vision.md, Stage 1, free): a "flip book" of any take, Suite job, Library
// item, clip or uploaded video in the person's studio. Frames are picked by motion (every hard cut, the motion peaks,
// and more frames where the picture moves fast than where it is still), packed into small timestamped JPEG contact
// sheets, with the video's length, frame rate, size and whether it has sound in the voice range. Beside that overview,
// watch returns a full sweep: frames at an even rate (up to 8 fps) over the whole video up to 60 s, so every second is
// seen; longer videos get a list of consecutive watch_closer windows to sweep. watch_closer gives every frame (or an
// even run, up to 96 for a sweep window) of a short window at a larger size. ffmpeg on the server only: nothing is paid or stored.
// Railway has ~512 MB: one watch runs at a time, frames are decoded streamed (the motion pass keeps two tiny frames),
// stills are written to a temp dir and packed small, and results are cached in memory.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { and, desc, eq } from 'drizzle-orm';
import { canSeeRow } from '../auth/access.js';
import { cameraAssets } from '../camera/schema.js';
import sharp from 'sharp';
import type { AuthUser, Ctx } from '../ctx.js';
import { clips, jobs, takes, uploads, type ImageRef } from '../db/schema.js';
import { ApiError, badRequest, notFound } from '../errors.js';
import { readyIfStored } from '../storage/objects.js';
import { assetIn } from '../editor/assetMedia.js';
import type * as EM from '../editor/model.js';
import { findCuts, findPeaks, measureMotion, type MotionFrames } from '../editor/motion.js';
import type { EditTool } from '../editor/mcpTools.js';
import { editorAi } from '../editor/service.js';
import { mediaToolsAvailable, probe, type MediaInfo } from '../replicate/media.js';
import { laneConcurrency, leanDecode, oneAtATime } from '../lib/mediaLane.js';
import { decThreads } from '../lib/resources.js';

export const SHEET_COLS = 4, SHEET_TILES = 16, MAX_SHEETS = 3, TILE_EDGE = 256, CLOSER_EDGE = 400, CLOSER_MAX = 16, SINGLE_EDGE = 1024;
// The full sweep: every part of the video at an even rate, beside the motion-picked overview. 24 frames a sheet, 4
// across (a row is a fixed slice of time, so the eye reads motion down the sheet), tiles ≤ 224 px so a sheet stays
// under ~1.4 MP in portrait and landscape. At most 8 sweep sheets + 3 overview sheets = 11 images a call.
export const SWEEP_EDGE = 224, SWEEP_TILES = 24, SWEEP_SHEETS = 8, SWEEP_MAX = SWEEP_TILES * SWEEP_SHEETS, SWEEP_FPS = 8, SWEEP_MAX_SEC = 60;
export const IMAGE_CAP = MAX_SHEETS + SWEEP_SHEETS;
/** watch_closer's largest even run (a sweep window): 4 sheets of sweep-size tiles. */
export const CLOSER_SWEEP_MAX = SWEEP_TILES * 4, SWEEP_WINDOW_SEC = 30;
const MAX_WATCH_SEC = 30 * 60, CACHE_MAX = 16, LABEL_H = 18;

type Video = { id: string; kind: 'take' | 'upload' | 'clip'; key: string; title?: string };
type Block = { type: 'image'; data: string; mimeType: 'image/jpeg' } | { type: 'text'; text: string };
export type Picked = { t: number; why: 'start' | 'end' | 'cut' | 'motion peak' | 'motion' };

// ---- what the id is ----------------------------------------------------------------------------------------------

/** The stored video an id names, in the person's studio only: a take (Suite, Library, edited version), a Suite job with
 * one take, an uploaded video (chat attachment, Edit upload) or an imported clip. */
export async function videoOf(ctx: Ctx, u: Pick<AuthUser, 'studioId' | 'id' | 'role'>, id: unknown): Promise<Video> {
  // A stored file as the composer names it (/uploads/<key>, or the key itself): a swap source, guide or reference video.
  if (typeof id === 'string' && (id.includes('/') || /\.(mp4|mov|m4v|webm)$/i.test(id))) return videoByKey(ctx, u, id);
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw badRequest('id: a take, job, Library item, clip, uploaded video, camera session or /uploads/… link');
  // A camera session: its newest Blender guide clip (the greybox blocking); a camera asset: that file.
  if (id.startsWith('cs_') || id.startsWith('ca_')) {
    const rows = id.startsWith('cs_')
      ? await ctx.db.select().from(cameraAssets).where(and(eq(cameraAssets.sessionId, id), eq(cameraAssets.studioId, u.studioId), eq(cameraAssets.state, 'ready'))).orderBy(desc(cameraAssets.createdAt))
      : await ctx.db.select().from(cameraAssets).where(and(eq(cameraAssets.id, id), eq(cameraAssets.studioId, u.studioId)));
    const v = rows.find(r => /^video\//i.test(r.contentType) && (id.startsWith('ca_') || r.kind === 'greybox')) ?? rows.find(r => /^video\//i.test(r.contentType));
    if (v) return { id, kind: 'upload', key: v.storageKey, title: v.label ?? (v.kind === 'greybox' ? 'Blender guide (greybox)' : v.kind) };
    if (id.startsWith('cs_')) throw new ApiError(409, 'not_ready', `${id} has no rendered guide clip yet (render_camera_guides)`);
  }
  // Member privacy (auth/access.ts): someone else's take, job, upload or clip is as if it didn't exist.
  const [t0] = await ctx.db.select().from(takes).where(and(eq(takes.id, id), eq(takes.studioId, u.studioId)));
  const t = t0 && canSeeRow(u, t0.userId) ? t0 : undefined;
  if (t) {
    if (t.kind === 'shot') throw badRequest(`${id} is a photo, not a video: look at it in the app or with the photo tools`);
    if (!t.mediaKey) throw new ApiError(409, 'not_ready', `${id} has no video yet`);
    return { id, kind: 'take', key: t.mediaKey, title: t.title };
  }
  const [j0] = await ctx.db.select().from(jobs).where(and(eq(jobs.id, id), eq(jobs.studioId, u.studioId)));
  const j = j0 && canSeeRow(u, j0.userId) ? j0 : undefined;
  if (j) {
    const made = (await ctx.db.select().from(takes).where(and(eq(takes.jobId, id), eq(takes.studioId, u.studioId)))).filter(x => x.mediaKey && x.kind !== 'shot' && canSeeRow(u, x.userId));
    if (made.length === 1) return { id: made[0]!.id, kind: 'take', key: made[0]!.mediaKey!, title: made[0]!.title };
    if (!made.length) throw new ApiError(409, 'not_ready', `${id} (“${j.title}”) has no finished take yet (${j.state})`);
    throw new ApiError(400, 'choose_take', `${id} made ${made.length} takes; watch each by its id: ${made.map(x => `${x.id} (${x.label || `take ${x.index}`})`).join(', ')}`);
  }
  const [up0] = await ctx.db.select().from(uploads).where(and(eq(uploads.id, id), eq(uploads.studioId, u.studioId)));
  const up = up0 && canSeeRow(u, up0.createdBy) ? up0 : undefined;
  if (up) {
    if (!/^video\//i.test(up.contentType)) throw badRequest(`${id} is not a video (${up.contentType})`);
    // Edit's uploads are never confirmed by the apps: a pending row whose file is stored is ready (and recorded so).
    if (!(await readyIfStored(ctx, up))) throw new ApiError(409, 'not_ready', `${id}: the upload hasn't arrived on the server yet (the app is still sending it)`);
    return { id, kind: 'upload', key: up.storageKey };
  }
  const [c] = await ctx.db.select().from(clips).where(and(eq(clips.id, id), eq(clips.studioId, u.studioId)));
  if (c?.storageKey && canSeeRow(u, c.createdBy)) return { id, kind: 'clip', key: c.storageKey, title: c.name };
  throw notFound('Video');
}

/** A video named by its stored key or /uploads/ link, in the person's studio (an upload, clip, take or camera asset). */
async function videoByKey(ctx: Ctx, u: Pick<AuthUser, 'studioId' | 'id' | 'role'>, raw: string): Promise<Video> {
  const key = (/\/uploads\/([A-Za-z0-9][A-Za-z0-9._/-]*)/.exec(raw)?.[1] ?? raw).replace(/^\/+/, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,299}$/.test(key) || key.includes('..')) throw badRequest('id: a studio video link (/uploads/…)');
  const [up] = await ctx.db.select().from(uploads).where(and(eq(uploads.storageKey, key), eq(uploads.studioId, u.studioId)));
  if (up) {
    if (!/^video\//i.test(up.contentType)) throw badRequest(`${raw} is not a video (${up.contentType})`);
    if (!(await readyIfStored(ctx, up))) throw new ApiError(409, 'not_ready', `${raw}: the upload hasn't arrived on the server yet (the app is still sending it)`);
    return { id: up.id, kind: 'upload', key };
  }
  const [c] = await ctx.db.select().from(clips).where(and(eq(clips.storageKey, key), eq(clips.studioId, u.studioId)));
  if (c && canSeeRow(u, c.createdBy)) return { id: c.id, kind: 'clip', key, title: c.name };
  const [t] = await ctx.db.select().from(takes).where(and(eq(takes.mediaKey, key), eq(takes.studioId, u.studioId)));
  if (t && t.kind !== 'shot' && canSeeRow(u, t.userId)) return { id: t.id, kind: 'take', key, title: t.title };
  const [ca] = await ctx.db.select().from(cameraAssets).where(and(eq(cameraAssets.storageKey, key), eq(cameraAssets.studioId, u.studioId)));
  if (ca && /^video\//i.test(ca.contentType)) return { id: ca.id, kind: 'upload', key, title: ca.label ?? ca.kind };
  throw notFound('Video');
}

/**
 * The id watch reads, from a call made in Edit: `id` as given when it names a video by itself; else a timeline id of the
 * edit `sessionId` (a clip, music or voice-over item, or an asset id: c1, v2, src) as its take or upload; with no id at
 * all, the edit's main video. Edit sessions are the owner's (sessions.ts row()).
 */
export async function watchTarget(env: { ctx: Ctx; user: AuthUser }, a: Record<string, unknown>): Promise<unknown> {
  const sid = typeof a.sessionId === 'string' && a.sessionId ? a.sessionId : undefined;
  const item = typeof a.itemId === 'string' && a.itemId ? a.itemId : undefined;
  const given = a.id ?? a.takeId;
  if (!sid || (given !== undefined && !item && !/^[A-Za-z0-9-]{1,24}$/.test(String(given)))) return item && !given ? item : given;
  const fromEdit = async (want?: string) => {
    const { editSessionsOf } = await import('../editor/sessions.js');
    const s = await editSessionsOf(env.ctx).row(env.user, sid);
    const p = s.project as unknown as EM.EditProject;
    const asset = want ? assetIn(p, want) : editorAiSource(p, s.takeId);
    if (!asset) return null;
    const file = asset.take ?? asset.upload;
    if (!file) throw badRequest(`${want ?? asset.id} has no stored file to watch (a built-in ${asset.kind})`);
    return file;
  };
  if (item) return (await fromEdit(item)) ?? (() => { throw badRequest(`itemId: the edit has no item or asset ${item}`); })();
  if (given === undefined) return (await fromEdit()) ?? given;
  // A short id (c1, v2, src, take_…): the video itself when it is one, else the edit's item of that id.
  try { await videoOf(env.ctx, env.user, given); return given; } catch (e) {
    if (!(e instanceof ApiError) || e.status !== 404) throw e;
    return (await fromEdit(String(given))) ?? given;
  }
}
/** The edit's main video asset (its source take's, else the first main clip's). */
function editorAiSource(p: EM.EditProject, takeId: string): EM.Asset | null {
  const main = p.tracks.find(t => t.kind === 'main')?.items[0] as { asset?: string } | undefined;
  return p.assets.find(x => x.take === takeId && x.kind === 'video') ?? p.assets.find(x => x.id === main?.asset) ?? null;
}

// ---- one at a time ---------------------------------------------------------------------------------------------

/** Runs `fn` after every earlier watch (and every other heavy ffmpeg pass: frames, peaks, audio) has finished. */
export { oneAtATime };
/** For tests: the most watches that ever ran at once. */
export const watchConcurrency = laneConcurrency;

// ---- picking frames by motion --------------------------------------------------------------------------------------

/**
 * Up to `budget` moments: the first and last frame, every hard cut (the frame before and the frame after), the motion
 * peaks (strongest first), then more where the picture moves: equal steps of accumulated motion, so a still stretch
 * gets few frames and a fast one many (down to neighbouring frames). Times in seconds, sorted.
 */
export function pickFrames(m: MotionFrames, budget: number): Picked[] {
  const n = m.energy.length;
  if (!n) return [];
  const at = (i: number) => Math.round((i / m.fps) * 1000) / 1000;
  const cuts = findCuts(m);
  const cutIdx = new Set(cuts.map(c => Math.round(c.t * m.fps)));
  const peaks = findPeaks(m, { cuts, minGapSec: 0.15, max: 60 }).sort((a, b) => b.strength - a.strength);
  const want: { i: number; why: Picked['why'] }[] = [{ i: 0, why: 'start' }, { i: n - 1, why: 'end' }];
  for (const c of cutIdx) { want.push({ i: c, why: 'cut' }); if (c > 0) want.push({ i: c - 1, why: 'cut' }); }
  for (const p of peaks) want.push({ i: Math.round(p.t * m.fps), why: 'motion peak' });
  // Motion-weighted spacing: a cut's jump isn't motion. Each frame's motion counts half against the whole video and
  // half against its own shot, so one busy shot can't starve a quick move in a calmer one; a floor keeps still
  // stretches from going unseen.
  const e = Array.from(m.energy, (v, i) => (cutIdx.has(i) ? 0 : v));
  const meanOf = (a: number, b: number) => { let s = 0; for (let i = a; i < b; i++) s += e[i]!; return b > a ? s / (b - a) : 0; };
  const mean = Math.max(meanOf(0, n), 1e-4);
  const bounds = [0, ...[...cutIdx].filter(c => c > 0 && c < n).sort((x, y) => x - y), n];
  const w = new Array<number>(n);
  for (let k = 0; k + 1 < bounds.length; k++) {
    const a = bounds[k]!, b = bounds[k + 1]!, sm = Math.max(meanOf(a, b), mean * 0.05, 1e-4);
    for (let i = a; i < b; i++) w[i] = 0.5 * (e[i]! / mean) + 0.5 * (e[i]! / sm) + 0.35;
  }
  const total = w.reduce((s, v) => s + v, 0);
  const steps = Math.max(1, budget);
  let acc = 0, k = 0;
  for (let i = 0; i < n && k < steps; i++) { acc += w[i]!; while (k < steps && acc >= ((k + 0.5) / steps) * total) { want.push({ i, why: 'motion' }); k++; } }
  const seen = new Set<number>(), out: { i: number; why: Picked['why'] }[] = [];
  for (const x of want) {
    if (out.length >= budget) break;
    const i = Math.min(n - 1, Math.max(0, x.i));
    if (!seen.has(i)) { seen.add(i); out.push({ i, why: x.why }); }
  }
  return out.sort((a, b) => a.i - b.i).map(x => ({ t: at(x.i), why: x.why }));
}

/** How many frames the overview shows for a video this long. */
export const budgetFor = (sec: number) => (sec <= 6 ? 24 : sec <= 15 ? 32 : SHEET_TILES * MAX_SHEETS);

/**
 * The sweep's frame rate for a video this long: 8 fps while that fits the 192-frame budget (up to 24 s), then as dense
 * as fits (6.4 fps at 30 s, 3.2 fps at 60 s), never above the video's own rate. 0 above SWEEP_MAX_SEC: no sweep.
 */
export function sweepFps(sec: number, srcFps = 30): number {
  if (!(sec > 0) || sec > SWEEP_MAX_SEC) return 0;
  return Math.min(SWEEP_FPS, SWEEP_MAX / sec, srcFps > 0 ? srcFps : SWEEP_FPS);
}

/** The sweep's source frames: evenly spaced from the first frame to the last, the same for the same video. */
export function sweepFrames(sec: number, srcFps: number): number[] {
  const f = sweepFps(sec, srcFps);
  if (!f) return [];
  const last = Math.max(0, Math.floor(sec * srcFps) - 1);
  const n = Math.min(SWEEP_MAX, last + 1, Math.max(2, Math.round(sec * f)));
  return [...new Set(Array.from({ length: n }, (_, k) => (n === 1 ? 0 : Math.round((k * last) / (n - 1)))))];
}

/** Consecutive watch_closer windows that cover every second of a video too long for the sweep. */
export function sweepWindows(sec: number): { fromSec: number; toSec: number; frames: number }[] {
  const out: { fromSec: number; toSec: number; frames: number }[] = [];
  const end = Math.min(sec, MAX_WATCH_SEC);
  for (let a = 0; a < end; a += SWEEP_WINDOW_SEC) out.push({ fromSec: a, toSec: Math.round(Math.min(end, a + SWEEP_WINDOW_SEC) * 1000) / 1000, frames: CLOSER_SWEEP_MAX });
  return out;
}

// ---- ffmpeg -------------------------------------------------------------------------------------------------------

function run(bin: string, args: string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => execFile(bin, args, { timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (err) reject(new Error(`${path.basename(bin)} failed: ${String(stderr ?? '').trim().split('\n').slice(-2).join(' | ').slice(0, 300) || err.message}`));
    else resolve({ stdout: String(stdout), stderr: String(stderr) });
  }));
}

/** The picture facts grab needs beyond probe(): pixel format and colour (HDR transfer, primaries, matrix, range). */
export type Colour = { pixFmt?: string; transfer?: string; primaries?: string; matrix?: string; range?: string };
export async function colourOf(ffprobe: string, input: string): Promise<Colour> {
  try {
    const { stdout } = await run(ffprobe, ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=pix_fmt,color_transfer,color_primaries,color_space,color_range', '-of', 'json', input], 30_000);
    const st = (JSON.parse(stdout) as { streams?: Record<string, string>[] }).streams?.[0] ?? {};
    const v = (k: string) => (st[k] && st[k] !== 'unknown' ? st[k] : undefined);
    return { pixFmt: v('pix_fmt'), transfer: v('color_transfer'), primaries: v('color_primaries'), matrix: v('color_space'), range: v('color_range') };
  } catch { return {}; }
}
/** HLG (iPhone HDR) and PQ (HDR10, Dolby Vision 8.x) sources need converting to SDR, or they come out dim/washed out. */
export const isHdr = (c: Colour) => c.transfer === 'arib-std-b67' || c.transfer === 'smpte2084';

const filterCache = new Map<string, Promise<boolean>>();
/** Whether this ffmpeg has the zscale filter (libzimg); without it HDR goes through the plain conversion. */
function hasZscale(ffmpeg: string) {
  let p = filterCache.get(ffmpeg);
  if (!p) { p = run(ffmpeg, ['-hide_banner', '-filters'], 15_000).then(r => /\szscale\s/.test(r.stdout)).catch(() => false); filterCache.set(ffmpeg, p); }
  return p;
}
/** The SDR conversion for an HDR source, after scaling (cheap at tile size): a direct zscale to BT.709 full range
 * (closest to how the phone shows it; a tonemap curve made mid-tones darker in tests). */
function sdrChain(c: Colour) {
  const tin = c.transfer!, pin = c.primaries === 'bt709' ? 'bt709' : 'bt2020', min = c.matrix === 'bt709' ? 'bt709' : 'bt2020nc', rin = c.range === 'pc' ? 'pc' : 'tv';
  return `zscale=tin=${tin}:pin=${pin}:min=${min}:rin=${rin}:npl=100:t=bt709:p=bt709:m=bt709:r=pc`;
}

/** The frame rate frame numbers are counted at: the video's own (probed) rate, kept within 1–60. */
export const gridFps = (fps: number) => (Number.isFinite(fps) && fps > 0 ? Math.min(60, Math.max(1, fps)) : 30);

/** Mean luma (0–255) of a JPEG tile. */
export async function lumaOf(jpg: Buffer) {
  const st = await sharp(jpg).greyscale().stats();
  return st.channels[0]!.mean;
}
/** Below this mean luma a tile reads as black. */
export const BLACK_LUMA = 10;

/**
 * The frames `frames` (frame numbers on a constant `fps` grid counted from `fromSec`: frame k is the picture showing
 * at fromSec + k/fps) as JPEGs fitted inside `edge`×`edge`. Frames past the end are left out.
 *
 * The decoded stream is first put on that constant grid (fps filter), so frame k is the picture at k/fps even when the
 * source is variable-frame-rate (phone videos, screen recordings) or its probed rate is wrong: counting raw decoded
 * frames there picked the wrong moments (ci_592145d6bdee: a dense black lead-in made every pick black). Rotation is
 * applied by ffmpeg (autorotate); HLG/PQ HDR is converted to SDR; the result is plain 8-bit full range for JPEG.
 * If every frame still comes out black, the old raw-frame pick is tried once and the brighter set kept.
 */
export async function grab(ffmpeg: string, input: string, frames: number[], edge: number, fromSec = 0, lenSec?: number,
  o: { fps?: number; colour?: Colour } = {}): Promise<Map<number, Buffer>> {
  const want = [...new Set(frames)].sort((a, b) => a - b);
  const fps = gridFps(o.fps ?? 30);
  let hdr = !!o.colour && isHdr(o.colour) && (await hasZscale(ffmpeg));
  // The box is small (~512 MB shared with the API): one decode thread, one filter thread, and at most GRAB_CHUNK frames
  // per ffmpeg run, so a big source (4K, 10-bit HEVC, 60 fps) never holds many full-size frames at once. A run that
  // still fails for memory is retried once in smaller chunks.
  const runChunk = async (part: number[], out: Map<number, Buffer>, raw: boolean) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-watch-'));
    try {
      const sel = part.map(f => `eq(n,${f})`).join('+');
      const vf = () => [raw ? '' : `fps=${fps.toFixed(6)}:round=near`, `select='${sel}'`, `scale=${edge}:${edge}:force_original_aspect_ratio=decrease:flags=bilinear`,
        hdr && !raw ? sdrChain(o.colour!) : '', 'format=yuvj420p'].filter(Boolean).join(',');
      const go = () => run(ffmpeg, ['-v', 'error', ...leanDecode(), ...(fromSec > 0 ? ['-ss', fromSec.toFixed(3)] : []), '-i', input, ...(lenSec ? ['-t', lenSec.toFixed(3)] : []), '-an', '-sn', '-dn',
        '-vf', vf(), '-fps_mode', 'passthrough', '-frames:v', String(part.length), '-q:v', '5', path.join(dir, 'f%04d.jpg')], 180_000);
      try { await go(); } catch (e) {
        // An HDR conversion this ffmpeg can't do (odd colour tags): the plain conversion instead.
        if (!hdr || /alloc|memory|killed|SIGKILL/i.test(String((e as Error)?.message ?? e))) throw e;
        hdr = false; fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir); await go();
      }
      const files = fs.readdirSync(dir).filter(f => f.endsWith('.jpg')).sort();
      files.forEach((f, i) => { if (part[i] !== undefined) out.set(part[i]!, fs.readFileSync(path.join(dir, f))); });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  };
  const take = async (raw: boolean) => {
    const out = new Map<number, Buffer>();
    const pass = async (size: number) => { for (let i = 0; i < want.length; i += size) { const part = want.slice(i, i + size).filter(f => !out.has(f)); if (part.length) await runChunk(part, out, raw); } };
    try { await pass(GRAB_CHUNK); } catch (e) {
      if (!/alloc|memory|killed|SIGKILL/i.test(String((e as Error)?.message ?? e))) throw e;
      await pass(Math.max(8, GRAB_CHUNK >> 2));
    }
    return out;
  };
  const mean = async (m: Map<number, Buffer>) => { if (!m.size) return 0; let s = 0; for (const b of m.values()) s += await lumaOf(b); return s / m.size; };
  const out = await take(false);
  if (out.size && (await mean(out)) < BLACK_LUMA) {
    const alt = await take(true).catch(() => null);
    if (alt && alt.size && (await mean(alt)) > (await mean(out)) + 2) return alt;
  }
  return out;
}
const GRAB_CHUNK = 64;

/** Sound: present or not, its level, and how long it is active in the voice range (200–3500 Hz). Not words. */
async function soundOf(ffmpeg: string, input: string, info: MediaInfo) {
  if (!info.audioCodec) return { present: false };
  try {
    const { stderr } = await run(ffmpeg, ['-hide_banner', '-nostats', '-v', 'info', '-i', input, '-t', String(MAX_WATCH_SEC), '-vn', '-sn',
      '-af', 'volumedetect,highpass=f=200,lowpass=f=3500,silencedetect=n=-38dB:d=0.35', '-f', 'null', '-'], 120_000);
    const num = (re: RegExp) => { const m = stderr.match(re); return m ? (m[1] === '-inf' ? null : Number(m[1])) : null; };
    const d = Math.min(info.duration || 0, MAX_WATCH_SEC);
    let quiet = 0, open: number | null = null;
    for (const m of stderr.matchAll(/silence_(start|end): (-?[\d.]+)/g)) {
      if (m[1] === 'start') open = Number(m[2]);
      else if (open !== null) { quiet += Number(m[2]) - open; open = null; }
    }
    if (open !== null) quiet += Math.max(0, d - open);
    const active = Math.max(0, d - quiet);
    return { present: true, meanDb: num(/mean_volume:\s*(-?[\d.]+|-inf) dB/), peakDb: num(/max_volume:\s*(-?[\d.]+|-inf) dB/),
      voiceRangeActiveSec: Math.round(active * 10) / 10, voiceRangeActivePct: d ? Math.round((active / d) * 100) : 0,
      note: 'Sound level in the voice range only, not words: voice, singing and music all count. Silent or near-silent below about 5%.' };
  } catch { return { present: true, note: 'has a sound track (its level could not be measured)' }; }
}

const mmss = (t: number) => `${Math.floor(t / 60)}:${(t % 60).toFixed(2).padStart(5, '0')}`;

/** Timestamped contact sheets, `SHEET_COLS` across, tiles fitted inside `edge` px, read left→right, top→bottom. */
async function sheets(tiles: { t: number; tag?: string; jpg: Buffer }[], edge: number, perSheet = SHEET_TILES, quality = 72): Promise<{ from: number; to: number; jpg: Buffer }[]> {
  const out: { from: number; to: number; jpg: Buffer }[] = [];
  for (let s = 0; s < tiles.length; s += perSheet) {
    const part = tiles.slice(s, s + perSheet);
    const metas = await Promise.all(part.map(p => sharp(p.jpg).metadata()));
    const tw = Math.max(...metas.map(m => m.width ?? edge)), th = Math.max(...metas.map(m => m.height ?? edge));
    const cols = Math.min(SHEET_COLS, part.length), rows = Math.ceil(part.length / SHEET_COLS);
    const comps = part.flatMap((p, i) => {
      const left = (i % SHEET_COLS) * tw, top = Math.floor(i / SHEET_COLS) * (th + LABEL_H);
      const label = `${mmss(p.t)}${p.tag ? ` ${p.tag}` : ''}`;
      const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${tw}" height="${LABEL_H}"><rect width="100%" height="100%" fill="#111"/><text x="4" y="13" font-size="12" fill="#fff" font-family="DejaVu Sans Mono, monospace">${label}</text></svg>`);
      return [{ input: p.jpg, left, top }, { input: svg, left, top: top + th }];
    });
    const jpg = await sharp({ create: { width: cols * tw, height: rows * (th + LABEL_H), channels: 3, background: '#111111' } }).composite(comps).jpeg({ quality }).toBuffer();
    out.push({ from: part[0]!.t, to: part.at(-1)!.t, jpg });
  }
  return out;
}

// ---- watch and look closer -----------------------------------------------------------------------------------------

type Overview = { meta: Record<string, unknown>; blocks: Block[] };
const cache = new Map<string, Overview>();
const remember = (k: string, v: Overview) => { cache.set(k, v); while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!); return v; };

async function ready(ctx: Ctx) {
  if (!(await mediaToolsAvailable(ctx.config.FFMPEG_PATH, ctx.config.FFPROBE_PATH))) throw new ApiError(503, 'unavailable', 'Watching videos needs ffmpeg on the server, which is missing here');
}

/** The flip book of a whole video: facts, the picked moments, the sound, and the contact sheets. Cached per video. */
export async function watchVideo(ctx: Ctx, u: Pick<AuthUser, 'studioId' | 'id' | 'role'>, id: unknown): Promise<Overview> {
  const v = await videoOf(ctx, u, id);
  const ck = `${u.studioId}|${v.key}`;
  const hit = cache.get(ck);
  if (hit) { cache.delete(ck); cache.set(ck, hit); return hit; }
  await ready(ctx);
  const c = ctx.config;
  return oneAtATime(() => editorAi(ctx).withLocalInput(v.key, async input => {
    const info = await probe(c.FFPROBE_PATH, input);
    const dur = Number.isFinite(info.duration) ? info.duration : 0;
    // Short videos: every frame up to 30 fps; long ones a lighter pass (the overview, then watch_closer on parts).
    const mfps = dur > 600 ? 1 : dur > 120 ? 4 : undefined;
    const m = await measureMotion(c.FFMPEG_PATH, c.FFPROBE_PATH, input, { width: 64, maxSec: MAX_WATCH_SEC, inputArgs: ['-threads', decThreads(1)], ...(mfps ? { fps: mfps } : {}) });
    const picks = pickFrames(m, budgetFor(dur));
    const fps = gridFps(info.fps || m.fps), last = Math.max(0, Math.floor(dur * fps) - 1);
    const colour = await colourOf(c.FFPROBE_PATH, input);
    const frameOf = (t: number) => Math.min(last, Math.max(0, Math.round(t * fps)));
    // One decoding pass for both: the motion-picked overview and the even sweep (shrunk to sweep size after).
    const sweep = sweepFrames(dur, fps);
    const got = await grab(c.FFMPEG_PATH, input, [...picks.map(p => frameOf(p.t)), ...sweep], TILE_EDGE, 0, undefined, { fps, colour });
    const tiles = picks.flatMap(p => { const jpg = got.get(frameOf(p.t)); return jpg ? [{ t: frameOf(p.t) / fps, tag: p.why === 'cut' ? 'CUT' : p.why === 'motion peak' ? '★' : undefined, jpg }] : []; });
    const sh = await sheets(tiles, TILE_EDGE);
    const cuts = findCuts(m).map(x => x.t);
    const cutAt = new Set(cuts.map(t => Math.round(t * fps)));
    const sweepTiles = (await Promise.all(sweep.map(async f => {
      const jpg = got.get(f);
      if (!jpg) return [];
      const small = await sharp(jpg).resize(SWEEP_EDGE, SWEEP_EDGE, { fit: 'inside' }).jpeg({ quality: 80 }).toBuffer();
      return [{ t: f / fps, tag: cutAt.has(f) ? 'CUT' : undefined, jpg: small }];
    }))).flat();
    const ssh = await sheets(sweepTiles, SWEEP_EDGE, SWEEP_TILES, 68);
    const sweepRate = sweepTiles.length > 1 ? Math.round(((sweepTiles.length - 1) / (sweepTiles.at(-1)!.t - sweepTiles[0]!.t || 1)) * 10) / 10 : 0;
    const windows = sweep.length ? [] : sweepWindows(dur);
    const sound = await soundOf(c.FFMPEG_PATH, input, info);
    const meta = {
      id: v.id, kind: v.kind, ...(v.title ? { title: v.title } : {}), durationSec: Math.round(dur * 1000) / 1000, fps, width: info.width, height: info.height,
      sound, cuts, frames: tiles.map(x => Math.round(x.t * 1000) / 1000), sheets: sh.length,
      sweep: ssh.length
        ? { frames: sweepTiles.length, fps: sweepRate, everySec: Math.round((1 / (sweepRate || 1)) * 1000) / 1000, sheets: ssh.length, fromSec: Math.round(sweepTiles[0]!.t * 1000) / 1000, toSec: Math.round(sweepTiles.at(-1)!.t * 1000) / 1000 }
        : { frames: 0, sheets: 0, windows, note: `This video is longer than ${SWEEP_MAX_SEC} s, so it has no full sweep here: only the overview. Before you describe, judge or edit it, sweep ALL of it with watch_closer, one call per window, in order: ${windows.length} consecutive windows of ${SWEEP_WINDOW_SEC} s (fromSec/toSec as listed, frames: ${CLOSER_SWEEP_MAX}), so every second is seen. Then watch_closer again on any fast moment.` },
      ...(dur > MAX_WATCH_SEC ? { analysedSec: MAX_WATCH_SEC } : {}),
      howToRead: `Two parts. (1) The overview: ${sh.length} sheet(s) of frames picked by motion: CUT marks a hard cut (the frames either side), ★ a motion peak; fast stretches get more frames than still ones. ${ssh.length ? `(2) The full sweep: ${ssh.length} sheet(s), ${sweepTiles.length} frames evenly every ${(1 / (sweepRate || 1)).toFixed(2)} s from the first frame to the last, so every second of the video is on them.` : '(2) No full sweep: the video is too long; see sweep.windows.'} All sheets are ${SHEET_COLS} frames across, read left→right then top→bottom like a flip book, each frame labelled m:ss.ss. Go through EVERY sheet, in order, before you describe or judge anything; never summarise from a few frames. For any fast moment (hands, a face, text, a quick move, a glitch), call watch_closer on that time range to see every frame larger.`,
    };
    const blocks: Block[] = [{ type: 'text', text: JSON.stringify(meta) }];
    sh.forEach((s, i) => blocks.push({ type: 'text', text: `Sheet ${i + 1}/${sh.length}: ${mmss(s.from)}–${mmss(s.to)}` }, { type: 'image', data: s.jpg.toString('base64'), mimeType: 'image/jpeg' }));
    ssh.forEach((s, i) => blocks.push({ type: 'text', text: `Sweep ${i + 1}/${ssh.length}: ${mmss(s.from)}–${mmss(s.to)}` }, { type: 'image', data: s.jpg.toString('base64'), mimeType: 'image/jpeg' }));
    return remember(ck, { meta, blocks });
  }), 'watch');
}

/** Every frame of a short window (or an even run of at most `count`), larger; one frame at `fromSec` when to = from. */
export async function watchCloser(ctx: Ctx, u: Pick<AuthUser, 'studioId' | 'id' | 'role'>, id: unknown, fromSec: unknown, toSec: unknown, count?: unknown): Promise<Overview> {
  const v = await videoOf(ctx, u, id);
  const from = Number(fromSec), to = toSec === undefined ? from : Number(toSec);
  if (!Number.isFinite(from) || from < 0 || !Number.isFinite(to) || to < from) throw badRequest('fromSec/toSec: seconds from the start, toSec ≥ fromSec');
  if (to - from > 30) throw badRequest('watch_closer is for windows up to 30 s: use watch for the whole video, then look closer at parts');
  const max = Math.min(CLOSER_SWEEP_MAX, Math.max(1, Math.round(Number(count) || CLOSER_MAX)));
  const ck = `${u.studioId}|${v.key}|${from}|${to}|${max}`;
  const hit = cache.get(ck);
  if (hit) return hit;
  await ready(ctx);
  const c = ctx.config;
  return oneAtATime(() => editorAi(ctx).withLocalInput(v.key, async input => {
    const info = await probe(c.FFPROBE_PATH, input);
    if (from >= info.duration) throw badRequest(`fromSec: the video is ${info.duration.toFixed(2)} s long`);
    const fps = gridFps(info.fps || 30), end = Math.min(to, info.duration);
    const colour = await colourOf(c.FFPROBE_PATH, input);
    const all = Math.max(1, Math.floor((end - from) * fps) + 1), n = Math.min(all, max);
    const rel = [...new Set(Array.from({ length: n }, (_, i) => (n === 1 ? 0 : Math.round((i * (all - 1)) / (n - 1)))))];
    // Up to 16 frames large (12 a sheet); a longer run (a sweep window) at sweep size, 24 a sheet.
    const single = rel.length === 1, wide = rel.length > CLOSER_MAX, edge = single ? SINGLE_EDGE : wide ? SWEEP_EDGE : CLOSER_EDGE;
    const got = await grab(c.FFMPEG_PATH, input, rel, edge, from, end - from + 2 / fps, { fps, colour });
    const tiles = rel.flatMap(f => { const jpg = got.get(f); return jpg ? [{ t: from + f / fps, jpg }] : []; });
    const step = rel.length > 1 ? (rel[1]! - rel[0]!) : 1;
    const meta = { id: v.id, fromSec: from, toSec: end, fps, frames: tiles.map(x => Math.round(x.t * 1000) / 1000),
      everyFrame: step === 1, ...(step > 1 ? { everyNthFrame: step, note: `More frames than ${max} in this window: every ${step}th frame. Narrow the window to see every frame.` } : {}) };
    const blocks: Block[] = [{ type: 'text', text: JSON.stringify(meta) }];
    if (single && tiles[0]) blocks.push({ type: 'text', text: `Frame at ${mmss(tiles[0].t)}` }, { type: 'image', data: tiles[0].jpg.toString('base64'), mimeType: 'image/jpeg' });
    else for (const s of await sheets(tiles, edge, wide ? SWEEP_TILES : 12, wide ? 68 : 72)) blocks.push({ type: 'text', text: `${mmss(s.from)}–${mmss(s.to)}, left→right then down` }, { type: 'image', data: s.jpg.toString('base64'), mimeType: 'image/jpeg' });
    return remember(ck, { meta, blocks });
  }), 'watch_closer');
}

// ---- the tools ----------------------------------------------------------------------------------------------------

const str = (d: string, max?: number) => ({ type: 'string', description: d, ...(max ? { maxLength: max } : {}) });
const num = (d: string, min?: number, max?: number) => ({ type: 'number', description: d, ...(min !== undefined ? { minimum: min } : {}), ...(max !== undefined ? { maximum: max } : {}) });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false });
const ID = str('A take id (Suite feed, Library, list_takes, an edited version), a Suite job id with one take, an imported clip id (a Swap/Recast source, uploaded or attached by link), the uploadId of a video attached to the chat or uploaded in Edit (get_edit\'s watchId), a camera session (cs_…: its Blender guide clip), or a video on screen by its /uploads/… link (suite_get_draft onScreen gives each one\'s id). In Edit a timeline id (c1, v2) works too; with no id, the edit\'s main video.', 300);
/** In Edit: the open edit (filled in) and one of its timeline items, so a clip is watched by the id get_edit shows. */
export const IN_EDIT = { sessionId: str('The edit open on the page (filled in for you in Edit)', 80),
  itemId: str('In Edit: a clip, music or voice-over item id (c1…) or asset id from get_edit; its file is watched (get_edit\'s watchId is the same file)', 80) };
const result = (o: Overview) => ({ ...o.meta, mcpContent: o.blocks, structuredContent: o.meta });

const PHOTOS_MAX = 6;
export const WATCH_TOOLS: EditTool[] = [
  {
    name: 'watch', title: 'Watch a video (free)', scope: 'edit:read', readOnly: true, idempotent: true,
    description: `Watch a video yourself: a take, a Library item, a clip or a video attached to the chat. Returns its length, frame rate, size and sound (present, level, how much is in the voice range; not the words), the hard cuts, and two flip books, each frame labelled with its time: an overview of frames picked by motion (every cut, the motion peaks, more frames where it moves fast) and a FULL SWEEP of the whole video at an even rate (about ${SWEEP_FPS} frames a second up to ${SWEEP_MAX / SWEEP_FPS} s, ${SWEEP_MAX} frames up to ${SWEEP_MAX_SEC} s). ALWAYS watch a video before you judge, compare, describe or edit it: never work from the person\'s description, the title or the prompt alone. Cover every second: go through every sheet of the sweep, then watch_closer on every fast moment (hands, a face, text, a quick move); never summarise from a few frames. Over ${SWEEP_MAX_SEC} s there is no sweep: sweep it yourself with watch_closer in the consecutive windows the result lists. Free; can take a few seconds.`,
    inputSchema: obj({ id: ID, takeId: str('The take open on the page (filled in for you)', 80), ...IN_EDIT }),
    run: async (env, a) => result(await watchVideo(env.ctx, env.user, await watchTarget(env, a))),
  },
  {
    name: 'watch_closer', title: 'Look closer at part of a video (free)', scope: 'edit:read', readOnly: true, idempotent: true,
    description: `Every frame of a short window of a video (${CLOSER_MAX} frames by default, larger than watch's; an even run when the window has more), each labelled with its time: for a fast move, a hand, a face, text, a glitch. Use it on every fast moment of a video you are studying. frames up to ${CLOSER_SWEEP_MAX} (smaller tiles) sweeps a window of up to ${SWEEP_WINDOW_SEC} s: for a video too long for watch's sweep, call it on consecutive windows that cover every second. One frame at full detail when toSec is left out. Seconds from the video's start, as watch labels them. Free.`,
    inputSchema: obj({ id: ID, takeId: str('The take open on the page (filled in for you)', 80), ...IN_EDIT, fromSec: num('Start of the window (s)', 0), toSec: num('End of the window (s); leave out for one frame', 0),
      frames: num(`At most this many frames (default ${CLOSER_MAX}; up to ${CLOSER_SWEEP_MAX} to sweep a window)`, 1, CLOSER_SWEEP_MAX) }, ['fromSec']),
    run: async (env, a) => result(await watchCloser(env.ctx, env.user, await watchTarget(env, a), a.fromSec, a.toSec, a.frames)),
  },
  {
    name: 'see_photos', title: 'See photos (free)', scope: 'edit:read', readOnly: true, idempotent: true,
    description: `Look at photos yourself: the stills a Photo run made and Library photos (their take ids, s_…; a video take shows its poster, marked as a video), images attached to the chat or uploaded (upload ids) and any studio picture link (/uploads/…), up to ${PHOTOS_MAX} at once, each sized to about 1024 px with its id and title. Free. Videos: use watch.`,
    inputSchema: obj({ ids: { type: 'array', minItems: 1, maxItems: PHOTOS_MAX, items: { type: 'string', maxLength: 300 }, description: 'Photo take ids, image upload ids or /uploads/ links' } }, ['ids']),
    run: async (env, a) => seePhotos(env.ctx, env.user, a.ids),
  },
];

/** Why an id names nothing in the studio, by what it looks like (ci_1730e4814e8f: a deleted take read as "not found"). */
export function missingWhy(id: string, what = 'Photo'): string {
  const take = /^(s|take|t)_[A-Za-z0-9]+$/.test(id);
  return take
    ? `${id} is a take id, but it is not found in this studio now: that take was deleted (or made in another studio). suite_feed or library lists the current ids.`
    : `${what} ${id} not found in this studio (deleted, or not a take or upload id) · suite_feed or library lists the ids`;
}

const toJpeg = (b: Buffer) => sharp(b).rotate().resize(1024, 1024, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();

/** An uploaded image or a /uploads/ link of the studio, as a JPEG ≤ 1024 px. */
async function otherPhoto(ctx: Ctx, u: Pick<AuthUser, 'studioId' | 'id' | 'role'>, id: string): Promise<Buffer> {
  const key = /\/uploads\/([A-Za-z0-9][A-Za-z0-9._/-]*)/.exec(id)?.[1];
  const [up] = key
    ? await ctx.db.select().from(uploads).where(and(eq(uploads.storageKey, key), eq(uploads.studioId, u.studioId)))
    : (await ctx.db.select().from(uploads).where(and(eq(uploads.id, id), eq(uploads.studioId, u.studioId)))).filter(r => canSeeRow(u, r.createdBy));
  if (!up) throw new ApiError(404, 'not_found', missingWhy(id));
  if (!/^image\//i.test(up.contentType)) throw badRequest(`${id} is not a picture (${up.contentType})${/^video\//i.test(up.contentType) ? ': watch it instead' : ''}`);
  const obj = await ctx.storage.get(up.storageKey);
  if (!obj) throw new ApiError(409, 'not_ready', `${id}: the image hasn't arrived yet`);
  const parts: Buffer[] = [];
  for await (const ch of obj.body) parts.push(ch as Buffer);
  return toJpeg(Buffer.concat(parts));
}

/** A take's stored file (a photo's still), or null when it isn't there. */
async function storedBytes(ctx: Ctx, key: string | null): Promise<Buffer | null> {
  if (!key) return null;
  const obj = await ctx.storage.get(key);
  if (!obj) return null;
  const parts: Buffer[] = [];
  for await (const ch of obj.body) parts.push(ch as Buffer);
  return Buffer.concat(parts);
}

/**
 * Takes of the person's studio (any kind with a picture) and uploaded images, as image blocks small enough for Claude to
 * read. A photo take (kind "shot", s_…) shows its still; a video take shows its poster, marked as a video (watch it to
 * see it move), ci_1730e4814e8f.
 */
export async function seePhotos(ctx: Ctx, u: Pick<AuthUser, 'studioId' | 'id' | 'role'>, ids: unknown) {
  if (!Array.isArray(ids) || !ids.length || ids.length > PHOTOS_MAX || !ids.every(x => typeof x === 'string' && (/^[A-Za-z0-9_-]{1,80}$/.test(x) || /\/uploads\/[A-Za-z0-9][A-Za-z0-9._/-]{0,299}$/.test(x)))) {
    throw badRequest(`ids: 1 to ${PHOTOS_MAX} take ids, image upload ids or /uploads/ links`);
  }
  const { refBytes } = await import('../suite/vision.js');
  const blocks: Block[] = [];
  const seen: { id: string; title?: string; video?: true }[] = [];
  for (const id of ids as string[]) {
    const [t0] = await ctx.db.select().from(takes).where(and(eq(takes.id, id), eq(takes.studioId, u.studioId)));
    const t = t0 && canSeeRow(u, t0.userId) ? t0 : undefined; // member privacy: someone else's take is not found
    if (!t) {
      // Not a take: an uploaded image (a chat attachment, a reference) or a studio picture link.
      const up = await otherPhoto(ctx, u, id);
      blocks.push({ type: 'text', text: id }, { type: 'image', data: up.toString('base64'), mimeType: 'image/jpeg' });
      seen.push({ id });
      continue;
    }
    const name = `${id}${t.title ? ` · ${t.title}` : ''}${t.label ? ` · ${t.label}` : ''}`;
    if (t.kind !== 'shot') {
      // A video take: its poster, said plainly to be a video.
      const poster = t.thumb ? await refBytes(ctx, t.thumb as ImageRef).catch(() => null) : null;
      if (!poster) throw badRequest(`${id} is a video with no poster picture: watch it instead`);
      blocks.push({ type: 'text', text: `${name} · VIDEO: this is its poster frame only; watch it instead to see the video` },
        { type: 'image', data: (await toJpeg(poster)).toString('base64'), mimeType: 'image/jpeg' });
      seen.push({ id, title: t.title ?? undefined, video: true });
      continue;
    }
    const still = await storedBytes(ctx, t.mediaKey) ?? (t.thumb ? await refBytes(ctx, t.thumb as ImageRef).catch(() => null) : null);
    if (!still) throw new ApiError(409, 'not_ready', t.mediaKey ? `${id}: the image hasn't arrived yet` : `${id} has no image yet`);
    blocks.push({ type: 'text', text: name }, { type: 'image', data: (await toJpeg(still)).toString('base64'), mimeType: 'image/jpeg' });
    seen.push({ id, title: t.title ?? undefined });
  }
  return { mcpContent: blocks, structuredContent: { photos: seen } };
}
