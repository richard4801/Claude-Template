// Bring your own provider · a readable name for a model whose provider gives none (owner 2026-11-28: WaveSpeed rows
// showed "sand-ai/magi-2/reference-to-video" twice). The model part prettified, then the task in title case:
// "MAGI-2 · Reference to Video", "Seedance 2.5 · Image to Video". Known brands keep their own casing.

/** Whole model names spelled their own way. */
const WHOLE: Record<string, string> = { 'magi-2': 'MAGI-2', 'magi-1': 'MAGI-1', 'z-image': 'Z-Image', 'gpt-image-1': 'GPT Image 1', 'nano-banana': 'Nano Banana' };
/** Words spelled their own way. */
const WORDS: Record<string, string> = {
  magi: 'MAGI', ltx: 'LTX', wan: 'Wan', happywan: 'HappyWan', happyhorse: 'HappyHorse', kling: 'Kling', veo: 'Veo', seedance: 'Seedance', seedream: 'Seedream', hailuo: 'Hailuo', minimax: 'MiniMax',
  flux: 'FLUX', sdxl: 'SDXL', sd: 'SD', hunyuan: 'Hunyuan', qwen: 'Qwen', pixverse: 'PixVerse', vidu: 'Vidu', gpt: 'GPT', grok: 'Grok', sora: 'Sora',
  runway: 'Runway', luma: 'Luma', ray: 'Ray', omni: 'Omni', ai: 'AI', hd: 'HD', '4k': '4K', '2k': '2K', '1080p': '1080p', '720p': '720p', '480p': '480p',
  t2v: 'T2V', i2v: 'I2V', v2v: 'V2V', t2i: 'T2I', i2i: 'I2I', lora: 'LoRA', ip: 'IP', id: 'ID', mmaudio: 'MMAudio', infinitetalk: 'InfiniteTalk',
};
/** Tasks: a segment like these is the task (last), not part of the model's name. */
const TASK_RE = /^([a-z]+-to-[a-z]+(-[a-z]+)?|edit|video-edit|image-edit|edit-plus|extend|video-extend|upscale|upscaler|inpaint|outpaint|lipsync|lip-sync|motion-control|first-last-frame|image-reference|video-reference|turbo|fast|pro|std|standard)$/;
const SMALL = new Set(['to', 'and', 'of', 'a', 'an', 'the', 'in', 'on', 'with']);

const word = (w: string) => WORDS[w] ?? (/^v\d/.test(w) ? w : /^\d/.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1));
/** "seedance-2.5" → "Seedance 2.5", "kling-v2.6" → "Kling v2.6", "magi-2" → "MAGI-2". */
export function prettyModelPart(s: string) {
  const k = s.toLowerCase();
  if (WHOLE[k]) return WHOLE[k]!;
  return k.split(/[-_]+/).filter(Boolean).map(word).join(' ');
}
/** "reference-to-video" → "Reference to Video". */
export function prettyTask(s: string) {
  return s.toLowerCase().split(/[-_]+/).filter(Boolean).map((w, i) => (i > 0 && SMALL.has(w) ? w : word(w))).join(' ');
}

/** A readable name from a model id: "owner/model[/variant…]/task" → "Model Variant · Task". */
export function nameFromRef(ref: string) {
  const parts = ref.split('/').filter(Boolean);
  if (parts.length <= 1) return prettyModelPart(parts[0] ?? ref);
  const rest = parts.slice(1); // the owner (sand-ai, bytedance, wavespeed-ai…) is left out
  const last = rest.at(-1)!.toLowerCase();
  const task = rest.length > 1 && TASK_RE.test(last) ? rest.pop()! : null;
  const model = rest.map(prettyModelPart).join(' ');
  return task ? `${model} · ${prettyTask(task)}` : model;
}

/**
 * The provider's name when it gives one, else one made from the id (empty, or the whole id again). A bare model name
 * (Replicate's "flux-dev") is the provider's own name and is kept.
 */
export function friendlyName(ref: string, name: string | null | undefined) {
  const n = (name ?? '').trim();
  if (!n || n.toLowerCase() === ref.toLowerCase()) return nameFromRef(ref).slice(0, 120);
  return brandCase(n).slice(0, 120);
}

/** Brands spelled in mixed case, fixed wherever a name carries them as a whole word ("Happywan" → "HappyWan"). */
const BRANDS = ['HappyWan', 'HappyHorse', 'MiniMax', 'PixVerse', 'InfiniteTalk', 'MMAudio'];
const BRAND_RE = new RegExp(`(?<![A-Za-z0-9])(${BRANDS.join('|')})(?![A-Za-z0-9])`, 'gi');
/**
 * A name with those brands in their own casing (owner 2026-12-08: WaveSpeed names it "Happywan"). Used for names a
 * provider gives and names already stored, so rows added earlier show right without a migration.
 */
export function brandCase(name: string) {
  return name.replace(BRAND_RE, w => BRANDS.find(b => b.toLowerCase() === w.toLowerCase())!);
}
