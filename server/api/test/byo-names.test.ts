// Readable names for owner-added models: brands keep their own casing whether MUSE makes the name from the id, the
// provider gives one ("Happywan Motion Control", as WaveSpeed writes it), or it was stored earlier (owner 2026-12-08).
import { describe, expect, it } from 'vitest';
import { brandCase, friendlyName, nameFromRef } from '../src/byo/names.js';

describe('brand casing in custom model names', () => {
  it('from the id', () => {
    expect(nameFromRef('alibaba/happywan/motion-control')).toBe('HappyWan · Motion Control');
    expect(nameFromRef('alibaba/happywan-prime/motion-control')).toBe('HappyWan Prime · Motion Control');
    expect(nameFromRef('alibaba/happyhorse/image-to-video')).toBe('HappyHorse · Image to Video');
  });
  it('a name the provider gives, or one stored earlier', () => {
    expect(friendlyName('alibaba/happywan/motion-control', 'Happywan · Motion Control')).toBe('HappyWan · Motion Control');
    expect(friendlyName('x/happyhorse-1', 'Happyhorse 1.0 Pro')).toBe('HappyHorse 1.0 Pro');
    expect(brandCase('Happywan Prime · Motion Control')).toBe('HappyWan Prime · Motion Control');
    expect(brandCase('HAPPYWAN, minimax and pixverse')).toBe('HappyWan, MiniMax and PixVerse');
  });
  it('only whole words; other names untouched', () => {
    expect(brandCase('Happywanderer')).toBe('Happywanderer');
    expect(brandCase('my-happywan2')).toBe('my-happywan2');
    expect(friendlyName('black-forest-labs/flux-dev', 'flux-dev')).toBe('flux-dev');
  });
});
