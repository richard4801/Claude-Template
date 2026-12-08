// One photo action's money (plans/api.md "App clean-up" §3): hold an estimate at start, settle to the exact sum of what
// the engine charged, or release it all when the action fails (anything already billed for photos that were thrown
// away goes on a studio overhead row, so the studio balance stays true to real spending).
import type { Ctx } from '../ctx.js';
import type { Who } from '../money/money.js';
import { vendorOf, type Vendor } from '../money/vendors.js';
import type { EngineSelection } from './engines.js';
import type { StepOverrides } from './steps.js';

/** Per-vendor money: the vendor the photos bill (given, else the image engine this action uses: the override, else the studio's). */
export type BillVendor = { vendor?: Vendor | null; override?: Partial<EngineSelection> | null; models?: StepOverrides | null };

export class PhotoBill {
  /** Exact cost of the photos that were kept. */
  spent = 0;
  /** Billed by the engine for photos that were thrown away. */
  wasted = 0;
  private holdTokens = 0;
  /** The hold this action took (a photo job saves it, so a restart can give it back). */
  get held() { return { refId: this.refId, holdTokens: this.holdTokens, estimate: this.estimate }; }
  private done = false;
  /** The vendor account these photos bill (decided at start). */
  vendor: Vendor | null = null;
  constructor(private ctx: Ctx, private who: Who, readonly refId: string, readonly estimate: number, readonly note: string, private bv: BillVendor = {}) {}

  /** Holds the estimate (caps and wallet checked first; a member's credit on the image engine's vendor first). */
  async start() {
    this.vendor = this.bv.vendor !== undefined ? this.bv.vendor : await this.engineVendor();
    if (this.estimate > 0) this.holdTokens = await this.ctx.money.hold(this.who, this.refId, this.estimate, { perJob: false, note: `${this.note} · hold`, vendor: this.vendor });
    return this;
  }
  private async engineVendor() {
    const sel = await this.ctx.images.selection(this.who.studioId, this.bv.override ?? null, this.bv.models ?? null).catch(() => null);
    return vendorOf(this.ctx, sel?.provider, sel?.model);
  }
  /** Whether every cost added is what the vendor reported it charged (else the action settles marked estimated). */
  private allActual = true;
  add(usd: number, actual = false) { this.spent += Math.max(0, usd); if (!actual) this.allActual = false; }
  waste(usd: number) { this.wasted += Math.max(0, usd); }
  /** Images first recorded as wasted that the action keeps after all (a partial result): charged, not overhead. */
  keep(usd: number) { const k = Math.min(this.wasted, Math.max(0, usd)); this.wasted -= k; this.spent += k; }

  /** The action finished: settle to what the kept photos cost. */
  async finish() {
    if (this.done) return;
    this.done = true;
    // The vendor's own charges when it reported every one (marked actual); else the sum of the engine's per-photo prices
    // (MUSE's price list for it), marked estimated.
    if (this.holdTokens || this.spent > 0) await this.ctx.money.settle(this.who.studioId, this.who.id, this.refId, this.holdTokens, this.spent, this.note,
      { vendor: this.vendor, estimated: !(this.allActual && this.spent > 0) });
    if (this.wasted > 1e-9) await this.ctx.money.overhead(this.who.studioId, this.wasted, `Photos that didn't finish · ${this.note}`);
  }

  /** The action failed: the member isn't charged. */
  async fail() {
    if (this.done) return;
    this.done = true;
    if (this.holdTokens) await this.ctx.money.release(this.who.studioId, this.who.id, this.refId, this.holdTokens, `${this.note} · failed`);
    const lost = this.spent + this.wasted;
    if (lost > 1e-9) await this.ctx.money.overhead(this.who.studioId, lost, `Photos that didn't finish · ${this.note}`);
  }
}
