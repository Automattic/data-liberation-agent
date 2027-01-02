import { describe, expect, it } from 'vitest';
import { profileStylesheetKey } from '../screenshot/profile-stylesheet.js';
import { compareDerivedWithCapture, deriveMemberDocument, runtimeMountSelector, writeTemplateClusters } from './index.js';
import { TEMPLATE_FINGERPRINT_VERSION, templateFingerprint } from './index.js';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TEMPLATE_CLUSTERS_SCHEMA } from '../diagnostics/schemas.js';

describe( 'adapter-declared runtime widget islands', () => {
	const page = ( title: string, widget = 'Like', extra = '' ) => `<body><main id="content"><h1>${ title }</h1><aside id="widget" data-runtime-widget>${ widget }</aside>${ extra }</main></body>`;
	const input = {
		repServerHtml: page( 'First' ),
		repProcessedHtml: page( 'First', '<button>Post not marked as liked</button>1 like.' ),
		memberServerHtml: page( 'Second', 'Like', '<p>Member content</p>' ),
		baseUrl: 'https://fixture.test/',
	};
	it( 'retains a hydrated island inside a replaced subtree', () => {
		const result = deriveMemberDocument( { ...input, runtimeWidgetSelectors: [ '[data-runtime-widget]' ] } );
		expect( result.ok ).toBe( true );
		if ( ! result.ok ) return;
		expect( result.html ).toContain( '<h1>Second</h1>' );
		expect( result.html ).toContain( '<p>Member content</p>' );
		expect( result.html ).toContain( '<button>Post not marked as liked</button>1 like.' );
		expect( result.html ).not.toContain( 'blocks-engine-runtime-island' );
	} );
	it( 'keeps undeclared text changes strict', () => {
		expect( deriveMemberDocument( input ) ).toMatchObject( { ok: false, gate: { code: 'slot_anchor_unmapped' } } );
		expect( deriveMemberDocument( { ...input, runtimeWidgetSelectors: [ '.other-widget' ] } ) ).toMatchObject( { ok: false, gate: { code: 'slot_anchor_unmapped' } } );
	} );
	it( 'does not hide runtime rewrites outside a declared island', () => {
		expect( deriveMemberDocument( { ...input, repProcessedHtml: input.repProcessedHtml.replace( '<h1>First</h1>', '<h1>Runtime rewrite</h1>' ), runtimeWidgetSelectors: [ '[data-runtime-widget]' ] } ) ).toMatchObject( { ok: false, gate: { code: 'slot_anchor_unmapped' } } );
	} );
	it( 'fails closed when a declared island cannot be mapped', () => {
		expect( deriveMemberDocument( { ...input, repProcessedHtml: '<body><main id="content"><h1>First</h1></main></body>', runtimeWidgetSelectors: [ '[data-runtime-widget]' ] } ) ).toMatchObject( { ok: false, gate: { code: 'slot_anchor_unmapped' } } );
	} );
	it( 'exempts only declared islands from verification', () => {
		const derived = page( 'Second', '<img src="/representative.jpg">13 likes' );
		const real = page( 'Second', '<img src="/member.jpg">2 likes' );
		expect( compareDerivedWithCapture( { derivedHtml: derived, realHtml: real, baseUrl: input.baseUrl } ) ).toMatchObject( { equal: false, checks: { images: false, text: false } } );
		expect( compareDerivedWithCapture( { derivedHtml: derived, realHtml: real, baseUrl: input.baseUrl, runtimeWidgetSelectors: [ '.other-widget' ] } ).equal ).toBe( false );
		expect( compareDerivedWithCapture( { derivedHtml: derived, realHtml: real, baseUrl: input.baseUrl, runtimeWidgetSelectors: [ '[data-runtime-widget]' ] } ).equal ).toBe( true );
		const changed = real.replace( '<h1>Second</h1>', '<h1>Changed</h1>' );
		expect( compareDerivedWithCapture( { derivedHtml: derived, realHtml: changed, baseUrl: input.baseUrl, runtimeWidgetSelectors: [ '[data-runtime-widget]' ] } ) ).toMatchObject( { equal: false, checks: { text: false } } );
	} );
	it( 'restores nested islands and multiple siblings without markers', () => {
		const server = ( title: string ) => `<body><main><h1>${ title }</h1><aside data-runtime-widget><span data-runtime-widget>Server</span></aside><aside data-runtime-widget>Server</aside></main></body>`;
		const result = deriveMemberDocument( { repServerHtml: server( 'First' ), memberServerHtml: server( 'Second' ), repProcessedHtml: server( 'First' ).replaceAll( 'Server', 'Hydrated' ), baseUrl: input.baseUrl, runtimeWidgetSelectors: [ '[data-runtime-widget]' ] } );
		expect( result.ok ).toBe( true );
		if ( result.ok ) {
			expect( result.html.match( /Hydrated/g ) ).toHaveLength( 2 );
			expect( result.html ).not.toContain( 'blocks-engine-runtime-island' );
		}
	} );
	it( 'restores islands even when there are no member slots', () => {
		const result = deriveMemberDocument( { ...input, memberServerHtml: input.repServerHtml, runtimeWidgetSelectors: [ '[data-runtime-widget]' ] } );
		expect( result.ok ).toBe( true );
		if ( result.ok ) {
			expect( result.html ).toContain( '<button>Post not marked as liked</button>1 like.' );
			expect( result.html ).not.toContain( 'blocks-engine-runtime-island' );
		}
	} );
} );

describe( 'per-device server documents (#2152)', () => {
	// The phone identity is served its own document: a phone-only bar shifts
	// the content wrapper's children and the phone layout has its own classes,
	// so desktop-pair anchors resolve neither by position nor by descriptor.
	const desktop = ( title: string, extra = '' ) => `<html><head><title>${ title }</title></head><body><div id="wrapper"><main class="desktop-layout"><h1>${ title }</h1><aside data-widget>Server</aside>${ extra }</main></div></body></html>`;
	const phone = ( title: string, extra = '' ) => `<html><head><title>${ title }</title></head><body><div id="wrapper"><nav class="phone-bar"><span>Menu</span><div><div><div><p>Deep</p></div></div></div></nav><main class="phone-layout"><h1>${ title }</h1><aside data-widget>Server</aside>${ extra }</main></div></body></html>`;
	const base = { baseUrl: 'https://fixture.test/first', runtimeWidgetSelectors: [ '[data-widget]' ] };
	// Only the representative's phone document shows an update line: the phone
	// pair alone would not share a template key.
	const updated = '<p class="updated"><span>Updated</span></p>';
	const phonePair = { repServerHtml: phone( 'First', updated ), memberServerHtml: phone( 'Second' ), repProcessedHtml: phone( 'First', updated ).replace( 'Server', 'Hydrated' ) };

	it( 'cannot map a phone capture through the desktop server pair', () => {
		expect( deriveMemberDocument( { ...base, ...phonePair, repServerHtml: desktop( 'First' ), memberServerHtml: desktop( 'Second' ) } ) ).toMatchObject( { ok: false, gate: { code: 'slot_anchor_unmapped' } } );
	} );

	it( 'derives the phone document from the phone pair while the desktop pair decides identity', () => {
		const result = deriveMemberDocument( { ...base, ...phonePair, clusterKeyDocuments: { repServerHtml: desktop( 'First' ), memberServerHtml: desktop( 'Second' ) } } );
		expect( result.ok ).toBe( true );
		if ( ! result.ok ) return;
		expect( result.html ).toContain( '<h1>Second</h1>' );
		expect( result.html ).toContain( 'Hydrated' );
		expect( result.html ).toContain( 'phone-bar' );
		expect( result.html ).not.toContain( 'Updated' );
		expect( deriveMemberDocument( { ...base, ...phonePair } ) ).toMatchObject( { ok: false, gate: { code: 'cluster_key_mismatch' } } );
	} );

	it( 'keeps the cluster key gate on the identity pair', () => {
		const otherTemplate = desktop( 'Second' ).replace( '<main class="desktop-layout">', '<main class="desktop-layout"><section><div><form><input name="q"></form></div></section>' );
		expect( deriveMemberDocument( { ...base, ...phonePair, clusterKeyDocuments: { repServerHtml: desktop( 'First' ), memberServerHtml: otherTemplate } } ) ).toMatchObject( { ok: false, gate: { code: 'cluster_key_mismatch' } } );
	} );

	it( 'keeps undeclared differences in the phone pair strict', () => {
		const rewritten = { ...phonePair, repProcessedHtml: phonePair.repProcessedHtml.replace( '<h1>First</h1>', '<h1>Runtime rewrite</h1>' ) };
		expect( deriveMemberDocument( { ...base, ...rewritten, clusterKeyDocuments: { repServerHtml: desktop( 'First' ), memberServerHtml: desktop( 'Second' ) } } ) ).toMatchObject( { ok: false, gate: { code: 'slot_anchor_unmapped' } } );
	} );
} );

