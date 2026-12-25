import { describe, expect, it } from 'vitest';
import { documentRequestUrl, normalizedUrl, urlSpellingKey } from './route-key.js';
import { dedupeRouteInventory } from '../route-budget.js';

describe('discovery route identity', () => {
  it('merges slash, fragment and tracking variants without changing the retained spelling', () => {
    const first = 'https://site.test/about/';
    expect(dedupeRouteInventory([first, 'https://site.test/about', `${first}#team`, `${first}?utm_source=menu`])).toEqual([first]);
    expect(dedupeRouteInventory(['https://site.test/about', first])).toEqual(['https://site.test/about']);
    expect(normalizedUrl('https://site.test/')).toBe('https://site.test/');
  });

  it('merges parameter order variants, keeping repeated parameters in order and values as written', () => {
    const first = 'https://site.test/list?tag=2&q=a%20b&tag=1&flag';
    expect(dedupeRouteInventory([first, 'https://site.test/list?flag&q=a%20b&tag=2&tag=1'])).toEqual([first]);
    expect(normalizedUrl(first)).toBe('https://site.test/list?flag&q=a%20b&tag=2&tag=1');
    const repeated = ['https://site.test/list?tag=1&tag=2', 'https://site.test/list?tag=2&tag=1'];
    expect(dedupeRouteInventory(repeated)).toEqual(repeated);
  });

  it('keeps origins, semantic queries, case and interior slashes distinct', () => {
    const urls = ['https://site.test/about', 'https://other.test/about/', 'http://site.test/about/',
      'https://site.test/about/?lang=en', 'https://site.test/about?lang=fr',
      'https://site.test/About', 'https://site.test/a//b', 'https://site.test/a/b'];
    expect(dedupeRouteInventory(urls)).toEqual(urls);
  });

  it.each([
    ['/a%3a.html', '/a:.html'],
    ['/%41%7a%30%2d%2e%5f%7e%21%24%26%27%28%29%2a%2b%2c%3b%3d%3a%40', '/Az0-._~!$&\'()*+,;=:@'],
    ['/a%2fb%3fc%23d%25%20%5b%5d%c3%a9', '/a%2Fb%3Fc%23d%25%20%5B%5D%C3%A9'],
  ])('canonicalizes path encoding %s to %s', (path, canonical) => {
    expect(normalizedUrl(`https://site.test${path}`)).toBe(`https://site.test${canonical}`);
  });

  it('does not change the actual network request address', () => {
    expect(documentRequestUrl('https://site.test/about/?lang=en#team')).toBe('https://site.test/about/?lang=en');
  });
});

describe('resource spelling identity', () => {
  it('shares one key across raw, upper-case and lower-case escapes', () => {
    const keys = ['é 1.png?q=é', '%C3%A9%201.png?q=%C3%A9', '%c3%a9%201.png?q=%c3%a9'].map(name => urlSpellingKey(`https://site.test/${name}`));
    expect(new Set(keys).size).toBe(1);
  });

  it('keeps literal, escaped and invalid percent signs, separators and queries distinct', () => {
    const names = ['50%.png', '50%25.png', '50%2525.png', '50%2%35.png', '50%zz.png', 'a+b.png', 'a%2Bb.png', 'a/b.png', 'a%2Fb.png', 'a.png', 'a.png?v=1', 'a.png/'];
    expect(new Set(names.map(name => urlSpellingKey(`https://site.test/${name}`))).size).toBe(names.length);
  });
});
