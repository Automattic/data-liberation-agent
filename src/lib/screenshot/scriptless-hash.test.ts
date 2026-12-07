import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { finalizeBoxTreeHashes } from './box-tree.js';
import { scriptlessHash } from './scriptless-hash.js';

// Digests from Blocks Engine's `BoxTree::scriptlessHash()` (php-transformer), the consumer
// that binds `scriptless_source_hash`. Each case is the document's base64 bytes.
const BLOCKS_ENGINE_VECTORS: Array<[string, string, string]> = [
	["raw script body", 'PHA+YTwvcD48c2NyaXB0PmlmIChhIDwgYikge308L3NjcmlwdD48cD5iPC9wPg==', 'a7a88547f8f0ff75d4c85d2922caf0c67da10a8d3ce1a296e1f166a3ef19b047'],
	["style hides tag examples", 'PHN0eWxlPmE6OmFmdGVye2NvbnRlbnQ6IjxzY3JpcHQ+In08L3N0eWxlPjxwPng8L3A+', '41616ce3adbd62c5adbfa8ff62638c02c442e637f59f833674140b41448cf249'],
	["case and quoted >", 'PHA+YTwvcD48U0NSSVBUIGRhdGEteD0iYT5iIiBzcmM9eC5qcz48L1NDUklQVCA+PHNjcmlwdD4xPC9zY3JpcHRcdD48cD5iPC9wPg==', '29c9eadd3c73b9b92844dd90a073474956199e5fb87d241c9b2cf8f675c113a3'],
	["script preload links", 'PGxpbmsgcmVsPSJwcmVsb2FkIiBhcz0ic3R5bGUiIGhyZWY9ImEuY3NzIj48bGluayByZWw9IlByZWxvYWQiIGFzPSIgU2NyaXB0ICIgaHJlZj0iYS5qcyI+PGxpbmsgcmVsPSJtb2R1bGVwcmVsb2FkIHN0eWxlc2hlZXQiIGhyZWY9Im0uanMiPjxsaW5rIHJlbD1zdHlsZXNoZWV0IGhyZWY9cy5jc3M+', '3b0c3ab072efae0ca4403a77b88b5b647f1cb8aa79c73b0a84f81fb63d9ec965'],
	["comments and declarations", 'PCFkb2N0eXBlIGh0bWw+PD94bWwgdmVyc2lvbj0iMS4wIj8+PCEtLSBhIDxzY3JpcHQ+eDwvc2NyaXB0PiAtLT48cD5iPC9wPjwhLS0gdW50ZXJtaW5hdGVk', '791e1f9a6f8290583084f671bbbab3be8af0f80660be91543b6650a709097a7a'],
	["noscript raw text", 'PG5vc2NyaXB0PjxzY3JpcHQ+eDwvc2NyaXB0PjxpbWcgc3JjPWE+PC9ub3NjcmlwdD48cD5jPC9wPg==', 'f229650c7c44062a14253a5c084e6d0b7711954544f76c5bd19a807cc7dd8c71'],
	["unterminated script", 'PHA+YTwvcD48c2NyaXB0Pm5ldmVyIGNsb3NlZA==', 'cf912a53459d527e0f583ccea943a36a8b4a5ed6a2307fd05f9bac75c439eab2'],
	["non-ascii", 'PHA+Y2Fmw6k8L3A+PHNjcmlwdD52YXIgcz0nw7wnOzwvc2NyaXB0PjxwPm5hw692ZSDCoHg8L3A+', 'abf51849d62538bb94693662900a889dc5c963c7bd562c747ee9755126d62dbd'],
	["invalid utf-8 bytes", 'PHA+//48L3A+PHNjcmlwdD7DPC9zY3JpcHQ+PHA+gDwvcD4=', 'e192576699d6a4c1ab54aec75abcb10d4c14cfb69cc0d389e591ef8acd4481e6'],
	["nbsp is not tag whitespace", 'PHNjcmlwdMKgc3JjPXg+PC9zY3JpcHQ+PHA+ZDwvcD48c2NyaXB0PmU8L3NjcmlwdD4=', '0eae5b73cfdfbbde01d93fe7f489f902ddbc7dc35986430f66a0ceea4011de06'],
	["boundary", 'PHA+PC9zY3JpcHR4PjwvcD48c2NyaXB0PmE8L3NjcmlwdHM+PC9zY3JpcHQ+PHA+ZjwvcD4=', '28daa295ed1598f1446165621845fa2bd3b0de01214c9558490081997b542fb7'],
];

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

