import { createHash } from 'node:crypto';
import * as cheerio from 'cheerio';
import { cssIdentifier } from './css-scope.js';

/** Owned portable runtime, injected only after source scripts have been removed.
 * Native WAAPI preserves multiple effects and their composition without replacing
 * an authored CSS animation list. The browser still owns scroll progress.
 */
export const NATIVE_VIEW_TIMELINE_RUNTIME = `(()=>{
const mounted=new WeakMap();
function mount(){
 if(typeof ViewTimeline==='undefined'){document.querySelectorAll('[data-blocks-engine-capture-native-effects]').forEach(target=>target.setAttribute('data-blocks-engine-capture-native-runtime-loss','ViewTimeline unavailable'));return}
 document.querySelectorAll('[data-blocks-engine-capture-native-effects]').forEach(target=>{
  const rendered=target.getClientRects().length>0;
  if(mounted.has(target)){if(rendered)return;mounted.get(target).forEach(dispose=>dispose());mounted.delete(target)}
  if(!rendered)return;
  const scope=target.closest('[data-blocks-engine-capture-document-scope]')||document;
  const find=token=>{const candidates=Array.from(scope.querySelectorAll('[data-blocks-engine-capture-native-node]'));if(scope instanceof Element&&scope.hasAttribute('data-blocks-engine-capture-native-node'))candidates.unshift(scope);const nodes=candidates.filter(node=>node.getAttribute('data-blocks-engine-capture-native-node')===token&&(node.closest('[data-blocks-engine-capture-document-scope]')||document)===scope);return nodes.length===1?nodes[0]:null};
  let configs;try{configs=JSON.parse(target.getAttribute('data-blocks-engine-capture-native-effects'))}catch{return}
  if(!Array.isArray(configs))return;
  const disposers=[];mounted.set(target,disposers);
  configs.forEach(config=>{
   const subject=find(config.subject),source=config.source==='root'?document.scrollingElement:find(config.source);
    if(!subject||!source){target.setAttribute('data-blocks-engine-capture-native-runtime-loss','subject or source binding missing or ambiguous');return}
   try{
    const timeline=new ViewTimeline({subject,axis:config.axis,inset:config.inset});
    if(timeline.source!==source){target.setAttribute('data-blocks-engine-capture-native-runtime-loss','timeline source changed');return}
    const effect=new KeyframeEffect(target,config.frames,{...config.timing,composite:config.composite});
    const animation=new Animation(effect,timeline);
    const horizontal=getComputedStyle(source).writingMode==='horizontal-tb',vertical=config.axis==='y'||(config.axis==='block'&&horizontal)||(config.axis==='inline'&&!horizontal);
    const extent=node=>vertical?node.clientHeight:node.clientWidth;
    function update(){for(const name of ['rangeStart','rangeEnd']){const range=config[name];animation[name]=range.coverExtent?'cover calc(0% + '+(extent(subject)+extent(source))+'px)':range.value}}
    update();animation.play();
    disposers.push(()=>animation.cancel());
    if(config.rangeStart.coverExtent||config.rangeEnd.coverExtent){const observer=new ResizeObserver(update);observer.observe(subject);observer.observe(source);addEventListener('resize',update);disposers.push(()=>{observer.disconnect();removeEventListener('resize',update)})}
   }catch(error){target.setAttribute('data-blocks-engine-capture-native-runtime-loss',String(error))}
  });
 });
}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',mount,{once:true});else mount();
addEventListener('resize',mount);
})();`;

export function wireNativeViewTimelines( html: string ): string {
	if ( ! html.includes( 'data-blocks-engine-capture-native-effects=' ) ) return html;
	const $ = cheerio.load( html );
	if ( ! $( '[data-blocks-engine-capture-native-effects]' ).length ) return html;
	$( 'script[data-blocks-engine-capture-native-view-timeline-runtime]' ).remove();
	$( 'head' ).append( `<script data-blocks-engine-capture-native-view-timeline-runtime>${ NATIVE_VIEW_TIMELINE_RUNTIME }</script>` );
	return $.html();
}

interface NativeEffectConfig {
	subject: string;
	source: string;
	axis: string;
	inset: string;
	frames: Array< Record< string, string | number | null > >;
	timing: Record< string, string | number >;
	composite: string;
	cssAnimated?: boolean;
	rangeStart: { value: string; coverExtent?: true };
	rangeEnd: { value: string; coverExtent?: true };
}

const FRAME_FIELDS = new Set( [ 'offset', 'computedOffset', 'easing', 'composite' ] );

