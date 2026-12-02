import { describe, expect, it } from 'vitest';
import { declaredRuntimeEmoji, findAdapter } from '../index.js';
import { wordpressBlockLabel, WORDPRESS_BLOCK_LABEL, WORDPRESS_EMOJI_DECLARATION, wordpressRuntimeEmoji } from './index.js';

describe( 'WordPress-origin hooks', () => {
	it( 'names blocks from wrapper classes, skipping layout variants', () => {
		expect( wordpressBlockLabel( [ 'wp-block-group-is-layout-flex', 'wp-block-group' ] ) ).toBe( 'core/group' );
		expect( wordpressBlockLabel( [ 'wp-block-cover', 'alignfull' ] ) ).toBe( 'core/cover' );
		expect( wordpressBlockLabel( [ 'wp-block-group-is-layout-flex' ] ) ).toBeUndefined();
		expect( wordpressBlockLabel( [ 'hero', 'wp-block' ] ) ).toBeUndefined();
		const inPage = new Function( 'return (' + WORDPRESS_BLOCK_LABEL.factorySrc + ')' )()() as typeof wordpressBlockLabel;
		expect( inPage( [ 'wp-block-media-text' ] ) ).toBe( 'core/media-text' );
	} );

	it( 'reach core through the fallback adapter that WordPress origins resolve to', () => {
		const adapter = findAdapter( 'unknown' );
		expect( adapter?.id ).toBe( 'default' );
		expect( adapter?.liberation?.runtimeEmoji ).toBe( wordpressRuntimeEmoji );
		expect( adapter?.liberation?.regionLabel ).toBe( WORDPRESS_BLOCK_LABEL );
		expect( findAdapter( 'wix' )?.liberation?.regionLabel ).toBeUndefined();
	} );

	it( 'resolves the portable emoji declaration to the adapter runtime that wrote it', () => {
		expect( WORDPRESS_EMOJI_DECLARATION ).toBe( 'wordpress' );
		expect( declaredRuntimeEmoji( 'wordpress' ) ).toBe( wordpressRuntimeEmoji );
		expect( declaredRuntimeEmoji( 'other' ) ).toBeUndefined();
		expect( declaredRuntimeEmoji( undefined ) ).toBeUndefined();
	} );
} );
