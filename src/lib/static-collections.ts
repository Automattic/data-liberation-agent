import * as cheerio from 'cheerio';
import type { CapturedDialogInteraction } from './screenshot/interaction-capture.js';
import { collectionItemHasResource } from './screenshot/finite-bootstrap.js';
import { COLLECTION_STATUS_SCHEMA, FINITE_BOOTSTRAP_SCHEMA } from './diagnostics/schemas.js';

const RUNTIME = `(function(){var configs=__CONFIG__;
function nodes(selector,root){return Array.prototype.slice.call((root||document).querySelectorAll(selector));}
function arrange(root,keys){var items=nodes('[data-blocks-engine-capture-collection-item]',root);if(!items.length||!keys||!keys.length)return;var parent=items[0].parentNode,byKey={};items.forEach(function(item){byKey[item.getAttribute('data-blocks-engine-capture-collection-item')]=item;});keys.forEach(function(key){if(byKey[key])parent.appendChild(byKey[key]);});items.forEach(function(item){var key=item.getAttribute('data-blocks-engine-capture-collection-item');if(keys.indexOf(key)===-1)parent.appendChild(item);});}
function writeStatus(label,count,raw){var template=label.getAttribute('data-blocks-engine-capture-status-template');if(!template)return;var text=template.split('{count}').join(String(count)).split('{query}').join(raw);if(!label.children.length)label.textContent=text;else{var node=null;for(var i=0;i<label.childNodes.length;i++)if(label.childNodes[i].nodeType===3&&label.childNodes[i].textContent.trim())node=label.childNodes[i];if(node)node.textContent=text;}}
function applyStatus(root,count,raw,searching){var key=root.getAttribute('data-blocks-engine-capture-collection');nodes('[data-blocks-engine-capture-collection-status="'+key+'"]').forEach(function(node){node.hidden=!searching||(count===0&&node.getAttribute('data-blocks-engine-capture-status-hide-zero')==='true');if(node.hidden)return;if(node.hasAttribute('data-blocks-engine-capture-status-template'))writeStatus(node,count,raw);nodes('[data-blocks-engine-capture-status-template]',node).forEach(function(label){writeStatus(label,count,raw);});});}
function refresh(root){var config=configs[root.getAttribute('data-blocks-engine-capture-collection')],field=document.querySelector('[data-blocks-engine-capture-collection-field="'+root.getAttribute('data-blocks-engine-capture-collection')+'"]');if(!config||!field)return;
var raw=field.value,query=raw.toLowerCase(),category=Number(root.getAttribute('data-blocks-engine-capture-collection-category')),mode=config.mode||'category-and-query',globalSearch=mode==='category-or-global-search'&&query!=='',count=0;
var categoryOrder=config.categoryOrders&&config.categoryOrders[category];arrange(root,globalSearch?config.order:(categoryOrder||config.order));
nodes('[data-blocks-engine-capture-collection-item]',root).forEach(function(item){var walker=document.createTreeWalker(item,NodeFilter.SHOW_TEXT),parts=[];while(walker.nextNode())parts.push(walker.currentNode.textContent);var members=JSON.parse(item.getAttribute('data-blocks-engine-capture-collection-members')),text=parts.join(' ').replace(/\\s+/g,' ').trim().toLowerCase();var show=globalSearch?text.indexOf(query)!==-1:members.indexOf(category)!==-1&&(mode==='category-or-global-search'||text.indexOf(query)!==-1);item.hidden=!show;if(show)count++;});
var empty=document.querySelector('[data-blocks-engine-capture-collection-empty="'+root.getAttribute('data-blocks-engine-capture-collection')+'"]');if(empty){empty.hidden=count!==0;if(config.emptyTemplate)empty.innerHTML=config.emptyTemplate.split('__DLA_QUERY__').join(field.value.replace(/[&<>"]/g,function(ch){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[ch];}));}
applyStatus(root,count,raw,globalSearch);
nodes('[data-blocks-engine-capture-collection-category-control="'+root.getAttribute('data-blocks-engine-capture-collection')+'"]').forEach(function(button){button.hidden=globalSearch;if(globalSearch)return;var index=Number(button.getAttribute('data-blocks-engine-capture-collection-index')),attrs=config.categories[index][index===category?'active':'inactive'];Object.keys(attrs).forEach(function(name){if(attrs[name]===null)button.removeAttribute(name);else button.setAttribute(name,attrs[name]);});button.setAttribute('aria-pressed',String(index===category));});}
document.addEventListener('input',function(event){var key=event.target.getAttribute&&event.target.getAttribute('data-blocks-engine-capture-collection-field');if(key===null||key===undefined)return;nodes('[data-blocks-engine-capture-collection="'+key+'"]').forEach(refresh);});
document.addEventListener('click',function(event){var control=event.target.closest&&event.target.closest('[data-blocks-engine-capture-collection-category-control]');if(!control)return;var key=control.getAttribute('data-blocks-engine-capture-collection-category-control');nodes('[data-blocks-engine-capture-collection="'+key+'"]').forEach(function(root){root.setAttribute('data-blocks-engine-capture-collection-category',control.getAttribute('data-blocks-engine-capture-collection-index'));refresh(root);});});
})();`;