/** The effect's `@keyframes` body and timing function, or undefined when CSS cannot say the same thing. */
function cssKeyframes( { frames, timing, composite }: NativeEffectConfig ): { body: string; easing: string } | undefined {
	const plain = composite === 'replace' && timing.duration === 'auto' && timing.delay === 0 && timing.endDelay === 0 &&
		timing.iterationStart === 0 && timing.iterations === 1;
	if ( ! plain || frames.length < 2 || frames.some( frame => frame.composite !== 'auto' ) ) return undefined;
	// An effect's own easing spans all of its keyframes; a CSS timing function
	// applies between each two. They agree only when there is a single interval.
	const linear = timing.easing === 'linear';
	if ( ! linear && ( frames.length !== 2 || frames[ 0 ].easing !== 'linear' ) ) return undefined;
	const body = frames.map( frame => {
		const declarations = Object.entries( frame ).filter( ( [ name ] ) => ! FRAME_FIELDS.has( name ) ).map( ( [ name, value ] ) =>
			`${ name.startsWith( '--' ) ? name : name === 'cssFloat' ? 'float' : name.replace( /[A-Z]/g, letter => `-${ letter.toLowerCase() }` ).replace( /^webkit-/, '-webkit-' ) }:${ value }` );
		if ( linear && frame.easing !== 'linear' ) declarations.push( `animation-timing-function:${ frame.easing }` );
		return `${ Number( frame.computedOffset ) * 100 }%{${ declarations.join( ';' ) }}`;
	} ).join( '' );
	return { body, easing: linear ? 'linear' : String( timing.easing ) };
}

/**
 * State one device document's native effects as CSS scroll-driven animations.
 *
 * A stylesheet goes where a script cannot: the assembly scopes it to its own
 * device and follows ids it renames, and an importer that drops scripts keeps it.
 * An effect CSS cannot state, or whose elements have no unique id to select
 * them by, keeps its binding for the runtime above.
 */
export function nativeViewTimelinesAsCss( html: string ): string {
	if ( ! html.includes( 'data-blocks-engine-capture-native-effects=' ) ) return html;
	const $ = cheerio.load( html );
	const selector = ( node: ReturnType< typeof $ > ): string | undefined => {
		const id = node.attr( 'id' );
		return id && $( '[id]' ).filter( ( _index, other ) => $( other ).attr( 'id' ) === id ).length === 1 ? `#${ cssIdentifier( id ) }` : undefined;
	};
	const name = ( prefix: string, content: string ) => `${ prefix }-${ createHash( 'sha256' ).update( content ).digest( 'hex' ).slice( 0, 12 ) }`;
	const timelines = new Map< string, Map< string, string > >();
	const keyframes = new Map< string, string >();
	const rules: string[] = [];
	$( '[data-blocks-engine-capture-native-effects]' ).each( ( _index, element ) => {
		const target = $( element );
		const targetSelector = selector( target );
		let configs: NativeEffectConfig[];
		try { configs = JSON.parse( target.attr( 'data-blocks-engine-capture-native-effects' )! ); } catch { return; }
		if ( ! targetSelector || ! Array.isArray( configs ) || configs.length === 0 ) return;
		const effects = configs.flatMap( config => {
			const subject = target.closest( `[data-blocks-engine-capture-native-node="${ config.subject }"]` );
			const subjectSelector = selector( subject );
			const frames = cssKeyframes( config );
			// A named timeline reaches the subject and its descendants. An
			// authored CSS animation owns the property these rules would set.
			if ( config.cssAnimated !== false || config.source !== 'root' || config.inset !== 'auto' || ! subjectSelector || ! frames ) return [];
			return [ { config, subjectSelector, frames, timeline: name( '--native-view', `${ subjectSelector } ${ config.axis }` ), animation: name( 'native-view', frames.body ) } ];
		} );
		if ( effects.length !== configs.length ) return;
		// Subject plus scrollport is by definition the whole cover range.
		const edge = ( range: NativeEffectConfig[ 'rangeStart' ] ) => range.coverExtent ? 'cover 100%' : range.value;
		for ( const { subjectSelector, timeline, config, animation, frames } of effects ) {
			timelines.set( subjectSelector, ( timelines.get( subjectSelector ) ?? new Map() ).set( timeline, config.axis ) );
			keyframes.set( animation, frames.body );
		}
		const list = ( value: ( effect: typeof effects[ number ] ) => string ) => effects.map( value ).join( ',' );
		rules.push( `${ targetSelector }{animation:${ list( ( { animation, frames, config } ) => `${ animation } auto ${ frames.easing } ${ config.timing.direction } ${ config.timing.fill }` ) };` +
			`animation-timeline:${ list( effect => effect.timeline ) };animation-range-start:${ list( effect => edge( effect.config.rangeStart ) ) };animation-range-end:${ list( effect => edge( effect.config.rangeEnd ) ) }}` );
		target.removeAttr( 'data-blocks-engine-capture-native-effects' ).removeAttr( 'data-blocks-engine-capture-native-profile' );
	} );
	if ( rules.length === 0 ) return html;
	if ( ! $( '[data-blocks-engine-capture-native-effects]' ).length ) $( '[data-blocks-engine-capture-native-node]' ).removeAttr( 'data-blocks-engine-capture-native-node' );
	// Without scroll timelines an automatic duration ends at once and would pin the last keyframe.
	const css = `@supports (animation-timeline:view()){${ [ ...timelines ].map( ( [ subject, names ] ) => `${ subject }{view-timeline:${ [ ...names ].map( ( [ timeline, axis ] ) => `${ timeline } ${ axis }` ).join( ',' ) }}` ).join( '' ) }${ rules.join( '' ) }}` +
		[ ...keyframes ].map( ( [ animation, body ] ) => `@keyframes ${ animation }{${ body }}` ).join( '' );
	$( 'head' ).append( $( '<style>' ).text( css ) );
	return $.html();
}
