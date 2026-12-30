import { describe, expect, it } from 'vitest';
import { declaredPostalAddress, declaredSiteName, siteNameFromRouteTitles } from './site-name.js';

describe( 'siteNameFromRouteTitles', () => {
	it( 'trims the discovered title to the segment every route repeats, wherever the site puts it', () => {
		expect( siteNameFromRouteTitles( 'Acme Auto | Auto Repair in Springfield', [ 'Acme Auto | Auto Repair in Springfield', 'Privacy Policy | Acme Auto' ] ) ).toBe( 'Acme Auto' );
		expect( siteNameFromRouteTitles( 'Home — Acme', [ 'Home — Acme', 'About – Acme', 'Contact - Acme' ] ) ).toBe( 'Acme' );
	} );

	it( 'names the site from the routes when discovery found no title', () => {
		expect( siteNameFromRouteTitles( undefined, [ 'Home | Acme', 'About | Acme' ] ) ).toBe( 'Acme' );
	} );

	it( 'keeps the discovered title without evidence that would trim it', () => {
		const title = 'Acme | Hand-made widgets';
		expect( siteNameFromRouteTitles( title, [ title ] ), 'one route' ).toBe( title );
		expect( siteNameFromRouteTitles( title, [ title, title ] ), 'every route repeats every segment' ).toBe( title );
		expect( siteNameFromRouteTitles( title, [ title, 'About' ] ), 'no shared segment' ).toBe( title );
		expect( siteNameFromRouteTitles( 'Acme', [ 'Home | Acme Inc', 'About | Acme Inc' ] ), 'a site name meta the routes spell differently' ).toBe( 'Acme' );
		expect( siteNameFromRouteTitles( 'Smith-Jones Law', [ 'Home | Smith-Jones Law', 'Team | Smith-Jones Law' ] ), 'hyphens inside a name are not separators' ).toBe( 'Smith-Jones Law' );
	} );
} );

describe( 'declaredSiteName', () => {
	it.each( [ 'Organization', 'LocalBusiness', 'Corporation', 'Restaurant', 'Store', 'ProfessionalService', 'NGO', 'EducationalOrganization' ] )( 'falls back to a declared %s name', type => {
		expect( declaredSiteName( `<script type="application/ld+json">{"@type":"${ type }","name":" Acme "}</script>` ) ).toBe( 'Acme' );
		expect( declaredSiteName( `<script type="application/ld+json">{"@graph":[{"@type":["Thing","${ type }"],"name":"Acme"}]}</script>` ) ).toBe( 'Acme' );
	} );

	it( 'prefers WebSite over Organization across nodes and scripts', () => {
		const organization = '<script type="application/ld+json">{"@type":"Organization","name":"Acme LLC"}</script>';
		const website = '<script type="application/ld+json">{"@type":"WebSite","name":"Acme"}</script>';
		expect( declaredSiteName( organization + website ) ).toBe( 'Acme' );
		expect( declaredSiteName( website + organization ) ).toBe( 'Acme' );
		expect( declaredSiteName( '<script type="application/ld+json">[{"@type":"Organization","name":"Acme LLC"},{"@type":["WebSite"],"name":"Acme"}]</script>' ) ).toBe( 'Acme' );
	} );

	it.each( [
		[ 'acmebakery', 'Acme Bakery', 'Acme Bakery' ],
		[ 'lepaindemie', 'Le Pain de Mie', 'Le Pain de Mie' ],
		[ 'grandduc', 'Grand Duc', 'Grand Duc' ],
		[ 'lepaindor', "Le pain d'Dor", "Le pain d'Dor" ],
		[ 'acme', 'Acme Bakery', 'acme' ],
		[ 'AcmeBakery', 'Acme Bakery', 'AcmeBakery' ],
	] )( 'names a site declared as %s by an organization spelled %s as %s', ( site, organization, name ) => {
		expect( declaredSiteName( `<script type="application/ld+json">[{"@type":"LocalBusiness","name":"${ organization }"},{"@type":"WebSite","name":"${ site }"}]</script>` ) ).toBe( name );
	} );

	it( 'ignores empty or non-string organization names', () => {
		expect( declaredSiteName( '<script type="application/ld+json">[{"@type":"Organization","name":" "},{"@type":"LocalBusiness","name":42}]</script>' ) ).toBeUndefined();
	} );

	it( 'reads the name a WebSite JSON-LD node declares', () => {
		const ld = ( json: string ) => `<head><script type="application/ld+json">${ json }</script></head>`;
		expect( declaredSiteName( ld( '{"@type":"WebSite","name":" Acme "}' ) ) ).toBe( 'Acme' );
		expect( declaredSiteName( ld( '{"@graph":[{"@type":"Person","name":"Jo"},{"@type":["WebSite"],"name":"Acme"}]}' ) ) ).toBe( 'Acme' );
		expect( declaredSiteName( ld( '{"@type":"Person","name":"Jo"}' ) + ld( '{bad' ) ), 'a person is not the site' ).toBeUndefined();
		expect( declaredSiteName( '<title>Acme</title>' ) ).toBeUndefined();
	} );
} );

describe( 'declaredPostalAddress', () => {
	const page = ( address: unknown, type = 'Store' ) => `<script type="application/ld+json">${ JSON.stringify( { '@graph': [ { '@type': 'WebSite', name: 'Shop' }, { '@type': type, name: 'Shop', address } ] } ) }</script>`;

	it.each( [
		[ 'a full address', { streetAddress: ' 1 Main St ', addressLocality: 'Springfield', addressRegion: 'IL', postalCode: '62701', addressCountry: 'US' }, { street_address: '1 Main St', locality: 'Springfield', region: 'IL', postal_code: '62701', country: 'US' } ],
		[ 'a Country node and only the declared parts', { addressLocality: 'Lyon', addressCountry: { '@type': 'Country', name: 'fr' } }, { locality: 'Lyon', country: 'FR' } ],
		[ 'a country name, which is not a code', { addressLocality: 'Lyon', addressCountry: 'France' }, undefined ],
		[ 'no country', { addressLocality: 'Lyon' }, undefined ],
	] )( 'reads %s', ( _label, address, expected ) => {
		expect( declaredPostalAddress( page( address ) ) ).toEqual( expected );
	} );

	it( 'reads only organizations', () => {
		expect( declaredPostalAddress( page( { addressCountry: 'US' }, 'Person' ) ) ).toBeUndefined();
	} );
} );
