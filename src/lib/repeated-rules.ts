import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import * as cheerio from 'cheerio';
import postcss, { type Rule } from 'postcss';

const DEVICES = 'data-blocks-engine-capture-device-style';
const MEDIA = 'data-blocks-engine-capture-source-media';
/** Learned geometry is read back by its own rules. */
const SHEETS = `style[${ DEVICES }]:not([data-blocks-engine-capture-fluid-rules])`;

interface DeviceSheet {
	css: string;
	media: string;
	/** The device documents that load the sheet. */
	devices: string[];
}

interface ParsedSheet {
	/** What each top-level rule states, in order; empty for a rule that has to stay. */
	rules: string[];
	/** The sheet adds a layer, whose place among the layers it may decide. */
	layered: boolean;
}

const digest = ( text: string ): string => createHash( 'sha256' ).update( text ).digest( 'base64' ).slice( 0, 22 );
const sheetKey = ( { css, media, devices }: DeviceSheet ): string => digest( JSON.stringify( [ css, media, [ ...devices ].sort() ] ) );
const topLevelRules = ( root: postcss.Root ): Rule[] => root.nodes.filter( ( node ): node is Rule => node.type === 'rule' );

function parseSheet( css: string ): ParsedSheet | undefined {
	let root: postcss.Root;
	try {
		root = postcss.parse( css );
	} catch {
		return undefined;
	}
	// A namespace gives the same selector another meaning.
	if ( root.nodes.some( node => node.type === 'atrule' && node.name.toLowerCase() === 'namespace' ) ) return undefined;
	return {
		// A layer named inside a rule takes its place among the layers there.
		rules: topLevelRules( root ).map( rule => /@layer\b/i.test( rule.toString() ) ? '' : digest( JSON.stringify( [ rule.selector, rule.nodes.map( String ) ] ) ) ),
		layered: /@layer\b/i.test( css ),
	};
}

/**
 * Which top-level rules of a page's sheets a later sheet states again in the
 * same words for every device that loads them. The later copy has the same
 * selector and declarations, so it beats the earlier one wherever both apply,
 * and whatever beats the later copy beats the earlier one too. Rules in an
 * at-rule stay: a layer or a condition decides about them.
 */
function repeatedRules( sheets: DeviceSheet[], parse: ( css: string ) => ParsedSheet | undefined ): Array< Set< number > > {
	const later = new Map< string, Set< string > >();
	const repeated = sheets.map( () => new Set< number >() );
	for ( let index = sheets.length - 1; index >= 0; index-- ) {
		const { css, media, devices } = sheets[ index ]!;
		const rules = parse( css )?.rules ?? [];
		for ( let at = rules.length - 1; at >= 0; at-- ) {
			if ( ! rules[ at ] ) continue;
			const identity = `${ media }\n${ rules[ at ] }`;
			const known = later.get( identity ) ?? new Set< string >();
			if ( devices.every( device => known.has( device ) ) ) repeated[ index ]!.add( at );
			for ( const device of devices ) known.add( device );
			later.set( identity, known );
		}
	}
	return repeated;
}

/**
 * Leaves rules out of the staged pages that never decide anything, because a
 * later sheet of the same page repeats them. Pages share their sheets, so a
 * sheet loses a rule only when every page that loads it can do without it: it
 * stays one sheet. A page's earlier copy of a whole sheet is emptied.
 */
export function dropRepeatedRules( htmlPaths: readonly string[] ): void {
	const parsed = new Map< string, ParsedSheet | undefined >();
	const parse = ( css: string ): ParsedSheet | undefined => {
		const key = digest( css );
		if ( ! parsed.has( key ) ) parsed.set( key, parseSheet( css ) );
		return parsed.get( key );
	};
	const read = ( htmlPath: string ) => {
		const $ = cheerio.load( readFileSync( htmlPath, 'utf8' ) );
		const elements = $( SHEETS ).toArray();
		const sheets = elements.map( element => ( {
			css: $( element ).html() ?? '',
			media: element.attribs[ MEDIA ] ?? 'all',
			devices: ( element.attribs[ DEVICES ] ?? '' ).split( /\s+/ ).filter( Boolean ),
		} ) );
		const keys = sheets.map( sheetKey );
		const copies = new Set( keys.flatMap( ( key, index ) => keys.lastIndexOf( key ) !== index && parse( sheets[ index ]!.css )?.layered === false ? [ index ] : [] ) );
		return { $, elements, sheets, keys, copies };
	};
	const droppable = new Map< string, Set< number > >();
	for ( const htmlPath of htmlPaths ) {
		const { sheets, keys, copies } = read( htmlPath );
		const kept = keys.flatMap( ( _key, index ) => copies.has( index ) ? [] : [ index ] );
		repeatedRules( kept.map( index => sheets[ index ]! ), parse ).forEach( ( rules, at ) => {
			const key = keys[ kept[ at ]! ]!, known = droppable.get( key );
			droppable.set( key, known ? new Set( [ ...known ].filter( rule => rules.has( rule ) ) ) : rules );
		} );
	}
	for ( const htmlPath of htmlPaths ) {
		const { $, elements, sheets, keys, copies } = read( htmlPath );
		let changed = false;
		elements.forEach( ( element, index ) => {
			const rules = droppable.get( keys[ index ]! );
			if ( copies.has( index ) ) $( element ).text( '' );
			else if ( rules?.size ) {
				const root = postcss.parse( sheets[ index ]!.css );
				topLevelRules( root ).forEach( ( rule, at ) => {
					if ( rules.has( at ) ) rule.remove();
				} );
				$( element ).text( root.toString() );
			} else return;
			changed = true;
		} );
		if ( changed ) writeFileSync( htmlPath, $.html() );
	}
}