/** Keep a single authoring tree. Filtering changes visibility, never swaps content. */
export function wireCapturedCollections( html: string, states: CapturedDialogInteraction[] ): string {
	const verified = states.filter( state => state.kind === 'typed-search' && state.status === 'captured' && state.collectionFilter?.replay === 'verified' && state.collectionFilter.restoration === 'verified' );
	if ( !verified.length ) return html;
	const $ = cheerio.load( html );
	const configs: Array<{ mode: string; order?: string[]; categoryOrders?: string[][]; emptyTemplate?: string; categories: Array<{active: Record<string, string|null>; inactive: Record<string, string|null>}> }> = [];
	for ( const state of verified ) {
		const evidence = state.collectionFilter!;
		const finite = evidence.finiteBootstrap?.schema === FINITE_BOOTSTRAP_SCHEMA && evidence.finiteBootstrap.mode === 'category-or-global-search' && evidence.finiteBootstrap.coverage === 'complete' && evidence.network.dataRequests === 'observed-response-replay' && evidence.network.verification === 'intercepted-observed-responses';
		if ( ! finite && evidence.network.dataRequests !== 'blocked' ) continue;
		const copies = collectionCopies( $, evidence );
		if ( ! copies.length ) continue;
		for ( const copy of copies ) {
		const field = copy.field, target = copy.target;
		const key = String( configs.length );
		const textOf = ( element: import('domhandler').AnyNode ): string => element.type === 'text' ? element.data : 'children' in element ? element.children.map( textOf ).join( ' ' ) : '';
		const normalize = ( value: string ) => value.replace( /\s+/g, ' ' ).trim();
		let container = target;
		for ( let depth = 0; depth < ( evidence.itemDepth ?? 0 ); depth++ ) {
			if ( container.children().length !== 1 ) break;
			container = container.children().first();
		}
		const children = container.children().toArray().filter( element => ! $( element ).attr( 'data-blocks-engine-capture-collection-empty' ) );
		const used = new Set<string>();
		const identities = children.map( element => {
			const text = normalize( textOf( element ) );
			const item = evidence.items.find( candidate => ! used.has( candidate.key ) && ( candidate.text === text || ( finite && text.length >= 8 && candidate.text.startsWith( text ) ) ) );
			if ( item ) used.add( item.key );
			return item;
		} );
		if ( identities.some( item => ! item ) || ( ! finite && children.length !== evidence.items.length ) ) continue;
		if ( finite && ( evidence.finiteBootstrap?.resources !== 'text-only' || evidence.items.some( item => ! used.has( item.key ) && collectionItemHasResource( item.html ) ) ) ) continue;
		if ( finite && used.size !== children.length ) continue;
		const byKey = new Map<string, import('domhandler').Element>();
		children.forEach( ( element, index ) => {
			const item = identities[ index ]!;
			if ( finite && item.text !== normalize( textOf( element ) ) ) {
				if ( collectionItemHasResource( item.html ) ) return;
				const inner = cheerio.load( item.html, null, false )( '*' ).first().html();
				if ( inner ) $( element ).html( inner );
			}
			$( element ).attr( 'data-blocks-engine-capture-collection-item', item.key ).attr( 'data-blocks-engine-capture-collection-members', JSON.stringify( item.categories ) );
			byKey.set( item.key, element );
		} );
		if ( finite ) {
			for ( const item of evidence.items ) {
				if ( byKey.has( item.key ) ) continue;
				container.append( item.html );
				const added = container.children().last();
				added.attr( 'data-blocks-engine-capture-collection-item', item.key ).attr( 'data-blocks-engine-capture-collection-members', JSON.stringify( item.categories ) );
				byKey.set( item.key, added.get( 0 ) as import('domhandler').Element );
			}
			const categoryOrder = evidence.finiteBootstrap!.order.categoryKeys[ evidence.initialCategory ] ?? [];
			const restingOrder = evidence.finiteBootstrap!.order.categoriesAgree
				? evidence.items.map( item => item.key )
				: [ ...categoryOrder, ...evidence.items.map( item => item.key ).filter( key => ! categoryOrder.includes( key ) ) ];
			for ( const key of restingOrder ) {
				const node = byKey.get( key );
				const item = evidence.items.find( candidate => candidate.key === key );
				if ( ! node || ! item ) continue;
				container.append( node );
				if ( item.categories.includes( evidence.initialCategory ) ) $( node ).removeAttr( 'hidden' );
				else $( node ).attr( 'hidden', '' );
			}
		}
		target.attr( 'data-blocks-engine-capture-collection', key ).attr( 'data-blocks-engine-capture-collection-category', String( evidence.initialCategory ) ).attr( 'data-blocks-engine-capture-collection-mode', finite ? 'category-or-global-search' : 'category-and-query' );
		field.attr( 'data-blocks-engine-capture-collection-field', key );
		if ( finite && evidence.finiteBootstrap?.status?.schema === COLLECTION_STATUS_SCHEMA ) insertObservedStatus( $, target, evidence.finiteBootstrap.status, key );
		const empty = `<div data-blocks-engine-capture-collection-empty="${key}" hidden>${ evidence.emptyHtml }</div>`;
		if ( evidence.emptyPlacement === 'after' ) target.after( empty ); else target.append( empty );
		const attributes = ( markup: string ) => {
			const node = cheerio.load( markup, null, false )( '*' ).first();
			return Object.fromEntries( ['class','style','aria-selected','data-state'].map( name => [name, node.attr( name ) ?? null] ) );
		};
		const categories = evidence.categories.map( category => {
			const control = copy.root.find( category.selector );
			const chosen = control.length === 1 ? control : controlByLabel( $, copy.root, category.label );
			if ( chosen?.length ) chosen.attr( 'data-blocks-engine-capture-collection-category-control', key ).attr( 'data-blocks-engine-capture-collection-index', String( category.index ) ).attr( 'aria-pressed', String( category.index === evidence.initialCategory ) );
			return { active: attributes( category.activeHtml ), inactive: attributes( category.inactiveHtml ) };
		});
		configs.push({ mode: finite ? 'category-or-global-search' : 'category-and-query', ...( finite ? { order: evidence.finiteBootstrap!.order.keys, categoryOrders: evidence.finiteBootstrap!.order.categoryKeys } : {} ), ...( evidence.emptyBindsQuery ? { emptyTemplate: evidence.emptyHtml } : {} ), categories });
		}
	}
	if ( configs.length ) $( 'head' ).append( `<style data-blocks-engine-capture-collection-visibility>[data-blocks-engine-capture-collection-item][hidden],[data-blocks-engine-capture-collection-empty][hidden],[data-blocks-engine-capture-collection-category-control][hidden],[data-blocks-engine-capture-collection-status][hidden]{display:none!important}</style><script data-blocks-engine-capture-collection-runtime>${RUNTIME.replace( '__CONFIG__', JSON.stringify( configs ).replace( /</g, '\\u003c' ) )}</script>` );
	return $.html();
}