describe('scriptlessHash', () => {
	it.each(BLOCKS_ENGINE_VECTORS)('agrees with Blocks Engine: %s', (_name, base64, digest) => {
		expect(scriptlessHash(Buffer.from(base64, 'base64'))).toBe(digest);
	});

	it('hashes a string as its UTF-8 bytes', () => {
		const html = '<p>café</p><script>x</script>';
		expect(scriptlessHash(html)).toBe(scriptlessHash(Buffer.from(html, 'utf8')));
		expect(scriptlessHash(html)).toBe(sha256('<p>café</p>'));
	});

	it('is unchanged when an importer strips scripts and script preloads', () => {
		const captured = '<!doctype html><html><head><link rel="stylesheet" href="s.css"><link rel="modulepreload" href="/app.js">'
			+ '<script src="/vendor.js"></script><script type="application/json">{"a":"</p>"}</script></head>'
			+ '<body><p data-blocks-engine-node-id="n1">One</p><script>window.t = "<div>";</script>'
			+ '<script data-blocks-engine-capture-native-control-runtime>(function(){})()</script></body></html>';
		const served = captured.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '').replace(/<link rel="modulepreload"[^>]*>/g, '');
		expect(served).not.toContain('<script');
		expect(scriptlessHash(served)).toBe(scriptlessHash(captured));
		expect(sha256(served)).not.toBe(sha256(captured));
	});

	it('binds every other byte', () => {
		const html = '<link rel="stylesheet" href="s.css"><p class="a">One</p>';
		for (const changed of [html.replace('s.css', 't.css'), html.replace('One', 'Uno'), html.replace('class="a"', 'class="b"')])
			expect(scriptlessHash(changed)).not.toBe(scriptlessHash(html));
	});
});

it('writes the scriptless hash beside the source hash when sidecars are finalized', () => {
	const outputDir = mkdtempSync(join(tmpdir(), 'scriptless-hash-'));
	try {
		const id = (value: string) => `data-blocks-engine-node-id="${value}"`;
		const html = `<html ${id('n0')}><head ${id('n1')}></head><body ${id('n2')}><p ${id('n3')}>One</p><script ${id('n4')}>window.a = 1</script></body></html>`;
		const node = (children: string[]) => ({ children, viewports: { desktop: { border_box: { x: 0, y: 0, width: 1, height: 1 }, used_styles: {} } } });
		mkdirSync(join(outputDir, 'html'));
		mkdirSync(join(outputDir, 'box-tree'));
		writeFileSync(join(outputDir, 'html/home.html'), html);
		writeFileSync(join(outputDir, 'box-tree/home.json'), JSON.stringify({ schema: 'blocks-engine/box-tree/v2', source_path: 'html/home.html', source_hash: 'stale', viewports: { desktop: { width: 1, height: 1 } },
			nodes: { n0: node(['n1', 'n2']), n1: node([]), n2: node(['n3', 'n4']), n3: node([]), n4: node([]) } }));
		finalizeBoxTreeHashes(outputDir);
		const tree = JSON.parse(readFileSync(join(outputDir, 'box-tree/home.json'), 'utf8'));
		expect(tree.source_hash).toBe(sha256(html));
		expect(tree.scriptless_source_hash).toBe(sha256(html.replace(/<script[^>]*>[^<]*<\/script>/, '')));
	} finally {
		rmSync(outputDir, { recursive: true, force: true });
	}
});