it('ignores page-load progress classes a capture records at different moments', () => {
	// Pace.js marks <body> while the page loads; each capture catches it at its own moment.
	const page = (state: string) => `<body class="blog_post ${state}"><main><div class="content">Same member</div></main></body>`;
	expect(compareDerivedWithCapture({ baseUrl: 'https://store.example/blog/a/', derivedHtml: page('pace-running'), realHtml: page('pace-done pace-running') }).checks.skeleton).toBe(true);
});

it('ignores only adapter-declared runtime state classes in the comparison skeleton', () => {
	const page = (state: string) => `<body><header class="site-title ${state}">Title</header><main><div class="content ${state}">Same member</div></main></body>`;
	const input = { baseUrl: 'https://fixture.example/post', derivedHtml: page('beforeReveal'), realHtml: page('revealed') };
	const runtimeStateClasses = [/^(beforeReveal|revealed)$/g];
	// Without the declaration, these are real template differences.
	expect(compareDerivedWithCapture(input).checks.skeleton).toBe(false);
	for (let pass = 0; pass < 2; pass++) {
		expect(compareDerivedWithCapture({ ...input, runtimeStateClasses }).equal).toBe(true);
	}
	expect(compareDerivedWithCapture({ ...input, runtimeStateClasses, realHtml: page('revealed alternate-layout') }).checks.skeleton).toBe(false);
});

it('compares a profile-qualified stylesheet capture as the source stylesheet it names', () => {
	const fonts = 'https://fonts.example/css?family=Slab';
	const page = (href: string) => `<head><link rel="stylesheet" href="${href.replace(/&/g, '&amp;')}"></head><body><main>Same member</main></body>`;
	const input = { baseUrl: 'https://store.example/blog/a/', repServerHtml: page(fonts), memberServerHtml: page(fonts), derivedHtml: page(fonts) };
	// The member loaded the font sheet after another profile stored it, so its capture names the profile's bytes.
	expect(compareDerivedWithCapture({ ...input, realHtml: page(profileStylesheetKey(fonts, 'desktop')) }).checks.headStyles).toBe(true);
	expect(compareDerivedWithCapture({ ...input, realHtml: page(`${fonts}&display=swap`), memberServerHtml: page(`${fonts}&display=swap`) }).checks.headStyles).toBe(false);
});

it('compares capture-fitted affine head rules within one pixel across the sweep', () => {
	const page = (css: string, capture = true) => `<head><style ${capture ? 'data-blocks-engine-capture-fluid-rules' : ''}>${css}</style></head><body><main>Same member</main></body>`;
	const rule = (fit: string) => `@media (min-width:320px) { .hero { height: ${fit} !important; } }`;
	const original = rule('calc(12.19vw + 58.79px)');
	const compare = (css: string, capture = true) => compareDerivedWithCapture({
		baseUrl: 'https://fixture.example/post', derivedHtml: page(original, capture), realHtml: page(css, capture),
	});
	expect(compare(rule('calc(12.25vw + 58.38px)')).equal).toBe(true);
	expect(compare(rule('calc(12.19vw + 59.79px)')).checks.headStyles).toBe(true);
	expect(compare(rule('calc(12.19vw + 59.80px)')).checks.headStyles).toBe(false);
	// A fit close at the phone end but over one pixel away at desktop fails.
	expect(compare(rule('calc(12.29vw + 58.79px)')).checks.headStyles).toBe(false);
	expect(compare(rule('calc(12.25vw + 58.38px)'), false).checks.headStyles).toBe(false);
	expect(compare(original.replace('.hero', '.other')).checks.headStyles).toBe(false);
	expect(compare(original.replace('height:', 'width:')).checks.headStyles).toBe(false);
	expect(compare('').checks.headStyles).toBe(false);
});

it('ignores an inline style a runtime probe injected into one capture only', () => {
	const page = (...styles: string[]) => `<html><head>${styles.map(text => `<style>${text}</style>`).join('')}</head><body><p>Same member</p></body></html>`;
	const context = { baseUrl: 'https://fixture.example/post', repServerHtml: page('body { color: black }'), memberServerHtml: page('body { color: black }') };
	const compare = (derived: string[], real: string[]) => compareDerivedWithCapture({ ...context, derivedHtml: page(...derived), realHtml: page(...real) }).checks.headStyles;
	expect(compare(['body { color: black }', '.widget { opacity: .7 }'], ['body { color: black }'])).toBe(true);
	// A runtime style that differs on both sides, or a server style, still counts.
	expect(compare([':root { --a: 1 }'], [':root { --a: 2 }'])).toBe(false);
	expect(compare(['body { color: black }'], [])).toBe(false);
	expect(compareDerivedWithCapture({ baseUrl: context.baseUrl, derivedHtml: page('.widget { opacity: .7 }'), realHtml: page() }).checks.headStyles).toBe(false);
});

it('ignores only stylesheet links absent from both server documents', () => {
	const page = (links: string[], inline = 'body { color: black }') => `<html><head>${links.map(href => `<link rel="stylesheet" href="${href}">`).join('')}<style>${inline}</style></head><body><p>Same member</p></body></html>`;
	const context = { baseUrl: 'https://fixture.example/post', repServerHtml: page(['/template.css']), memberServerHtml: page(['/template.css', '/member.css']) };
	const derivedHtml = page(['/template.css', '/member.css', '/runtime-dialog.css']);
	const realHtml = page(['/template.css', '/member.css']);
	expect(compareDerivedWithCapture({ ...context, derivedHtml, realHtml }).equal).toBe(true);
	expect(compareDerivedWithCapture({ ...context, derivedHtml: realHtml, realHtml: derivedHtml }).equal).toBe(true);
	for (const links of [['/member.css'], ['/template.css']]) {
		expect(compareDerivedWithCapture({ ...context, derivedHtml, realHtml: page(links) }).checks.headStyles).toBe(false);
	}
	expect(compareDerivedWithCapture({ ...context, derivedHtml, realHtml: page(['/template.css', '/member.css'], 'body { color: red }') }).checks.headStyles).toBe(false);
	expect(compareDerivedWithCapture({ derivedHtml, realHtml, baseUrl: context.baseUrl }).checks.headStyles).toBe(false);
});

it('fails verification when a runtime-painted background differs from the real capture (#1813)', () => {
	const page = (hero: string) => `<html><head></head><body><div class="banner" style="background-position: 50% 4%; background-image: url(&quot;${hero}&quot;)"></div><h1>Paint colors</h1></body></html>`;
	const compare = (derived: string, real: string) => compareDerivedWithCapture({ baseUrl: 'https://fixture.example/blog/paint', derivedHtml: page(derived), realHtml: page(real) }).checks.images;
	expect(compare('/media/representative.webp', '/media/member.webp')).toBe(false);
	expect(compare('/media/member.webp', '/media/member.webp')).toBe(true);
});

it('scores text alike when only a capture-time clock differs, not when the words do', () => {
	const page = (footer: string) => `<html><head></head><body><h1>Paint colors</h1><footer>Last refreshed at: ${footer}</footer></body></html>`;
	const text = (derived: string, real: string) => compareDerivedWithCapture({ baseUrl: 'https://fixture.example/blog/paint', derivedHtml: page(derived), realHtml: page(real) }).checks.text;
	expect(text('Sat Nov 14 2026 19:08:08 GMT-0500 (Eastern Standard Time)', 'Sat Nov 14 2026 18:53:04 GMT-0500 (Eastern Standard Time)')).toBe(true);
	expect(text('2026-11-14T19:08:08.120Z', '2026-11-14T18:53:04.004Z')).toBe(true);
	expect(text('yesterday', 'today')).toBe(false);
});