function insertObservedStatus( $: cheerio.CheerioAPI, target: cheerio.Cheerio<import('domhandler').AnyNode>, status: { nodes: Array<{ html: string; placement: 'before-items' | 'after-items'; hidesAtZero: boolean }> }, key: string ) {
	const markup = ( node: { html: string; hidesAtZero: boolean } ) => {
		const fragment = cheerio.load( node.html, null, false );
		const root = fragment.root().children().first();
		root.attr( 'data-blocks-engine-capture-collection-status', key ).attr( 'hidden', '' );
		if ( node.hidesAtZero ) root.attr( 'data-blocks-engine-capture-status-hide-zero', 'true' );
		const mark = ( element: cheerio.Cheerio<import('domhandler').Element> ) => {
			const own = element.contents().toArray().filter( child => child.type === 'text' ).map( child => child.data ?? '' ).join( ' ' ).replace( /\s+/g, ' ' ).trim();
			if ( own.includes( '{count}' ) || own.includes( '{query}' ) ) element.attr( 'data-blocks-engine-capture-status-template', own );
			element.children().each( ( _, child ) => mark( fragment( child ) ) );
		};
		mark( root );
		return fragment.html();
	};
	const before = status.nodes.filter( node => node.placement === 'before-items' );
	const after = status.nodes.filter( node => node.placement === 'after-items' );
	for ( const node of before ) target.before( markup( node ) );
	for ( const node of after ) target.after( markup( node ) );
}

