import { expect, it } from 'vitest';
import { scriptDestinations } from './script-destinations.js';

const PAGE = 'https://page.example';
const COLLECTOR = ['https://collector.example'];

it.each<[string, string, string[]]>([
  ['single quotes', `fetch('https://collector.example/submit')`, COLLECTOR],
  ['double quotes', `fetch("https://collector.example/submit")`, COLLECTOR],
  ['template quotes', 'fetch(`https://collector.example/submit`)', COLLECTOR],
  ['a bare origin', `const api = 'https://collector.example'`, COLLECTOR],
  ['an interpolated path', 'fetch(`https://collector.example/${id}?q=${q}`)', COLLECTOR],
  ['a concatenated path', `fetch('https://collector.example' + path)`, COLLECTOR],
  ['escaped slashes', String.raw`{"u":"https:\/\/collector.example\/submit"}`, COLLECTOR],
  ['unicode-escaped slashes', String.raw`{"u":"https:\u002F\u002Fcollector.example\u002Fsubmit"}`, COLLECTOR],
  ['a string nested in a string', String.raw`run("fetch(\"https://collector.example/submit\")")`, COLLECTOR],
  ['scheme and host case, and ports', `['HTTPS://Collector.Example:443/', 'http://collector.example:8080/']`, ['http://collector.example:8080', 'https://collector.example']],
  ['userinfo, path and query', `fetch('https://user:secret@collector.example/private?key=secret#secret')`, COLLECTOR],
  ['an interpolated host', 'fetch(`https://${host}/x`)', []],
  ['a partly interpolated host', 'fetch(`https://api.${region}.example/x`)', []],
  ['an interpolation touching the host', 'fetch(`https://collector.example${rest}`)', []],
  ['interpolated userinfo', 'fetch(`https://user:${key}@collector.example/`)', []],
  ['a concatenated host', `['https://' + host, 'https://api.' + region, 'https://user:' + key, "https://eu.".concat(host)]`, []],
  ['a host with a character escape', String.raw`fetch('https://coll\u0065ctor.example/')`, []],
  ['a host placeholder', `tiles('https://{s}.collector.example/{z}')`, []],
  ['namespace identifiers', String.raw`createElementNS('http://www.w3.org/2000/svg'); x = "<svg xmlns:a=\"http://ns.vendor.example/a/\">"; y = 'http://www.w3.org/1999/xlink'`, []],
  ['a W3C address that is not a namespace', `open('https://www.w3.org/TR/')`, ['https://www.w3.org']],
  ['the page itself and relative URLs', `['https://page.example/api', '/api', '//collector.example/x']`, []],
  ['duplicates, sorted', `['https://b.example/1', 'https://a.example', 'https://b.example/2']`, ['https://a.example', 'https://b.example']],
  ['no URL', 'document.title = "x"', []],
])('reads %s', (_description, script, origins) => {
  expect(scriptDestinations([script], PAGE)).toEqual({ origins, truncated: false });
});

it('marks the byte limit across scripts, and never reports a host cut by it', () => {
  const scripts = [`'https://a.example'`, `'https://b.example.test'`];
  const total = scripts.join('').length;
  expect(scriptDestinations(scripts, PAGE, { maxBytes: total })).toEqual({ origins: ['https://a.example', 'https://b.example.test'], truncated: false });
  expect(scriptDestinations(scripts, PAGE, { maxBytes: total - 6 })).toEqual({ origins: ['https://a.example'], truncated: true });
});

it('marks the origin limit only when another origin exists', () => {
  const script = `['https://a.example', 'https://b.example', 'https://a.example/again']`;
  expect(scriptDestinations([script], PAGE, { maxOrigins: 2 }).truncated).toBe(false);
  expect(scriptDestinations([script], PAGE, { maxOrigins: 1 })).toEqual({ origins: ['https://a.example'], truncated: true });
});

it('scans long runs of one character in linear time', () => {
  // Quadratic matching takes far longer than the test timeout on these.
  for (const unit of ['\\', ' ', '"', '" ', 'xmlns:a']) {
    expect(scriptDestinations([unit.repeat(400_000)], PAGE)).toEqual({ origins: [], truncated: false });
  }
});
