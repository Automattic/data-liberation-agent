import { describe, expect, it } from 'vitest';
import { detectFromUrl } from '../../lib/detect-platform/detect-platform.js';
import { platformNavigationHeaders, resolveEntryUrl } from '../../platform/registry.js';
import '../../platform/builtins.js';
import { claudeArtifactFrameEntry, isClaudeArtifactShareUrl } from './entry.js';
import { claudeArtifactAdapter, withoutFrameRuntime } from './index.js';

const FRAME = 'https://244c02bb-0f7f-493b-af6d-d9ddc87ed127.frame.claudeusercontent.com';

describe( 'Claude artifact share links', () => {
	it.each( [
		[ 'https://claude.ai/artifact/5Uxn7E72hyGUS6pePcDBYi', true ],
		[ 'https://claude.ai/artifact/5Uxn7E72hyGUS6pePcDBYi/', true ],
		[ 'https://claude.ai/artifact/5Uxn7E72hyGUS6pePcDBYi#section', true ],
		[ 'https://claude.ai/code/artifact/244c02bb-0f7f-493b-af6d-d9ddc87ed127/', true ],
		[ 'https://claude.ai/public/artifacts/244c02bb-0f7f-493b-af6d-d9ddc87ed127', true ],
		[ 'http://claude.ai/artifact/5Uxn7E72hyGUS6pePcDBYi', false ],
		[ 'https://claude.ai:8443/artifact/5Uxn7E72hyGUS6pePcDBYi', false ],
		[ 'https://claude.ai/artifact/', false ],
		[ 'https://claude.ai/artifact/5Uxn7E72hyGUS6pePcDBYi/edit', false ],
		[ 'https://claude.ai/artifact/0OIl0OIl0OIl', false ],
		[ 'https://claude.ai/code/artifact/not-a-uuid', false ],
		[ 'https://claude.ai/public/artifacts/5Uxn7E72hyGUS6pePcDBYi', false ],
		[ 'https://claude.ai/chat/244c02bb-0f7f-493b-af6d-d9ddc87ed127', false ],
		[ 'https://claude.ai/', false ],
		[ 'https://www.claude.ai/artifact/5Uxn7E72hyGUS6pePcDBYi', false ],
		[ 'https://claude.ai.evil.test/artifact/5Uxn7E72hyGUS6pePcDBYi', false ],
		[ 'https://evilclaude.ai/artifact/5Uxn7E72hyGUS6pePcDBYi', false ],
		[ 'https://acme.com/artifact/5Uxn7E72hyGUS6pePcDBYi', false ],
	] )( '%s → %s', ( url, claimed ) => {
		expect( isClaudeArtifactShareUrl( new URL( url ) ) ).toBe( claimed );
	} );

	it( 'leaves links no platform claims unchanged without loading anything', async () => {
		await expect( resolveEntryUrl( 'https://claude.ai/' ) ).resolves.toBe( 'https://claude.ai/' );
		await expect( resolveEntryUrl( 'https://acme.com/artifact/5Uxn7E72hyGUS6pePcDBYi' ) ).resolves.toBe( 'https://acme.com/artifact/5Uxn7E72hyGUS6pePcDBYi' );
	} );
} );

describe( 'Claude artifact frame entry', () => {
	it.each( [
		[ `${ FRAME }/_f/1796636507-e3dd/?__frame_v=manifest.a2e00d465e499423.json&__frame_reload=1`, `${ FRAME }/_f/1796636507-e3dd/` ],
		[ `${ FRAME }/_f/1796636507-e3dd/`, `${ FRAME }/_f/1796636507-e3dd/` ],
		[ `${ FRAME }/_f/1796636507-e3dd/app.html?__frame_v=m.json&tab=2#top`, `${ FRAME }/_f/1796636507-e3dd/app.html?tab=2` ],
	] )( 'takes the viewer’s frame navigation %s', ( url, entry ) => {
		expect( claudeArtifactFrameEntry( url ) ).toBe( entry );
	} );

	it.each( [
		`${ FRAME }/_warmup`,
		`${ FRAME }/_runtime/_transforms.C6oubVnt.js`,
		`${ FRAME }/_f/`,
		`http://244c02bb-0f7f-493b-af6d-d9ddc87ed127.frame.claudeusercontent.com/_f/1796636507-e3dd/`,
		'https://244c02bb-0f7f-493b-af6d-d9ddc87ed127-top.frame.claudeusercontent.com/_f/1796636507-e3dd/',
		'https://frame.claudeusercontent.com.evil.test/_f/1796636507-e3dd/',
		'https://claude.ai/code/frame/244c02bb-0f7f-493b-af6d-d9ddc87ed127',
		'not a url',
	] )( 'ignores %s', ( url ) => {
		expect( claudeArtifactFrameEntry( url ) ).toBeUndefined();
	} );

	it( 'detects the frame origin, and only the frame origin', () => {
		expect( detectFromUrl( `${ FRAME }/_f/1796636507-e3dd/portfolio.html` ) ).toBe( 'claude-artifact' );
		expect( detectFromUrl( 'https://claude.ai/artifact/5Uxn7E72hyGUS6pePcDBYi' ) ).not.toBe( 'claude-artifact' );
		expect( detectFromUrl( 'https://244c02bb-0f7f-493b-af6d-d9ddc87ed127-top.frame.claudeusercontent.com/' ) ).not.toBe( 'claude-artifact' );
	} );

	it( 'scopes routes to the artifact version', () => {
		expect( claudeArtifactAdapter.routeScope!( `${ FRAME }/_f/1796636507-e3dd/` ) ).toEqual( {
			origin: FRAME, pathPrefixes: [ '/_f/1796636507-e3dd' ], ignoredQueryParams: [ '__frame_v', '__frame_reload' ],
		} );
		expect( () => claudeArtifactAdapter.routeScope!( `${ FRAME }/_warmup` ) ).toThrow( /published version/ );
	} );

	it( 'requests frame-origin documents the way the viewer’s iframe does', () => {
		expect( platformNavigationHeaders( `${ FRAME }/_f/1796636507-e3dd/about.html` ) ).toEqual( { 'sec-fetch-dest': 'iframe' } );
		expect( platformNavigationHeaders( 'https://claude.ai/artifact/5Uxn7E72hyGUS6pePcDBYi' ) ).toBeUndefined();
		expect( platformNavigationHeaders( 'https://example.com/' ) ).toBeUndefined();
	} );

	it( 'removes the frame runtime from serialized documents', () => {
		const html = '<html><head><!-- frame-runtime --><script>window.__FRAME_PREAMBLE={"v":1}</script><script>(function(){})()</script><!-- /frame-runtime -->\n<title>Portfolio</title></head><body><script>authored()</script></body></html>';
		expect( withoutFrameRuntime( html ) ).toBe( '<html><head>\n<title>Portfolio</title></head><body><script>authored()</script></body></html>' );
		expect( withoutFrameRuntime( '<p>no runtime</p>' ) ).toBe( '<p>no runtime</p>' );
	} );
} );