function collectionCopies( $: cheerio.CheerioAPI, evidence: NonNullable<CapturedDialogInteraction['collectionFilter']> ) {
	const field = $( evidence.field.selector );
	const target = $( evidence.target.selector );
	if ( field.length === 1 && target.length === 1 ) return [ { field, target, root: target.parent() } ];
	const labels = evidence.categories.map( category => category.label ).filter( Boolean );
	const needle = evidence.items.find( item => item.categories.includes( evidence.initialCategory ) )?.text.split( '?' )[ 0 ];
	if ( ! labels.length || ! needle ) return [];
	const copies: Array<{ field: cheerio.Cheerio<import('domhandler').Element>; target: cheerio.Cheerio<import('domhandler').Element>; root: cheerio.Cheerio<import('domhandler').AnyNode> }> = [];
	$( 'input[type="text"], input[type="search"]' ).each( ( _, element ) => {
		let node = $( element ).parent();
		for ( let depth = 0; depth < 16 && node.length; depth++ ) {
			const text = node.text().replace( /\s+/g, ' ' );
			if ( labels.every( label => text.includes( label ) ) && text.includes( needle ) ) {
				const located = smallestContaining( $, node, evidence.items.filter( item => item.categories.includes( evidence.initialCategory ) ).map( item => item.text.split( '?' )[ 0 ] ) );
				if ( located ) copies.push( { field: $( element ), target: located, root: node } );
				break;
			}
			const parent = node.parent();
			if ( ! parent.length ) break;
			node = parent;
		}
	} );
	return copies;
}

function smallestContaining( $: cheerio.CheerioAPI, root: cheerio.Cheerio<import('domhandler').AnyNode>, needles: string[] ) {
	let best: cheerio.Cheerio<import('domhandler').Element> | null = null;
	let bestLength = Number.POSITIVE_INFINITY;
	root.find( '*' ).each( ( _, element ) => {
		const node = $( element );
		const text = node.text().replace( /\s+/g, ' ' );
		if ( ! needles.every( needle => text.includes( needle ) ) ) return;
		if ( text.length < bestLength ) {
			best = node;
			bestLength = text.length;
		}
	} );
	return best;
}

function controlByLabel( $: cheerio.CheerioAPI, root: cheerio.Cheerio<import('domhandler').AnyNode>, label: string ) {
	const match = root.find( '[role="tab"], button, [role="button"]' ).filter( ( _, element ) => $( element ).text().replace( /\s+/g, ' ' ).trim() === label );
	return match.length ? match.first() : null;
}
