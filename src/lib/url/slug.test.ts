import { describe, it, expect } from 'vitest';
import { claimSlug } from './index.js';

describe('claimSlug', () => {
  it('returns the base on first use, suffixes on collision', () => {
    const seen = new Map<string, number>();
    expect(claimSlug('contact', seen)).toBe('contact');
    expect(claimSlug('contact', seen)).toBe('contact-2');
    expect(claimSlug('contact', seen)).toBe('contact-3');
    expect(claimSlug('about', seen)).toBe('about');
  });
});