it('derives the member\'s own images where a runtime or the server painted them into styles (#1813)', () => {
	const cdn = 'https://images.example/content/v1';
	const thumb = (image: string) => `<a href="/blog/next"><div class="pagination-img" style="background-image:url(${cdn}/${image}?format=150w);"></div>Next</a>`;
	const server = (neighbor: string) => `<html><head></head><body><div class="banner"></div><h1>Post</h1>${thumb(neighbor)}<script>item.assetUrl = "x"</script></body></html>`;
	const painted = (image: string, neighbor: string) => `<html><head></head><body><div class="banner" style="background-image: url(&quot;${image}?format=1500w&quot;)"></div><h1>Post</h1>${thumb(neighbor)}<script>item.assetUrl = JSON.parse(decodeURIComponent("%22${encodeURIComponent(image)}%22"))</script><img src="${cdn}/rep/banner.jpg2"></body></html>`;
	const derived = deriveMemberDocument({ repServerHtml: server('rep-next.jpg'), repProcessedHtml: painted(`${cdn}/rep/banner.jpg`, 'rep-next.jpg'), memberServerHtml: server('member-next.jpg'), baseUrl: 'https://fixture.example/blog/rep', featuredImages: { representative: `${cdn}/rep/banner.jpg`, member: `${cdn}/member/part-1.jpg` } });
	const expected = painted(`${cdn}/member/part-1.jpg`, 'member-next.jpg').replace(`${cdn}/member/banner.jpg2`, `${cdn}/rep/banner.jpg2`);
	expect(derived.ok && compareDerivedWithCapture({ derivedHtml: derived.html, realHtml: expected, baseUrl: 'https://fixture.example/blog/member' }).equal).toBe(true);
});

it('keeps the representative\'s featured image on a shared listing card that links to the representative', () => {
	const cdn = 'https://images.example/content/v1';
	const card = `<footer><div class="recent-posts"><a href="/blog/sample-post/"><img src="${cdn}/rep/banner.jpg?format=750w" alt="Sample Post"></a><a href="/blog/other-post/"><img src="${cdn}/other/banner.jpg" alt="Other Post"></a></div></footer>`;
	const server = `<html><head></head><body><div class="banner"></div><h1>Post</h1>${card}</body></html>`;
	const painted = (image: string) => `<html><head></head><body><div class="banner" style="background-image: url(&quot;${image}?format=1500w&quot;)"></div><h1>Post</h1>${card}</body></html>`;
	const derived = deriveMemberDocument({ repServerHtml: server, repProcessedHtml: painted(`${cdn}/rep/banner.jpg`), memberServerHtml: server, baseUrl: 'https://fixture.example/blog/sample-post', featuredImages: { representative: `${cdn}/rep/banner.jpg`, member: `${cdn}/member/banner.jpg` } });
	expect(derived.ok && derived.html).toContain(`<a href="/blog/sample-post/"><img src="${cdn}/rep/banner.jpg?format=750w"`);
	expect(derived.ok && derived.html).toContain(`url(&quot;${cdn}/member/banner.jpg?format=1500w&quot;)`);
});

/**
 * The #784 phase-1 fixture, reduced from the 24-route acceptance fixture: a
 * home page and six posts sharing one template, one post with a two-column
 * page-local `<style>` (the post-9 case that a skeleton alone cannot see),
 * one tabs post, and one form post.
 */
const BASE = 'https://fixture.test';

// Content lives in the body only: the handshake fixtures share one head, so
// the cluster key separates members solely on body content.
const serverDocument = ( title: string, body = entry( [ 'First paragraph.', 'Second paragraph.' ], title ), extraStyle = '' ): string => `<!doctype html>
<html><head><title>Fixture</title>${ extraStyle }</head>
<body>${ body }</body></html>`;

const entry = ( paragraphs: string[], title = '' ): string => `<header class="site-header"><nav class="menu" aria-label="Main"><a href="/">Home</a></nav></header>
<article class="post"><h1 class="post-title">${ title || titleOf( paragraphs[ 0 ]! ) }</h1><div class="entry-content">${ paragraphs.map( paragraph => `<p>${ paragraph }</p>` ).join( '\n' ) }<figure class="wp-block-image"><img src="/img/figure-${ titleOf( title || paragraphs[ 0 ]! ) }.jpg" alt="Figure" loading="lazy" width="1200" height="675"></figure></div></article>
<footer class="site-footer"><p>© Fixture</p></footer>`;

const titleOf = ( first: string ): string => first.replace( /[^a-z0-9]+/gi, '-' ).toLowerCase();

const PROCESSED = ( title: string ): string => `<!doctype html>
<html><head><title>Fixture</title>
<style data-blocks-engine-capture-fluid-sheet-rules>@media (max-width: 1440px){.hero{height:25vw}}</style></head>
<body><header class="site-header"><nav class="menu" aria-label="Main"><a href="/">Home</a></nav></header>
<article class="post"><h1 class="post-title">${ title }</h1><div class="entry-content"><p>First paragraph.</p><p>Second paragraph.</p><figure class="wp-block-image"><img src="${ BASE }/img/figure-${ titleOf( title ) }.jpg" alt="Figure" loading="lazy" width="1200" height="675"></figure></div></article>
<footer class="site-footer"><p>© Fixture</p></footer></body></html>`;

const representative = {
	repServerHtml: serverDocument( 'post-1' ),
	repProcessedHtml: PROCESSED( 'post-1' ),
	baseUrl: BASE,
};

const REAL_CAPTURE = ( title: string ): string => PROCESSED( title )


