// Bring your own provider · "Use for" (owner 2026-11-28): "I can pick a model I want and add it to whichever mode I want,
// like Swap". An added model has a set of uses, chosen from the MUSE purposes its inputs can serve (read from its schema
// by classify.ts). Each use says whether the model can do it and, when not, why in plain words. A model joins a mode's
// picker (/v1/engines?purpose=…) only for the uses that are on. Stored on the model's analysis (jsonb, no migration).
import type { Analysis, Kind } from './classify.js';
import { PURPOSE_INFO, type Purpose } from '../engines/purposes.js';

export const VIDEO_USES = ['shot', 'swap', 'extend'] as const satisfies readonly Purpose[];
export const IMAGE_USES = ['photo', 'outfit', 'character', 'plate'] as const satisfies readonly Purpose[];
export type Use = (typeof VIDEO_USES)[number] | (typeof IMAGE_USES)[number];
export const USES: readonly Use[] = [...VIDEO_USES, ...IMAGE_USES];
export const isUse = (v: unknown): v is Use => typeof v === 'string' && (USES as readonly string[]).includes(v);
/** What each use means to the owner (the Settings screen's line under the switch). */
export const USE_INFO: Record<Use, { label: string; detail: string }> = {
  shot: { label: PURPOSE_INFO.shot.label, detail: 'New videos from words, a start frame or reference pictures (also Storyboard, UGC and Recreate fills)' },
  swap: { label: 'Swap', detail: 'The clip goes in as its video, the person’s pictures as its images: same moves, her look' },
  extend: { label: PURPOSE_INFO.extend.label, detail: 'A longer take: the clip’s last frame as its start image' },
  photo: { label: PURPOSE_INFO.photo.label, detail: 'Photos from words (and references)' },
  outfit: { label: PURPOSE_INFO.outfit.label, detail: 'Outfit sets: her pictures go in so her look stays' },
  character: { label: PURPOSE_INFO.character.label, detail: 'Character sheet angles: her pictures go in so she stays herself' },
  plate: { label: PURPOSE_INFO.plate.label, detail: 'Background plates from words' },
};

type Row = { analysis: Analysis; kind: Kind | null };
export type UseFit = { use: Use; capable: boolean; why: string | null };

/** Whether the model can serve `use`, and why not. */
export function useFit(r: Row, use: Use): UseFit {
  const a = r.analysis, m = a.map;
  const no = (why: string): UseFit => ({ use, capable: false, why });
  const yes: UseFit = { use, capable: true, why: null };
  const video = (VIDEO_USES as readonly string[]).includes(use);
  if (video && r.kind !== 'video') return no('Only video models make videos');
  if (!video && r.kind !== 'image') return no('Only image models make pictures');
  switch (use) {
    case 'shot':
      if (a.videoRequired) return no('It needs a source video, so it can’t make shots on its own');
      if (!m.prompt) return no('It takes no prompt');
      return yes;
    case 'swap':
      if (!m.video) return no('It takes no video input, so it can’t follow the clip');
      if (!m.referenceImages && !m.startImage) return no('It takes no image input for the person’s pictures');
      return yes;
    case 'extend':
      if (a.videoRequired) return no('It needs a source video of its own');
      if (!m.startImage) return no('It takes no start image, so it can’t continue a clip');
      if (!m.prompt) return no('It takes no prompt');
      return yes;
    case 'photo':
      return m.prompt ? yes : no('It takes no prompt');
    case 'outfit': case 'character':
      if (!m.prompt) return no('It takes no prompt');
      if (!m.referenceImages) return no('It takes no image input, so her look can’t be kept');
      return yes;
    case 'plate':
      if (!m.prompt) return no('It takes no prompt');
      if (a.refsRequired) return no('It needs a picture to work from');
      return yes;
  }
}
export const usesFor = (k: Kind | null): readonly Use[] => (k === 'video' ? VIDEO_USES : k === 'image' ? IMAGE_USES : []);
export const fitsOf = (r: Row) => usesFor(r.kind).map(u => useFit(r, u));

/** The uses switched on when a model is added: every one it's clearly made for (Extend stays off: it's a bridge, not its job). */
export function defaultUses(r: Row): Use[] {
  return fitsOf(r).filter(f => f.capable && f.use !== 'extend').map(f => f.use);
}

/**
 * The uses that are on. Models added before uses existed: video models make shots (and Swap when switched on), image
 * models serve every image mode, as they did.
 */
export function usesOf(r: Row): Use[] {
  if (Array.isArray(r.analysis.uses)) return r.analysis.uses.filter(isUse).filter(u => usesFor(r.kind).includes(u));
  if (r.kind === 'video') return [...(useFit(r, 'shot').capable ? ['shot' as const] : []), ...(r.analysis.useForSwap ? ['swap' as const] : [])];
  if (r.kind === 'image') return [...IMAGE_USES];
  return [];
}

/** The analysis with these uses (useForSwap kept in step for older readers). */
export const withUses = (a: Analysis, uses: Use[]): Analysis => ({ ...a, uses: [...new Set(uses)], useForSwap: uses.includes('swap') });

/** The Settings view of a model's uses: each with on, capable and why. */
export function usesView(r: Row) {
  const on = new Set(usesOf(r));
  return fitsOf(r).map(f => ({ ...f, on: on.has(f.use), label: USE_INFO[f.use].label, detail: USE_INFO[f.use].detail }));
}
