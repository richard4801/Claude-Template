// Per-vendor money (owner 2026-12-08). Every run is paid from one of the owner's vendor accounts; a member's credit is
// assigned per vendor ("$10 on WaveSpeed"). This file names the vendors and says which vendor a run bills.
import { eq } from 'drizzle-orm';
import type { Ctx } from '../ctx.js';
import { byoModels, byoProviders } from '../db/schema.js';
import { swapEngineById } from '../engines/purposes.js';

export const VENDORS = ['replicate', 'fal', 'higgsfield', 'wavespeed', 'muapi', 'runpod', 'anthropic', 'assemblyai', 'gemini'] as const;
export type Vendor = (typeof VENDORS)[number];
export const VENDOR_NAMES: Record<Vendor, string> = {
  replicate: 'Replicate', fal: 'fal', higgsfield: 'Higgsfield', wavespeed: 'WaveSpeed', muapi: 'Muapi', runpod: 'RunPod',
  anthropic: 'Claude (Anthropic)', assemblyai: 'AssemblyAI', gemini: 'Google Gemini',
};
export const isVendor = (v: unknown): v is Vendor => typeof v === 'string' && (VENDORS as readonly string[]).includes(v);
/** A provider name as the engines use it (suite registry, image engines, swap engines), or null when it bills no vendor. */
export const asVendor = (p: string | null | undefined): Vendor | null => (isVendor(p) ? p : null);

/** A custom (owner-added) model's vendor: the kind of the provider account it runs on. */
export async function byoVendor(ctx: Pick<Ctx, 'db'>, modelId: string | null | undefined): Promise<Vendor | null> {
  if (!modelId) return null;
  const [r] = await ctx.db.select({ kind: byoProviders.kind }).from(byoModels).innerJoin(byoProviders, eq(byoProviders.id, byoModels.providerId)).where(eq(byoModels.id, modelId));
  return asVendor(r?.kind);
}

/** A provider + model as the suite plans and image selections name them ("byo" resolves to the custom model's account). */
export async function vendorOf(ctx: Pick<Ctx, 'db'>, provider: string | null | undefined, model?: string | null): Promise<Vendor | null> {
  if (provider === 'byo') return byoVendor(ctx, model);
  return asVendor(provider);
}

/**
 * The vendor a render job bills, from its request: suite shots by their plan's provider, the hosted swap line by the
 * swap engine's provider (Replicate unless it routes to Higgsfield), everything else on our GPU (RunPod).
 */
export async function jobVendor(ctx: Pick<Ctx, 'db'>, row: { kind?: string; request?: Record<string, any> | null; stats?: unknown }): Promise<Vendor | null> {
  const r = row.request ?? {};
  if (r.engine === 'photo') return null; // a photo job's stills are billed by their own photo bill
  if (r.engine === 'suite') {
    const plan = (row.stats as { suite?: { plan?: { provider?: string; modelId?: string } } } | null)?.suite?.plan;
    return vendorOf(ctx, plan?.provider, plan?.modelId);
  }
  if (r.engine === 'replicate') {
    return typeof r.swapEngine === 'string' && swapEngineById(r.swapEngine)?.runs === 'higgsfield' ? 'higgsfield' : 'replicate';
  }
  return 'runpod'; // h3 / viggle / upscale / lora-train run on our GPU pods
}

/** The vendor a studio's image step bills (its image engine, or the step's model override). */
export async function imageVendor(ctx: Pick<Ctx, 'db' | 'images'>, studioId: string, models?: Record<string, unknown> | null): Promise<Vendor | null> {
  const sel = await ctx.images.selection(studioId, null, (models ?? null) as never).catch(() => null);
  return vendorOf(ctx, sel?.provider, sel?.model);
}