describe( 'template-clusters (phase 1 transplant, #784)', () => {
	it( 'groups shared-template posts and isolates the divergent members', () => {
		const regular = templateFingerprint( serverDocument( 'post-1' ), BASE );
		expect( templateFingerprint( serverDocument( 'post-2' ), BASE ).key ).toBe( regular.key );
		expect( templateFingerprint( serverDocument( 'post-3' ), BASE ).key ).toBe( regular.key );
		// The page-local style is a different template even though the skeleton matches.
		expect( templateFingerprint( serverDocument( 'post-9', undefined, '<style>.entry-content{column-gap:2em}</style>' ), BASE ).key ).not.toBe( regular.key );
		// Tabs and forms diverge from the plain post.
		const tabs = templateFingerprint( serverDocument( 'post-5', entry( [ 'Tabbed post.' ] ).replace( '</article>', '<div class="tabs" role="tablist"><button role="tab">A</button><button role="tab">B</button></div></article>' ) ), BASE );
		expect( tabs.key ).not.toBe( regular.key );
		const form = templateFingerprint( serverDocument( 'post-13', entry( [ 'Form post.' ] ).replace( '</article>', '<form class="newsletter" action="/subscribe"><input type="email"></form></article>' ) ), BASE );
		expect( form.key ).not.toBe( regular.key );
	} );

	it( 'derives a member equal to its real capture on text, links, images, skeleton, fluid rules and head styles', () => {
		// post-2's fingerprinted head slots differ (title/description/canonical),
		// so it cannot sit in the representative's cluster; derive it from the
		// representative's key-compatible content instead.
		const derivation = deriveMemberDocument( { ...representative, memberServerHtml: serverDocument( 'post-2' ) } );
		expect( derivation.ok ).toBe( true );
		if ( ! derivation.ok ) return;
		// The <h1> text and the figure's src differ (asset keyed by article);
		// both paragraphs are identical between the fixture members.
		expect( derivation.stats ).toEqual( { slots: 2, subtreeSlots: 0 } );
		const comparison = compareDerivedWithCapture( { derivedHtml: derivation.html, realHtml: REAL_CAPTURE( 'post-2' ), baseUrl: BASE } );
		expect( comparison.checks ).toEqual( {
			text: true, links: true, images: true, skeleton: true, headStyles: true, fluidRules: true,
		} );
		expect( comparison.equal ).toBe( true );
		// The member's content really is transplanted, not a copy of the representative.
		expect( derivation.html ).toContain( '<h1 class="post-title">post-2</h1>' );
	} );

	it( 'transplants differing body style text with the member block id (#1796)', () => {
		const page = ( id: string ) => serverDocument( 'Post', `<div id="block-${ id }"><p>Block ${ id }</p><style>#block-${ id } { color: red }</style></div>` );
		const repServerHtml = page( 'A' );
		const memberServerHtml = page( 'B' );
		const result = deriveMemberDocument( {
			repServerHtml,
			repProcessedHtml: repServerHtml,
			memberServerHtml,
			baseUrl: BASE,
			// Admit per-member block selectors without changing template identity.
			styleNormalization: { pageStyles: styles => styles.map( style => style.text.replace( /#block-[AB]/g, '#block-slot' ) ).join( '\n' ) },
		} );
		expect( result.ok ).toBe( true );
		if ( ! result.ok ) return;
		expect( result.html ).toContain( '<div id="block-B">' );
		expect( result.html ).toContain( '<style>#block-B { color: red }</style>' );
		expect( result.html ).not.toContain( '#block-A' );
		expect( compareDerivedWithCapture( { derivedHtml: result.html, realHtml: memberServerHtml, baseUrl: BASE } ).checks.headStyles ).toBe( true );
	} );

	it( 'pairs head metadata by identity wherever the parser leaves it (Blogger)', () => {
		// Blogger heads carry markup that closes <head> early, so the HTML parser
		// leaves title and social metadata in <body>, in both captures.
		const blogger = ( slug: string, extra = '' ): string => `<!doctype html>
<html><head><script>/* widgets */</script><div hidden></div><title>${ slug }</title>
<meta property="og:title" content="${ slug }"><meta property="og:url" content="${ BASE }/2023/02/${ slug }.html">
<meta name="og:description" content="Review of ${ slug }"><meta name="twitter:title" content="${ slug }">${ extra }</head>
<body>${ entry( [ 'First paragraph.', 'Second paragraph.' ], slug ) }</body></html>`;
		const representativeHtml = blogger( 'kavango', '<meta property="og:image" content="/img/kavango.jpg">' );
		const derivation = deriveMemberDocument( { repServerHtml: representativeHtml, repProcessedHtml: representativeHtml, memberServerHtml: blogger( 'mini-rogue', '<meta name="twitter:image" content="/img/mini-rogue.jpg">' ), baseUrl: BASE } );
		expect( derivation.ok ).toBe( true );
		if ( ! derivation.ok ) return;
		expect( derivation.html ).not.toContain( 'kavango' );
		for ( const expected of [ '<title>mini-rogue</title>', `content="${ BASE }/2023/02/mini-rogue.html"`, 'content="Review of mini-rogue"', '<meta name="twitter:title" content="mini-rogue">', '<meta name="twitter:image" content="/img/mini-rogue.jpg">' ] ) {
			expect( derivation.html ).toContain( expected );
		}
	} );

	describe( 'alternate-language links (#2916)', () => {
		const pair = ( slug: string, language = 'en' ): string => `<link rel="alternate" hreflang="ar" href="${ BASE }/ar/${ slug }/"><link rel="alternate" hreflang="${ language }" href="${ BASE }/en/${ slug }/">`;
		const feed = ( slug: string ): string => `<link rel="alternate" type="application/rss+xml" href="${ BASE }/${ slug }/feed/">`;
		const page = ( slug: string, head: string ): string => serverDocument( slug, undefined, head );
		const alternates = ( repHead: string, memberHead: string ): string[] => {
			const repHtml = page( 'post-1', repHead );
			const derivation = deriveMemberDocument( { repServerHtml: repHtml, repProcessedHtml: repHtml, memberServerHtml: page( 'post-2', memberHead ), baseUrl: BASE } );
			if ( ! derivation.ok ) throw new Error( derivation.gate.reason );
			expect( derivation.html ).toContain( '<h1 class="post-title">post-2</h1>' );
			const [ head ] = derivation.html.split( '</head>' );
			return head!.match( /<link rel="alternate"[^>]*>/g ) ?? [];
		};
		const links = ( html: string ): string[] => html.match( /<link[^>]*>/g )!;

		it.each( [
			[ 'replaces the representative pair, matching hreflang in any case', pair( 'post-1', 'EN' ), pair( 'post-2' ), links( pair( 'post-2' ) ) ],
			[ 'pairs by language, not by order', pair( 'post-1' ), links( pair( 'post-2' ) ).reverse().join( '' ), links( pair( 'post-2' ) ) ],
			[ 'adds a pair only the member declares', '', pair( 'post-2' ), links( pair( 'post-2' ) ) ],
			[ 'drops a pair only the representative declares', pair( 'post-1' ), '', [] ],
			[ 'leaves alternates without a language alone', feed( 'post-1' ) + pair( 'post-1' ), feed( 'post-2' ) + pair( 'post-2' ), links( feed( 'post-1' ) + pair( 'post-2' ) ) ],
		] )( '%s', ( _name, repHead, memberHead, expected ) => {
			expect( alternates( repHead, memberHead ) ).toEqual( expected );
		} );
	} );

	it( 'transplants responsive image attributes and detects stale srcsets (#1475)', () => {
		const page = ( name: string, width: number, height: number ) => serverDocument( 'Post', `<div width="${ width }" height="${ height }"><picture><source srcset="/img/${ name }.webp 1x" sizes="${ width }px" width="${ width }" height="${ height }"><img src="/img/${ name }.jpg" srcset="/img/${ name }.jpg ${ width }w" sizes="${ width }px" width="${ width }" height="${ height }"></picture></div>` );
		const repServerHtml = page( 'representative', 1672, 941 );
		const memberServerHtml = page( 'member', 1536, 1024 );
		const result = deriveMemberDocument( { repServerHtml, repProcessedHtml: repServerHtml, memberServerHtml, baseUrl: BASE } );
		expect( result.ok ).toBe( true );
		if ( ! result.ok ) return;
		expect.soft( result.html ).toContain( 'srcset="/img/member.jpg 1536w"' );
		expect.soft( result.html ).toContain( 'sizes="1536px" width="1536" height="1024"' );
		expect.soft( result.html ).toContain( '<source srcset="/img/member.webp 1x" sizes="1536px" width="1536" height="1024">' );
		// Dimensions on unrelated elements are not content slots.
		expect( result.html ).toContain( '<div width="1672" height="941">' );
		const compareImages = ( derivedHtml: string, realHtml = memberServerHtml ) => compareDerivedWithCapture( { derivedHtml, realHtml, baseUrl: BASE } ).checks.images;
		expect.soft( compareImages( memberServerHtml.replace( 'srcset="/img/member.jpg 1536w"', 'srcset="/img/representative.jpg 1672w"' ) ) ).toBe( false );
		expect.soft( compareImages( memberServerHtml.replace( 'member.webp', 'representative.webp' ) ) ).toBe( false );
		expect( compareImages( result.html ) ).toBe( true );
		expect( compareImages( memberServerHtml, memberServerHtml.replaceAll( '/img/', `${ BASE }/img/` ) ) ).toBe( true );
	} );

	// A lightbox link names the full image in an attribute its script chose.
	it( 'gives a member its own files and links in script-owned attributes, unless capture saw a script write them', () => {
		const page = ( photo: string, extra = '' ) => serverDocument( 'Photo', `<a id="photo" data-zoom data-full="img/${ photo }-large.jpg" data-set="/img/${ photo }.jpg 1x, /img/${ photo }-large.jpg 2x" data-count="${ photo.length }"${ extra }><img src="img/${ photo }.jpg"></a>` );
		const repServerHtml = page( 'first', ' data-next="/photos/second"' );
		const memberServerHtml = page( 'second' );
		const derive = ( repProcessedHtml: string ) => {
			const result = deriveMemberDocument( { repServerHtml, repProcessedHtml, memberServerHtml, baseUrl: BASE } );
			if ( ! result.ok ) throw new Error( result.gate.reason );
			return result;
		};
		const derived = derive( repServerHtml );
		expect( derived.html ).toContain( 'data-full="img/second-large.jpg" data-set="/img/second.jpg 1x, /img/second-large.jpg 2x" data-count="5"><img src="img/second.jpg">' );
		expect( derived.references ).toEqual( [ 'img/second-large.jpg', '/img/second.jpg', '/img/second-large.jpg' ] );
		// Written by a script: the captured value is not the server's, so it stays.
		const written = derive( repServerHtml.replace( 'data-full="img/first-large.jpg"', 'data-full="blob:9f"' ) );
		expect( written.html ).toContain( 'data-full="blob:9f"' );
		// An element capture dropped does not cost the member its derivation.
		const hint = ( photo: string ) => `<template-hint data-src-page="/photos/${ photo }"></template-hint>`;
		const dropped = deriveMemberDocument( { repServerHtml: repServerHtml.replace( '</main>', `${ hint( 'first' ) }</main>` ), repProcessedHtml: repServerHtml, memberServerHtml: memberServerHtml.replace( '</main>', `${ hint( 'second' ) }</main>` ), baseUrl: BASE } );
		expect( dropped.ok ).toBe( true );

		const links = ( derivedHtml: string, realHtml: string ) => compareDerivedWithCapture( { derivedHtml, realHtml, repServerHtml, memberServerHtml, baseUrl: BASE } ).checks.links;
		expect( links( derived.html, memberServerHtml ) ).toBe( true );
		const stale = derived.html.replace( 'data-full="img/second-large.jpg"', 'data-full="img/first-large.jpg"' );
		expect( links( stale, memberServerHtml ) ).toBe( false );
		// The member's real capture no longer holds the server value either: no evidence.
		expect( links( stale, memberServerHtml.replace( 'data-full="img/second-large.jpg"', 'data-full="blob:77"' ) ) ).toBe( true );
	} );

	it( 'points a member\'s controls and named anchors at its own elements, unless capture saw a script write them', () => {
		const page = ( post: number ) => serverDocument( 'Post', `<a name="${ post }"></a><button aria-controls="share-${ post }" aria-owns="share-${ post }">Share</button><ul id="share-${ post }"><li>Mail</li></ul><label for="mail-${ post }">Mail</label><input id="mail-${ post }">` );
		const derive = ( repProcessedHtml: string ) => {
			const result = deriveMemberDocument( { repServerHtml: page( 101 ), repProcessedHtml, memberServerHtml: page( 102 ), baseUrl: BASE } );
			if ( ! result.ok ) throw new Error( result.gate.reason );
			return result;
		};
		const derived = derive( page( 101 ) );
		expect( derived.html ).toContain( '<a name="102"></a><button aria-controls="share-102" aria-owns="share-102">Share</button><ul id="share-102">' );
		expect( derived.html ).toContain( '<label for="mail-102">' );
		expect( derived.references ).toEqual( [] );
		expect( derive( page( 101 ).replace( 'aria-controls="share-101"', 'aria-controls="popover-7"' ) ).html ).toContain( 'aria-controls="popover-7" aria-owns="share-102"' );
		const stale = derived.html.replace( 'aria-controls="share-102"', 'aria-controls="share-101"' );
		expect( compareDerivedWithCapture( { derivedHtml: stale, realHtml: page( 102 ), repServerHtml: page( 101 ), memberServerHtml: page( 102 ), baseUrl: BASE } ).equal ).toBe( false );
	} );

	it( 'derives member text and body classes when only volatile post IDs differ (#1455)', () => {
		const page = ( id: number, text: string ) => `<html><head><title>Post</title></head><body class="postid-${ id }"><article><p>${ text }</p></article><script>window.siteReady = true;</script></body></html>`;
		const repServerHtml = page( 750, 'Representative article' );
		const result = deriveMemberDocument( {
			repServerHtml,
			// Capture keeps a runtime-added body class; the member keeps it too.
			repProcessedHtml: repServerHtml.replace( 'class="postid-750"', 'class="postid-750 runtime-ready"' ),
			memberServerHtml: page( 407, 'Member article' ),
			baseUrl: BASE,
		} );
		expect( result.ok ).toBe( true );
		if ( ! result.ok ) return;
		expect( result.html ).toContain( '<p>Member article</p>' );
		expect( result.html ).toContain( '<body class="runtime-ready postid-407">' );
	} );

	it( 'derives a body id attribute slot despite capture-added body text (#1776)', () => {
		const page = ( id: string, text: string ) => `<html><head><title>Post</title></head><body id="item-${ id }"><main><p>${ text }</p></main></body></html>`;
		const repServerHtml = page( 'one', 'Representative article' );
		const result = deriveMemberDocument( {
			repServerHtml,
			repProcessedHtml: repServerHtml.replace( '</body>', '<aside>Runtime-added chrome</aside></body>' ),
			memberServerHtml: page( 'two', 'Member article' ),
			baseUrl: BASE,
		} );
		expect( result.ok ).toBe( true );
		if ( ! result.ok ) return;
		expect( result.stats ).toEqual( { slots: 2, subtreeSlots: 0 } );
		expect( result.html ).toContain( '<body id="item-two">' );
		expect( result.html ).toContain( '<p>Member article</p>' );
		expect( result.html ).toContain( '<aside>Runtime-added chrome</aside>' );
	} );

	it( 'carries the member\'s aria-current page state in a shared section nav (#784)', () => {
		const page = ( current: string ) => `<html><head><title>Room</title></head><body><nav class="rooms">${ [ 'lighting', 'balcony' ].map( room => `<a href="/house/${ room }/"${ room === current ? ' aria-current="page"' : '' }>${ room }</a>` ).join( '' ) }</nav><main><p>${ current } room</p></main></body></html>`;
		const repServerHtml = page( 'lighting' );
		const result = deriveMemberDocument( { repServerHtml, repProcessedHtml: repServerHtml, memberServerHtml: page( 'balcony' ), baseUrl: BASE } );
		expect( result.ok ).toBe( true );
		if ( ! result.ok ) return;
		expect( result.html ).toContain( '<a href="/house/balcony/" aria-current="page">' );
		expect( result.html ).toContain( '<a href="/house/lighting/">' );
	} );

	it.each( [
		[ 'text', '<p>Member article</p>' ],
		[ 'subtree', '<p>Member article</p><p>Another paragraph</p>' ],
	] )( 'still rejects a %s slot whose anchor text capture rewrote (#1776)', ( _kind, memberContent ) => {
		const page = ( content: string ) => `<html><head><title>Post</title></head><body><main id="article">${ content }</main></body></html>`;
		const result = deriveMemberDocument( {
			repServerHtml: page( '<p>Representative article</p>' ),
			repProcessedHtml: page( '<p>Runtime-rewritten article</p>' ),
			memberServerHtml: page( memberContent ),
			baseUrl: BASE,
		} );
		expect( result ).toMatchObject( { ok: false, gate: { code: 'slot_anchor_unmapped' } } );
	} );

	it( 'rejects a member whose cluster key drifted (the fingerprint is what admits derivation)', () => {
		// Same skeleton, different page-local style: a stale or A/B-variant member
		// must never ship as derived.
		const drift = serverDocument( 'post-2', undefined, '<style>.entry-content{column-gap:2em}</style>' );
		const derivation = deriveMemberDocument( { ...representative, memberServerHtml: drift } );
		expect( derivation ).toEqual( {
			ok: false,
			gate: { code: 'cluster_key_mismatch', reason: 'the member server document no longer matches its cluster fingerprint' },
		} );
	} );

	it.each( [ '<input onclick="this.select();">', '<iframe src="/shared"></iframe>' ] )( 'reuses a byte-identical runtime element in a structurally different slot (#1842): %s', shared => {
		const page = ( content: string ) => `<html><head><title>Example</title></head><body><main id="info">${ shared }${ content }</main></body></html>`;
		const rep = page( '<p>Representative</p>' );
		const input = { repServerHtml: rep, repProcessedHtml: rep, memberServerHtml: page( '<p>Member</p><p>More</p>' ), baseUrl: BASE };
		const result = deriveMemberDocument( input );
		expect( result.ok ).toBe( true );
		if ( result.ok ) {
			expect( result.html ).toContain( shared );
			expect( result.html ).toContain( '<p>More</p>' );
		}
		expect( deriveMemberDocument( { ...input, memberServerHtml: input.memberServerHtml.replace( shared, shared.replace( 'this.select();', 'other();' ).replace( '/shared', '/different' ) ) } ) )
			.toMatchObject( { ok: false, gate: { code: 'runtime_slot_content' } } );
	} );

	it( 'escalates a subtree slot carrying an unobserved event handler', () => {
		// A repeated sibling collapses in the skeleton, so the key still matches;
		// the slot's member HTML carries an onclick handler the capture never ran.
		const runtime = serverDocument( 'post-2' ).replace( '</figure></div>', '</figure><figure class="wp-block-image" onclick="steal()"><img src="/img/figure-post-2-b.jpg" alt="Figure" width="1200" height="675"></figure></div>' );
		const derivation = deriveMemberDocument( { ...representative, memberServerHtml: runtime } );
		expect( derivation ).toMatchObject( { ok: false, gate: { code: 'runtime_slot_content' } } );
	} );

	it( 'escalates when a slot has no anchor in the processed document', () => {
		const processed = representative.repProcessedHtml.replace( /<figure[\s\S]*?<\/figure>/, '' );
		const derivation = deriveMemberDocument( { ...representative, repProcessedHtml: processed, memberServerHtml: serverDocument( 'post-2' ) } );
		expect( derivation ).toMatchObject( { ok: false, gate: { code: 'slot_anchor_unmapped' } } );
	} );

	it( 'keeps unobserved data-* media swapped by a runtime out of a derived document', () => {
		// A subtree slot whose replacement carries a runtime-owned data-src attr
		// is counted unobserved in the receipt: the derived document cannot
		// claim that rendition was ever seen.
		const derivation = deriveMemberDocument( { ...representative, memberServerHtml: serverDocument( 'post-2' ).replace( 'loading="lazy"', 'loading="lazy" data-src="/img/swap.jpg"' ) } );
		expect( derivation ).toMatchObject( { ok: true, unobservedSlots: 0 } );
	} );

	it( 'writes the receipt next to website/', () => {
		const directory = mkdtempSync( join( tmpdir(), 'template-clusters-' ) );
		const path = writeTemplateClusters( directory, {
			schema: TEMPLATE_CLUSTERS_SCHEMA, fingerprint: { version: TEMPLATE_FINGERPRINT_VERSION }, sourceUrl: BASE,
			derivedCount: 1, escalatedCount: 0, unavailableCount: 0,
			clusters: [ { id: 't1', key: 'k', representative: `${ BASE }/post-1/`, derived: [ { url: `${ BASE }/post-2/`, slots: 3, subtreeSlots: 0 } ], escalated: [], unavailable: [] } ],
		} );
		expect( existsSync( join( directory, 'template-clusters.json' ) ) ).toBe( true );
		expect( JSON.parse( readFileSync( path, 'utf8' ) as string ).schema ).toBe( 'data-liberation-agent/template-clusters/v1' );
	} );
} );

describe( 'server-empty hydration mounts (#1775)', () => {
	// Squarespace-style comments: the representative has a per-item mount the
	// runtime fills after load; the member has comments off, so the container
	// becomes a subtree slot.
	const page = ( title: string, comments?: string ) => `<html><head><title>Post</title></head><body><article id="article-${ title }"><div class="content"><p>${ title }</p></div><section class="comments"><div id="comments-content" class="comments-content">${ comments === undefined ? '' : `<div id="comments-${ title }" class="mount">${ comments }</div>` }</div></section></article></body></html>`;
	const hydrated = '<p>Comments (0)</p><button>Post Comment</button>';
	const derive = ( captured: string ) => deriveMemberDocument( {
		repServerHtml: page( 'One', '' ), repProcessedHtml: captured,
		memberServerHtml: page( 'Two' ), baseUrl: BASE,
	} );

	it( 'maps a slot nested in a runtime-filled mount', () => {
		const result = derive( page( 'One', hydrated ) );
		expect( result.ok, JSON.stringify( result ) ).toBe( true );
		if ( ! result.ok ) return;
		expect( result.html ).toContain( '<p>Two</p>' );
		expect( compareDerivedWithCapture( { derivedHtml: result.html, realHtml: page( 'Two' ), baseUrl: BASE } ).equal ).toBe( true );
		expect( compareDerivedWithCapture( { derivedHtml: result.html, realHtml: page( 'Two', 'Different comments' ), baseUrl: BASE } ).equal ).toBe( false );
	} );

	it( 'still rejects rewritten server text alongside a hydrated mount', () => {
		const result = derive( page( 'One', hydrated ).replace( '<p>One</p>', '<p>Rewritten</p>' ) );
		expect( result ).toMatchObject( { ok: false, gate: { code: 'slot_anchor_unmapped' } } );
	} );
} );

describe( 'runtime-filled mount member gates (#1840)', () => {
	const page = ( mount: string ) => `<html><head><title>Page</title></head><body><main class="entry-content">${ mount }</main></body></html>`;
	const derive = ( representative: string, captured: string, member: string ) => deriveMemberDocument( {
		repServerHtml: page( representative ), repProcessedHtml: page( captured ),
		memberServerHtml: page( member ), baseUrl: BASE,
	} );

	it.each( [
		[ 'changed', ' data-id="1"', ' data-id="2"' ],
		[ 'added', '', ' data-id="2"' ],
		[ 'removed', ' data-id="1"', '' ],
	] )( 'escalates a filled mount with a %s member attribute even without slots', ( _label, repAttributes, memberAttributes ) => {
		const result = derive( `<x-recs${ repAttributes }></x-recs>`, `<x-recs${ repAttributes }><p>Recommendations</p></x-recs>`, `<x-recs${ memberAttributes }></x-recs>` );
		expect( result ).toMatchObject( { ok: false, gate: { code: 'runtime_mount_member_keyed' } } );
	} );

	it( 'escalates static member content replacing a hydrated mount', () => {
		const result = derive( '<div id="w"></div>', '<div id="w"><p>Runtime reviews</p></div>', '<div id="w"><p>static</p></div>' );
		expect( result ).toMatchObject( { ok: false, gate: { code: 'runtime_slot_content' } } );
	} );

	it( 'keeps an identically keyed empty member mount hydrated', () => {
		const mount = '<x-recs data-id="1"></x-recs>';
		const captured = '<x-recs data-id="1"><p>Recommendations</p></x-recs>';
		const result = derive( mount, captured, mount );
		expect( result ).toMatchObject( { ok: true, html: page( captured ) } );
	} );

	it( 'keeps ordinary empty elements outside the runtime gate', () => {
		const result = derive( '<x-recs data-id="1"></x-recs>', '<x-recs data-id="1"></x-recs>', '<x-recs data-id="2"></x-recs>' );
		expect( result ).toMatchObject( { ok: true } );
	} );
} );

describe( 'head slots pair head elements only (#784)', () => {
	it( 'keeps body titles a malformed template emits after </html>, and titles the head from the first one', () => {
		// Blogger templates can write `<title>` elements after `</html>`. The
		// server document then has no head title, while capture keeps one in
		// the head (`document.title`) plus the body copies.
		const server = ( title: string ) => `<html><head></head><body><h1>${ title }</h1></body></html>\n<title>${ title } - Blog</title><title>Blog</title>`;
		const processed = ( title: string ) => `<html><head><title>${ title } - Blog</title></head><body><h1>${ title }</h1><title>${ title } - Blog</title><title>Blog</title></body></html>`;
		const result = deriveMemberDocument( { repServerHtml: server( 'One' ), repProcessedHtml: processed( 'One' ), memberServerHtml: server( 'Two' ), baseUrl: BASE } );
		expect( result.ok ).toBe( true );
		if ( ! result.ok ) return;
		expect( compareDerivedWithCapture( { derivedHtml: result.html, realHtml: processed( 'Two' ), baseUrl: BASE } ).checks.text ).toBe( true );
		expect( result.html ).toContain( '<head><title>Two - Blog</title></head>' );
	} );
} );

describe( 'transplant keeps inline structure (#784)', () => {
	const page = ( title: string, extra = '' ) =>
		`<html><head><title>${ title }</title></head><body><main><h1>${ title }</h1><p>${ title } by <a href="/author">Ann</a>${ extra }</p></main></body></html>`;
	const derive = ( member: string ) => deriveMemberDocument( { repServerHtml: page( 'One' ), repProcessedHtml: page( 'One' ), memberServerHtml: member, baseUrl: 'https://fixture.test/' } );

	it( 'replaces only the own text of an element whose words differ, keeping its links', () => {
		const result = derive( page( 'Two' ) );
		expect( result.ok && result.html ).toContain( '<p>Two by <a href="/author">Ann</a></p>' );
	} );

	it( 'replaces mixed content in full, text included, when its layout differs', () => {
		const result = derive( page( 'Two', ' and <b>Bo</b> too' ) );
		expect( result.ok && result.html ).toContain( '<p>Two by <a href="/author">Ann</a> and <b>Bo</b> too</p>' );
	} );
} );


describe( 'slots anchor on element identity, not position (#784)', () => {
	// Server documents (`H_R`, `H_M`): the post body sits under an id'd
	// component; the member differs in its words only.
	const server = ( title: string, words: string ) => `<html><head><title>Post</title></head><body>
<header id="site-header"><nav><a href="/">Home</a></nav></header>
<main><div class="shell"><section id="post-body" data-testid="post"><h1>${ title }</h1><p>${ words } with <a href="/author">a link</a> and <b>bold text</b>.</p></section></div></main>
<footer><p>Footer</p></footer></body></html>`;
	// The captured document (`D_R`): a runtime wrapped the page in extra
	// containers, moved the footer before main, injected a banner, and capture
	// annotated source elements in place. Only the ids survive unchanged.
	const captured = ( title: string, words: string ) => `<html><head><title>Post</title></head><body>
<div class="runtime-root"><div class="runtime-banner"><p>Injected</p></div>
<footer><p>Footer</p></footer>
<div class="runtime-page"><header id="site-header"><nav><a href="/">Home</a></nav></header>
<main class="hydrated"><div class="shell" data-blocks-engine-capture-geometry-id="desktop-wrapper-1"><div class="extra-wrapper"><section id="post-body" data-testid="post" data-blocks-engine-capture-geometry-id="desktop-target-1"><h1 data-blocks-engine-capture-geometry-id="desktop-target-2">${ title }</h1><p>${ words } with <a href="/author">a link</a> and <b>bold text</b>.</p></section></div></div></main></div></div></body></html>`;
	const BASE_URL = 'https://fixture.test/';

	it( 'derives across extra wrappers and reordered siblings, keeping inline links and bold text', () => {
		const result = deriveMemberDocument( {
			repServerHtml: server( 'First post', 'Original words' ),
			repProcessedHtml: captured( 'First post', 'Original words' ),
			memberServerHtml: server( 'Second post', 'Member words' ),
			baseUrl: BASE_URL,
		} );
		expect( result.ok ).toBe( true );
		if ( ! result.ok ) return;
		expect( result.html ).toContain( '<h1 data-blocks-engine-capture-geometry-id="desktop-target-2">Second post</h1>' );
		expect( result.html ).toContain( '<p>Member words with <a href="/author">a link</a> and <b>bold text</b>.</p>' );
		expect( result.html ).not.toContain( 'Original words' );
		// The runtime's structure is the representative's capture, untouched.
		expect( result.html ).toContain( '<div class="runtime-banner"><p>Injected</p></div>' );
	} );

	it( 'resolves an unanchored slot past runtime-inserted siblings and classes, and retitles body title copies', () => {
		const page = ( title: string ) => `<html><head><title>${ title } | Site</title></head><body><div class="wrap"><div class="social">Social</div><div class="banner"><h1>${ title }</h1></div></div></body></html>`;
		// The runtime prepends a sibling, adds a class and copies document.title into the body.
		const captured = ( title: string ) => `<html><head><title>${ title } | Site</title></head><body><div class="wrap"><div class="cookie-mount"></div><div class="social">Social</div><div class="banner loaded"><h1>${ title }</h1></div></div><title>${ title } | Site</title></body></html>`;
		const result = deriveMemberDocument( { repServerHtml: page( 'One' ), repProcessedHtml: captured( 'One' ), memberServerHtml: page( 'Two' ), baseUrl: BASE_URL } );
		expect( result.ok ).toBe( true );
		if ( ! result.ok ) return;
		expect( compareDerivedWithCapture( { derivedHtml: result.html, realHtml: captured( 'Two' ), baseUrl: BASE_URL } ).equal ).toBe( true );
	} );

	it( 'falls back to data-testid when the anchor has no id', () => {
		const withoutId = ( html: string ) => html.replace( ' id="post-body"', '' );
		const result = deriveMemberDocument( {
			repServerHtml: withoutId( server( 'First post', 'Original words' ) ),
			repProcessedHtml: withoutId( captured( 'First post', 'Original words' ) ),
			memberServerHtml: withoutId( server( 'Second post', 'Member words' ) ),
			baseUrl: BASE_URL,
		} );
		expect( result.ok && result.html ).toContain( '<p>Member words with <a href="/author">a link</a> and <b>bold text</b>.</p>' );
	} );

	it( 'escalates a slot whose anchored text the runtime rewrote after load', () => {
		const result = deriveMemberDocument( {
			repServerHtml: server( 'First post', 'Original words' ),
			// The runtime replaced the server's words: transplanting the member's
			// server text over it would mix two documents.
			repProcessedHtml: captured( 'First post', 'Rewritten words' ),
			memberServerHtml: server( 'Second post', 'Member words' ),
			baseUrl: BASE_URL,
		} );
		expect( result.ok ).toBe( false );
		if ( result.ok ) return;
		expect( result.gate.code ).toBe( 'slot_anchor_unmapped' );
		expect( result.gate.reason ).toBe( 'slot at [id="post-body"]/1 carries different text in the representative\'s captured document than in its server document' );
	} );

	it( 'escalates when the anchor id is missing from the captured document', () => {
		const result = deriveMemberDocument( {
			repServerHtml: server( 'First post', 'Original words' ),
			repProcessedHtml: captured( 'First post', 'Original words' ).replace( ' id="post-body"', ' id="renamed"' ).replace( ' data-testid="post"', '' ),
			memberServerHtml: server( 'Second post', 'Member words' ),
			baseUrl: BASE_URL,
		} );
		expect( result ).toMatchObject( { ok: false, gate: { code: 'slot_anchor_unmapped' } } );
		if ( result.ok ) return;
		expect( result.gate.reason ).toContain( 'has no matching anchor' );
	} );
} );

describe( 'slots resolve through app roots capture unwrapped', () => {
	// Portable scaffolding removes an inert single-child app root from the
	// captured document; the server documents still carry it.
	const server = ( root: string, title: string, words: string, mount = '' ) => `<html><head><title>${ title }</title></head><body><div id="${ root }"><div class="page"><header class="bar"><a href="/">Home</a></header><main class="post"><h1>${ title }</h1><p>${ words }</p>${ mount }</main></div></div><script id="page-data">{}</script></body></html>`;
	const unwrapped = ( html: string, root: string ) => html.replace( `<div id="${ root }">`, '' ).replace( '</div></div><script', '</div><script' );

	it( 'unwraps an app root whose unique id sits beside a repeated test id', () => {
		const tagged = ( html: string ) => html.replace( '<div id="__next">', '<div id="__next" data-testid="region">' ).replace( '<main class="post">', '<main class="post"><i data-testid="region"></i>' );
		const result = deriveMemberDocument( {
			repServerHtml: tagged( server( '__next', 'First post', 'Original words' ) ),
			repProcessedHtml: unwrapped( server( '__next', 'First post', 'Original words' ), '__next' ).replace( '<main class="post">', '<main class="post"><i></i>' ),
			memberServerHtml: tagged( server( '__next', 'Second post', 'Member words' ) ),
			baseUrl: BASE,
		} );
		expect( result.ok, JSON.stringify( result ) ).toBe( true );
	} );

	it.each( [ '__next', 'shell' ] )( 'derives a member under an unwrapped #%s', root => {
		const result = deriveMemberDocument( {
			repServerHtml: server( root, 'First post', 'Original words' ),
			repProcessedHtml: unwrapped( server( root, 'First post', 'Original words' ), root ),
			memberServerHtml: server( root, 'Second post', 'Member words' ),
			baseUrl: BASE,
		} );
		expect( result.ok, JSON.stringify( result ) ).toBe( true );
		if ( ! result.ok ) return;
		expect( result.html ).toContain( '<main class="post"><h1>Second post</h1><p>Member words</p></main>' );
		expect( result.html ).not.toContain( `id="${ root }"` );
	} );

	it( 'keeps wrappers whose repeated identity capture stripped on the slot path', () => {
		const cards = ( first: string ) => `<html><head><title>Cards</title></head><body><main class="post"><div data-testid="card"><a class="link" href="${ first }">A</a></div><div data-testid="card"><a class="link" href="/old">B</a></div></main></body></html>`;
		const result = deriveMemberDocument( {
			repServerHtml: cards( '/old' ),
			repProcessedHtml: cards( '/old' ).replace( / data-testid="card"/g, '' ),
			memberServerHtml: cards( '/new' ),
			baseUrl: BASE,
		} );
		expect( result.ok, JSON.stringify( result ) ).toBe( true );
		if ( ! result.ok ) return;
		expect( result.html ).toContain( '<div><a class="link" href="/new">A</a></div><div><a class="link" href="/old">B</a></div>' );
	} );

	it( 'still rejects rewritten server text under an unwrapped app root', () => {
		const result = deriveMemberDocument( {
			repServerHtml: server( '__next', 'First post', 'Original words' ),
			repProcessedHtml: unwrapped( server( '__next', 'First post', 'Rewritten words' ), '__next' ),
			memberServerHtml: server( '__next', 'Second post', 'Member words' ),
			baseUrl: BASE,
		} );
		expect( result ).toMatchObject( { ok: false, gate: { code: 'slot_anchor_unmapped' } } );
	} );

	it( 'gates a runtime mount under an unwrapped app root on its server anchor', () => {
		const repServerHtml = server( '__next', 'First post', 'Original words', '<x-recs data-id="1"></x-recs>' );
		const result = deriveMemberDocument( {
			repServerHtml,
			repProcessedHtml: unwrapped( server( '__next', 'First post', 'Original words', '<x-recs data-id="1"><p>Recommendations</p></x-recs>' ), '__next' ),
			memberServerHtml: server( '__next', 'Second post', 'Member words', '<x-recs data-id="2"></x-recs>' ),
			baseUrl: BASE,
		} );
		expect( result ).toMatchObject( { ok: false, gate: { code: 'runtime_mount_member_keyed', runtimeAnchor: { attribute: 'id', value: '__next' } } } );
		if ( result.ok || ! result.gate.runtimeAnchor ) return;
		// The runtime render resolves this anchor in HTTP and live documents, which keep the app root.
		expect( runtimeMountSelector( repServerHtml, result.gate.runtimeAnchor ) ).toBe( 'body > :nth-child(1) > :nth-child(1) > :nth-child(2) > :nth-child(3)' );
	} );
} );

describe( 'verification compares rendered text (#784)', () => {
	// Builder viewers inline per-request values (render timestamps, nonces) in
	// body scripts, so two captures of the same content never share them.
	const page = ( renderTimeStamp: number, body: string ) =>
		`<html><head></head><body><script>var ssrInfo = {"renderTimeStamp":${ renderTimeStamp }}</script><style>.a{color:red}</style><main><p>${ body }</p></main></body></html>`;

	it( 'ignores per-request script values', () => {
		const comparison = compareDerivedWithCapture( { derivedHtml: page( 1791708655133, 'Same post' ), realHtml: page( 1791709009600, 'Same post' ), baseUrl: BASE } );
		expect( comparison.checks.text ).toBe( true );
	} );

	it( 'still fails on a rendered text difference', () => {
		const comparison = compareDerivedWithCapture( { derivedHtml: page( 1, '260 views' ), realHtml: page( 1, '87 views' ), baseUrl: BASE } );
		expect( comparison.checks.text ).toBe( false );
	} );
} );

describe( 'feature-detection residue in light renders', () => {
	// A Modernizr build can leave its test styles at the end of the body on
	// some page loads and not others: runtime timing, not template.
	const residue = '<div id="modernizrx" style="display: none;"><style id="smodernizrx">@media (touch-enabled),(modernizr){#modernizr{top:9px;position:absolute}}</style></div>';
	const render = ( title: string, extra = '' ) => `<html><head><title>${ title }</title><style>.post{margin:0}</style></head><body><main id="content"><article class="post"><h1>${ title }</h1><p>${ title } body.</p></article></main>${ extra }</body></html>`;
	const base = { baseUrl: 'https://fixture.test/blog/first-post/' };

	it( 'derives a member whose light render lacks the representative\'s leftover test styles', () => {
		const result = deriveMemberDocument( { ...base, repServerHtml: render( 'First Post', residue ), repProcessedHtml: render( 'First Post' ), memberServerHtml: render( 'Second Post' ) } );
		expect( result.ok ).toBe( true );
		if ( result.ok ) expect( result.html ).toContain( '<h1>Second Post</h1>' );
		const reverse = deriveMemberDocument( { ...base, repServerHtml: render( 'First Post' ), repProcessedHtml: render( 'First Post' ), memberServerHtml: render( 'Second Post', residue ) } );
		expect( reverse.ok ).toBe( true );
		if ( reverse.ok ) expect( reverse.html ).not.toContain( 'modernizr' );
	} );

	it( 'still splits on an authored style difference', () => {
		const authored = '<style>.post{margin:2rem}</style>';
		expect( deriveMemberDocument( { ...base, repServerHtml: render( 'First Post' ), repProcessedHtml: render( 'First Post' ), memberServerHtml: render( 'Second Post', authored ) } ) ).toMatchObject( { ok: false, gate: { code: 'cluster_key_mismatch' } } );
	} );
} );

describe( 'per-load tokens in script URLs (#2712)', () => {
	const part = ( value: unknown ) => Buffer.from( JSON.stringify( value ) ).toString( 'base64url' );
	/** A synthetic JWT: real shape, neutral claims, no real signature. */
	const token = ( issued: number ) => `${ part( { alg: 'HS256', typ: 'JWT' } ) }.${ part( { sub: 'fixture', exp: issued } ) }.${ part( `signature ${ issued }` ) }`;
	const render = ( title: string, src: string ) => `<html><head><title>${ title }</title></head><body><main><h1>${ title }</h1><p>${ title } body</p></main><script src="${ src }"></script></body></html>`;
	const tracker = ( issued: number, path = '/tracker.js', mode = 'live' ) => `${ path }?mode=${ mode }&amp;session=${ token( issued ) }`;
	const derive = ( memberSrc: string, options: Partial< Parameters< typeof deriveMemberDocument >[ 0 ] > = {} ) => deriveMemberDocument( {
		repServerHtml: render( 'One', tracker( 1001 ) ),
		// The capture is another page load than the light render, so it holds a third token.
		repProcessedHtml: render( 'One', `https://fixture.test${ tracker( 1000 ) }` ),
		memberServerHtml: render( 'Two', memberSrc ),
		baseUrl: 'https://fixture.test/one/',
		...options,
	} );

	it( 'derives a member whose script URL carries its own token, and ships that token', () => {
		const result = derive( tracker( 1002 ) );
		expect( result ).toMatchObject( { ok: true } );
		if ( ! result.ok ) return;
		expect( result.html ).toContain( '<h1>Two</h1>' );
		expect( result.html ).toContain( `https://fixture.test${ tracker( 1002 ) }` );
		expect( result.html ).not.toContain( token( 1000 ) );
		expect( result.html ).not.toContain( token( 1001 ) );
	} );

	it.each( [
		[ 'path', tracker( 1002, '/other.js' ) ],
		[ 'host', tracker( 1002, 'https://other.test/tracker.js' ) ],
		[ 'ordinary parameter', tracker( 1002, '/tracker.js', 'test' ) ],
		[ 'token parameter name', tracker( 1002 ).replace( 'session=', 'visitor=' ) ],
		[ 'missing token parameter', '/tracker.js?mode=live' ],
		[ 'token replaced by an ordinary value', '/tracker.js?mode=live&amp;session=abc' ],
		[ 'dotted value that is not a token', '/tracker.js?mode=live&amp;session=1.22.333' ],
	] )( 'still rejects a different %s', ( _name, src ) => {
		expect( derive( src ) ).toMatchObject( { ok: false, gate: { code: 'cluster_key_mismatch' } } );
	} );

	it( 'still rejects dotted ordinary values that differ', () => {
		const versioned = ( version: string ) => `/tracker.js?v=${ version }`;
		expect( derive( versioned( '1.2.4' ), { repServerHtml: render( 'One', versioned( '1.2.3' ) ) } ) ).toMatchObject( { ok: false, gate: { code: 'cluster_key_mismatch' } } );
	} );

	it( 'names the documents the gate compared', () => {
		const other = '/other.js';
		expect( derive( other ) ).toMatchObject( { gate: { reason: 'the member server document no longer matches its cluster fingerprint' } } );
		expect( derive( other, { documents: 'rendered' } ) ).toMatchObject( { gate: { reason: 'the member rendered document no longer matches its cluster fingerprint' } } );
		const rewritten = { repProcessedHtml: render( 'Rewritten', tracker( 1000 ) ), documents: 'rendered' as const };
		expect( derive( tracker( 1001 ), rewritten ) ).toMatchObject( { gate: { code: 'slot_anchor_unmapped', reason: expect.stringMatching( /than in its rendered document$/ ) } } );
	} );
} );

describe( 'members that show the same content as the representative', () => {
	// Four tag pages that list the same single post.
	const tag = ( name: string, processed = '' ) => `<!doctype html><html><head><title>${ name } | Journal</title><link rel="canonical" href="https://example.com/tags/${ name }"><meta property="og:title" content="${ name } | Journal"><meta property="og:url" content="https://example.com/tags/${ name }"><meta name="description" content="Posts about ${ name }"></head><body${ processed }><main><h1>Journal</h1><article><h2>One post</h2><p>Text</p></article></main></body></html>`;
	const derive = ( member: string ) => {
		const derived = deriveMemberDocument( { repServerHtml: tag( 'doubt' ), repProcessedHtml: tag( 'doubt', ' data-captured' ), memberServerHtml: member, baseUrl: 'https://example.com/tags/doubt' } );
		if ( ! derived.ok ) throw new Error( derived.gate.reason );
		return derived;
	};

	it( 'keeps the title, address and description of its own', () => {
		const derived = derive( tag( 'risk' ) );
		expect( derived.stats ).toEqual( { slots: 0, subtreeSlots: 0 } );
		expect( derived.html ).toContain( '<title>risk | Journal</title>' );
		expect( derived.html ).toContain( 'rel="canonical" href="https://example.com/tags/risk"' );
		expect( derived.html ).toContain( 'content="Posts about risk"' );
		expect( derived.html ).toContain( '<body data-captured' );
		expect( derived.html ).not.toContain( 'doubt' );
	} );

	it( 'leaves the captured document alone when the head is the same as well', () => {
		expect( derive( tag( 'doubt' ) ).html ).toBe( tag( 'doubt', ' data-captured' ) );
	} );
} );
