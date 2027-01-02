import { wireCapturedComponents } from './static-components.js';
import type { CapturedComponent } from './screenshot/component-states.js';
import * as cheerio from 'cheerio';
import { createHash, randomUUID } from 'node:crypto';
import type { AnyNode, Element } from 'domhandler';
import { nodePageHelpers } from './browser-kit/page-helpers.js';
import { DROPDOWN_ANCESTOR_ATTRIBUTE_PATTERN, MAX_DROPDOWN_ANCESTOR_DEPTH, type CapturedDropdownAncestorState } from './screenshot/dropdown-ancestor-state.js';
import { assembledDeviceDocuments, assembledDeviceGate, reconcileDeviceDocuments } from './device-reconciliation.js';
import { parseCss, projectStylesheet, scopeCss } from './css-scope.js';
import { wireCapturedCollections } from './static-collections.js';
import { hasPhrasingContent } from './html-content-model.js';
import { wireCapturedGalleries, wireGalleryDialog } from './static-galleries.js';
import {
	ROUTE_ANCHOR_GROUP,
	type CapturedDialogInteraction,
	type CapturedInitialDialog,
	type CapturedRouteNavigation,
	type InteractionStatesReport,
} from './screenshot/interaction-capture.js';
import type { DiagnosticCode } from './diagnostics/codes.js';
import { RESPONSIVE_DESKTOP_ONLY_CLASS, RESPONSIVE_MOBILE_ONLY_CLASS } from './viewport-correspondence.js';

/** Blocks Engine adopts at most this many triggers for one panel, and drops the whole group beyond it. */
export const MAX_TRIGGERS_PER_PANEL = 8;

// Base summary styling must lose to every author rule on the summary or
// details — e.g. a responsive `md:hidden` hamburger, or the `display:flex` a
// converted button had. Zero specificity (`:where(...)`) is not enough on its
// own: unlayered CSS beats every cascade layer, so Substack's
// `@layer legacy{.post-ufi .post-ufi-button{display:flex}}` lost to an
// unlayered `:where()` rule and the trigger wrapped onto two lines. The base
// rules therefore live in their own layer, declared first in <head> so it is
// the lowest-priority layer too (see wireCapturedDialogs).
const DISCLOSURE_BASE_CSS =
	'@layer data-blocks-engine-capture-disclosure-base{' +
	':where(details.data-blocks-engine-capture-disclosure>summary){list-style:none;cursor:pointer;display:inline-block}' +
	':where(details.data-blocks-engine-capture-disclosure>summary)::-webkit-details-marker{display:none}' +
	'}';
// State-driven dialog rules stay unlayered and keep their specificity so
// open/closed behavior cannot be overridden. Triggered dialogs keep the
// authored control and only position the sibling panel. Initial dialogs stay
// native details because they are not a layout child of the source page.
const DISCLOSURE_CSS =
	'details.data-blocks-engine-capture-disclosure[hidden]{display:none!important}' +
	'details.data-blocks-engine-capture-disclosure:not([open])>.data-blocks-engine-capture-dialog{display:none!important}' +
	'details.data-blocks-engine-capture-disclosure:not(.data-blocks-engine-capture-dropdown)[open]>.data-blocks-engine-capture-dialog{display:block;position:fixed;inset:0;z-index:2147483646;overflow:auto;background:#fff}' +
	'details.data-blocks-engine-capture-disclosure.data-blocks-engine-capture-dropdown{position:static}' +
	'details.data-blocks-engine-capture-disclosure.data-blocks-engine-capture-dropdown[open]>.data-blocks-engine-capture-dialog{display:block;position:absolute;top:100%;left:0;right:0;z-index:2147483646}' +
	'details.data-blocks-engine-capture-disclosure[open]>.data-blocks-engine-capture-dialog>:first-child{display:block!important;visibility:visible!important;opacity:1!important}' +
	'details.data-blocks-engine-capture-initial-dialog>summary{position:fixed;z-index:2147483647;right:1rem;top:1rem}' +
	'details.data-blocks-engine-capture-initial-dialog:not([open])>summary{display:none!important}' +
	'[data-blocks-engine-capture-dialog-panel][hidden]:not([data-blocks-engine-capture-resting-panel]),[data-blocks-engine-capture-dialog-close][hidden]{display:none!important}' +
	'[data-blocks-engine-capture-dialog-panel]:not(.data-blocks-engine-capture-dropdown):not([data-blocks-engine-capture-resting-panel]):not([hidden]){display:block;position:fixed;inset:0;z-index:2147483646;overflow:auto;background:#fff}' +
	'[data-blocks-engine-capture-dialog-panel].data-blocks-engine-capture-dropdown:not([data-blocks-engine-capture-existing-panel]):not([data-blocks-engine-capture-observed-placement]):not([hidden]){display:block;position:absolute;top:100%;left:0;right:0;z-index:2147483646}' +
	'[data-blocks-engine-capture-dialog-panel]:not([data-blocks-engine-capture-resting-panel]):not([data-blocks-engine-capture-observed-placement]):not([hidden])>:first-child{display:block!important;visibility:visible!important;opacity:1!important}' +
	'.data-blocks-engine-capture-generated-close:not([hidden]){position:fixed;z-index:2147483647;right:1rem;top:1rem;padding:.5rem .75rem;background:#fff;color:#111;border:1px solid currentColor;border-radius:.25rem}';

const DISCLOSURE_RUNTIME = `(function(){
function triggers(){return document.querySelectorAll('[data-blocks-engine-capture-dialog-trigger]');}
function panel(trigger){var id=trigger.getAttribute('aria-controls');return id?document.getElementById(id):null;}
function closeFor(trigger){var id=trigger.getAttribute('aria-controls');return id?document.querySelector('[data-blocks-engine-capture-dialog-close="'+id+'"]'):null;}
function concealed(trigger){var style=getComputedStyle(trigger);if(style.display==='none'||style.visibility==='hidden')return true;var rect=trigger.getBoundingClientRect();return rect.width===0||rect.height===0;}
function ancestorBindings(trigger){try{return JSON.parse(trigger.getAttribute('data-blocks-engine-capture-dialog-ancestor-state')||'[]');}catch(error){return [];}}
function classTokens(value){return (value||'').split(/\\s+/).filter(Boolean);}
function ancestorAt(trigger,depth){var node=trigger;while(depth--&&node)node=node.parentElement;return node;}
function triggerBindings(trigger){try{return JSON.parse(trigger.getAttribute('data-blocks-engine-capture-dialog-trigger-state')||'[]');}catch(error){return [];}}
function applyTrigger(trigger,open){triggerBindings(trigger).forEach(function(binding){var node=binding.selector?trigger.querySelector(binding.selector):trigger;if(!node)return;var target=classTokens((open?binding.opened:binding.closed).class);classTokens((open?binding.closed:binding.opened).class).forEach(function(token){if(target.indexOf(token)<0)node.classList.remove(token);});target.forEach(function(token){node.classList.add(token);});});}
function applyAncestors(trigger,open){ancestorBindings(trigger).forEach(function(binding){var node=ancestorAt(trigger,binding.depth);if(!node)return;
  Object.keys(binding.closed).forEach(function(name){var value=open?binding.opened[name]:binding.closed[name];
    if(!open){var owner=Array.prototype.find.call(triggers(),function(other){return other!==trigger&&!concealed(other)&&other.getAttribute('aria-expanded')==='true'&&ancestorBindings(other).some(function(row){return ancestorAt(other,row.depth)===node&&Object.prototype.hasOwnProperty.call(row.opened,name);});});if(owner){var row=ancestorBindings(owner).find(function(row){return ancestorAt(owner,row.depth)===node&&Object.prototype.hasOwnProperty.call(row.opened,name);});value=row.opened[name];}}
    if(name==='class'){var target=classTokens(value);classTokens(open?binding.closed[name]:binding.opened[name]).forEach(function(token){if(target.indexOf(token)<0)node.classList.remove(token);});target.forEach(function(token){node.classList.add(token);});if(value===null&&!node.classList.length)node.removeAttribute(name);return;}
    if(value===null)node.removeAttribute(name);else node.setAttribute(name,value);
  });
});}
function apply(trigger){
  var target=panel(trigger);if(!target)return;
  var inactive=concealed(trigger),open=trigger.getAttribute('aria-expanded')==='true'&&!inactive;
  applyAncestors(trigger,open);
  applyTrigger(trigger,open);
  if(!open&&Array.prototype.some.call(triggers(),function(other){return other!==trigger&&panel(other)===target&&!concealed(other)&&other.getAttribute('aria-expanded')==='true';}))return;
  var captured=trigger.getAttribute('data-blocks-engine-capture-dialog-panel-state');
  var opened=captured?JSON.parse(captured):null;
  if(open&&opened&&target.__dlaDialogState!==captured){target.innerHTML=opened.html;target.__dlaDialogState=captured;}
  var existing=target.getAttribute('data-blocks-engine-capture-existing-panel');
  if(existing){
    var states=JSON.parse(existing),resting=states.resting.html!==undefined;
    var state=(inactive||(resting&&!open))?states.resting:(opened||states.opened);
    if(resting&&!open&&target.__dlaDialogState!==null){target.innerHTML=states.resting.html;target.__dlaDialogState=null;}
    ['style','class'].forEach(function(name){if(state[name]===null)target.removeAttribute(name);else target.setAttribute(name,state[name]);});
    target.toggleAttribute('data-blocks-engine-capture-resting-panel',inactive);
    target.hidden=inactive?states.resting.hidden:!open;
    if(inactive&&!target.classList.contains('data-blocks-engine-capture-dropdown')){
      // Observe authored resting CSS, not the generated modal positioning.
      // A concealed control only exposes a panel that is visible in normal flow.
      var style=getComputedStyle(target),rect=target.getBoundingClientRect();
      var inline=style.display!=='none'&&style.visibility!=='hidden'&&style.position!=='fixed'&&style.position!=='absolute'&&rect.width>0&&rect.height>0;
      target.toggleAttribute('data-blocks-engine-capture-resting-panel',inline);
      if(!inline)target.hidden=true;
    }
  }else target.hidden=!open;
  var close=closeFor(trigger);if(close)close.hidden=!open;
}
function set(trigger,open){if(open&&concealed(trigger))open=false;if(open)triggers().forEach(function(other){if(other!==trigger&&panel(other)===panel(trigger)&&other.getAttribute('aria-expanded')==='true')set(other,false);});trigger.setAttribute('aria-expanded',open?'true':'false');var label=trigger.getAttribute('data-blocks-engine-capture-disclosure-label');if(label)trigger.setAttribute('aria-label',open?'Close '+label:label);apply(trigger);}
function toggle(trigger){set(trigger,trigger.getAttribute('aria-expanded')!=='true');}
function onClick(event){var close=event.target.closest&&event.target.closest('[data-blocks-engine-capture-dialog-close]');if(close){event.preventDefault();var id=close.getAttribute('data-blocks-engine-capture-dialog-close');var owner=id&&document.querySelector('[data-blocks-engine-capture-dialog-trigger][aria-controls="'+id+'"]');if(owner){set(owner,false);owner.focus();}return;}var trigger=event.target.closest&&event.target.closest('[data-blocks-engine-capture-dialog-trigger]');if(!trigger||!panel(trigger))return;var nested=event.target.closest('a,button');if(nested&&nested!==trigger)return;event.preventDefault();var was=trigger.getAttribute('aria-expanded')==='true';toggle(trigger);if(was)trigger.focus();}
function onKey(event){if(event.key==='Escape'){var open=Array.prototype.slice.call(triggers()).filter(function(item){var target=panel(item);return !concealed(item)&&item.getAttribute('aria-expanded')==='true'&&target&&!target.hidden;}).pop();if(open){event.preventDefault();set(open,false);open.focus();return;}var details=Array.prototype.slice.call(document.querySelectorAll('details.data-blocks-engine-capture-initial-dialog[open]')).pop();if(!details)return;event.preventDefault();details.open=false;var summary=details.querySelector(':scope > summary');if(summary)summary.focus();return;}if(event.key!=='Enter'&&event.key!==' ')return;var trigger=event.target.closest&&event.target.closest('[data-blocks-engine-capture-dialog-trigger]');if(!trigger||!panel(trigger))return;if(trigger.tagName==='BUTTON'||(trigger.tagName==='A'&&event.key==='Enter'))return;event.preventDefault();toggle(trigger);}
function ready(){document.addEventListener('click',onClick);document.addEventListener('keydown',onKey);window.addEventListener('resize',function(){triggers().forEach(apply);});triggers().forEach(apply);}
if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',ready);else ready();
})();`;
const LISTBOX_RUNTIME = `(function(){function field(trigger){return trigger.tagName==='INPUT';}function all(selector,root){return Array.prototype.slice.call((root||document).querySelectorAll(selector));}function panel(trigger){var key=trigger.getAttribute('data-blocks-engine-capture-listbox-trigger');return key===null?null:document.querySelector('[data-blocks-engine-capture-listbox-panel="'+key+'"]');}function options(surface){return surface?all('[role="option"]',surface):[];}function close(trigger){var surface=panel(trigger);if(!surface)return;surface.hidden=true;trigger.setAttribute('aria-expanded','false');}function open(trigger){var surface=panel(trigger);if(!surface)return;surface.hidden=false;trigger.setAttribute('aria-expanded','true');}function select(trigger,option){var surface=panel(trigger);if(!surface)return;options(surface).forEach(function(item){item.setAttribute('aria-selected',item===option?'true':'false');});var label=(option.getAttribute('aria-label')||option.textContent||'').trim();if(field(trigger))trigger.value=label;else trigger.textContent=label;if(option.id)trigger.setAttribute('aria-activedescendant',option.id);close(trigger);trigger.focus();}function move(trigger,option,delta){var surface=panel(trigger),items=options(surface);if(!surface||!items.length)return;var index=items.indexOf(option);var next=items[Math.max(0,Math.min(items.length-1,index+delta))]||items[0];items.forEach(function(item){item.tabIndex=item===next?0:-1;});next.focus();}function ready(){all('[data-blocks-engine-capture-listbox-trigger]').forEach(function(trigger){var surface=panel(trigger);if(!surface)return;if(!field(trigger))trigger.setAttribute('type','button');options(surface).forEach(function(option){option.tabIndex=-1;option.addEventListener('click',function(){select(trigger,option);});option.addEventListener('keydown',function(event){if(event.key==='Escape'){event.preventDefault();close(trigger);trigger.focus();}else if(event.key==='ArrowDown'){event.preventDefault();move(trigger,option,1);}else if(event.key==='ArrowUp'){event.preventDefault();move(trigger,option,-1);}else if(event.key==='Enter'||event.key===' '){event.preventDefault();select(trigger,option);}});});trigger.addEventListener('click',function(){if(trigger.getAttribute('aria-expanded')==='true')close(trigger);else open(trigger);});trigger.addEventListener('keydown',function(event){if(event.key==='Escape'){if(trigger.getAttribute('aria-expanded')==='true'){event.preventDefault();close(trigger);}return;}if(event.key==='ArrowDown'||event.key==='ArrowUp'){event.preventDefault();open(trigger);move(trigger,options(panel(trigger))[0],event.key==='ArrowDown'?1:-1);}else if(event.key==='Enter'||(event.key===' '&&!field(trigger))){event.preventDefault();if(trigger.getAttribute('aria-expanded')!=='true')open(trigger);}});});}if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',ready);else ready();})();`;

const CHOICE_GROUP_RUNTIME = `(function(){var configs=__DLA_CHOICE_CONFIG__;function configFor(group){return configs[group.getAttribute('data-blocks-engine-capture-choice-group')]||null;}function replay(group,index){var config=configFor(group),html=config&&config.transitions[String(index)];if(!html)return;var holder=document.createElement('div');holder.innerHTML=html;var replacement=holder.firstElementChild;if(!replacement)return;var key=group.getAttribute('data-blocks-engine-capture-choice-group');replacement.setAttribute('data-blocks-engine-capture-choice-group',key);group.replaceWith(replacement);var next=replacement.querySelector('[data-blocks-engine-capture-choice-index="'+index+'"]');if(next&&typeof next.focus==='function')next.focus();}function activate(event){var target=event.target;if(!(target instanceof Element))return;var choice=target.closest('[data-blocks-engine-capture-choice-index]');var group=choice&&choice.closest('[data-blocks-engine-capture-choice-group]');if(!choice||!group)return;var index=choice.getAttribute('data-blocks-engine-capture-choice-index');if(index===null)return;if(event.type==='keydown'){if(event.key!=='Enter'&&event.key!==' ')return;event.preventDefault();}replay(group,index);}function ready(){document.addEventListener('click',activate);document.addEventListener('keydown',activate);}if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',ready);else ready();})();`;

// Delegated activation survives collection replacement and keeps answer content
// in the authoring tree. The source probe marks single-open groups explicitly.
const LOCAL_DISCLOSURE_RUNTIME = `(function(){
function panelFor(trigger){
  var id=trigger.getAttribute('aria-controls');
  for(var scope=trigger.parentElement;scope;scope=scope===document.body?null:scope.parentElement){var panel=Array.prototype.find.call(scope.querySelectorAll('[data-blocks-engine-capture-local-disclosure]'),function(panel){return panel.id===id;});if(panel)return panel;}
  return null;
}
function set(trigger,open){var panel=panelFor(trigger);if(!panel)return;panel.hidden=!open;if(panel.hasAttribute('aria-hidden'))panel.setAttribute('aria-hidden',String(!open));panel.toggleAttribute('inert',!open);trigger.setAttribute('aria-expanded',String(open));trigger.querySelectorAll('[data-blocks-engine-capture-disclosure-open-class],[data-blocks-engine-capture-disclosure-open-style]').forEach(function(icon){['class','style'].forEach(function(name){var value=icon.getAttribute('data-blocks-engine-capture-disclosure-'+(open?'open':'closed')+'-'+name);if(value!==null)icon.setAttribute(name,value);});});}
function activate(event){
  var trigger=event.target.closest&&event.target.closest('[aria-controls]');
  if(!trigger||!panelFor(trigger))return;
  if(event.type==='keydown'){if(trigger.tagName==='BUTTON'||(event.key!=='Enter'&&event.key!==' '))return;event.preventDefault();}
  var open=trigger.getAttribute('aria-expanded')!=='true',group=trigger.closest('[data-blocks-engine-capture-exclusive-disclosures]');
  if(open&&group)group.querySelectorAll('[aria-controls][aria-expanded="true"]').forEach(function(other){set(other,false);});
  set(trigger,open);
}
document.addEventListener('click',activate);document.addEventListener('keydown',activate);
})();`;

// The disclosure runtime resolves a close control to the first trigger of its
// panel, so a panel opened from a later one stays open. Its body is matched by
// digest in Blocks Engine, so shared panels resolve the open trigger here, ahead
// of it. A click on an open trigger closes its panel and restores its focus.
const SHARED_PANEL_RUNTIME = `(function(){document.addEventListener('click',function(event){var close=event.target.closest&&event.target.closest('[data-blocks-engine-capture-dialog-close]');if(!close)return;var id=close.getAttribute('data-blocks-engine-capture-dialog-close');var trigger=Array.prototype.find.call(document.querySelectorAll('[data-blocks-engine-capture-dialog-trigger][aria-expanded="true"]'),function(item){return item.getAttribute('aria-controls')===id;});if(!trigger)return;event.preventDefault();event.stopImmediatePropagation();trigger.click();},true);})();`;

// The menu can replace its children when it closes. Keep the disclosure
// binding outside that subtree, so resize and dismissal see a stable owner.
const MENU_DIALOG_RUNTIME = `(function(){
var active;
function expanded(button){return button.getAttribute('aria-expanded')==='true';}
function visibleLauncher(button){
  return button.getClientRects().length&&getComputedStyle(button).visibility==='visible';
}
function restoreFocus(){
  if(active&&!expanded(active.control)){
    var owner=active.owner;
    if(!visibleLauncher(owner)){
      owner=Array.prototype.find.call(document.querySelectorAll('[data-blocks-engine-capture-dialog-trigger]'),function(button){
        return active.menus.indexOf(button.getAttribute('aria-controls'))!==-1&&visibleLauncher(button);
      });
    }
    active=null;if(owner)owner.focus();
  }
}
window.addEventListener('keydown',restoreFocus);
window.addEventListener('click',function(event){
  restoreFocus();
  var item=event.target.closest&&event.target.closest('button[role="menuitem"]');
  var menu=item&&item.closest('[data-blocks-engine-capture-dialog-panel]');
  if(!menu||!item.id)return;
  var owner=Array.prototype.find.call(document.querySelectorAll('[data-blocks-engine-capture-dialog-trigger]'),function(button){return button.getAttribute('aria-controls')===menu.id&&expanded(button);});
  if(!owner)return;
  var menus;
  var control=Array.prototype.find.call(document.querySelectorAll('span[data-blocks-engine-capture-menu-item][data-blocks-engine-capture-dialog-trigger]'),function(node){
    var binding;try{binding=JSON.parse(node.getAttribute('data-blocks-engine-capture-menu-item'));}catch(error){return false;}
    if(!binding||binding.item!==item.id||!Array.isArray(binding.menus)||binding.menus.indexOf(menu.id)===-1)return false;
    menus=binding.menus;return true;
  });
  if(!control)return;
  owner.click();
  active={owner:owner,control:control,menus:menus};
  if(!expanded(control))control.click();
});
})();`;

/** A captured choice-group state the export can replay without a source runtime. */
export function isReplayableChoiceGroup( state: CapturedDialogInteraction ): boolean {
	return (
		state.status === 'captured' &&
		state.kind === 'choice-group' &&
		Boolean( state.choiceGroup ) &&
		state.choiceGroup!.replay === 'activation-determined' &&
		state.choiceGroup!.restoration === 'verified' &&
		state.choiceGroup!.coverage === 'complete' &&
		! state.choiceGroup!.transition.htmlTruncated
	);
}

/** Finding code for an observed interaction the export cannot reproduce. */
export const INTERACTION_UNREPLAYABLE_CODE = 'interaction_unreplayable' as const satisfies DiagnosticCode;

/**
 * One visible loss per observed choice group that `wireCapturedDialogs` will
 * not replay (#901). Without it the group's static markup ships silently and
 * the reader's interaction disappears with no record.
 */
export function choiceGroupInteractionLosses(
	states: readonly CapturedDialogInteraction[]
): Array< { code: typeof INTERACTION_UNREPLAYABLE_CODE; reason: string; severity: 'warning' } > {
	const groups = new Map< string, CapturedDialogInteraction[] >();
	for ( const state of states ) {
		if ( state.status !== 'captured' || state.kind !== 'choice-group' || ! state.choiceGroup ) continue;
		const key = `${ state.choiceGroup.group.selector }|${ state.choiceGroup.group.id ?? '' }`;
		groups.set( key, [ ...( groups.get( key ) ?? [] ), state ] );
	}
	const losses: Array< { code: typeof INTERACTION_UNREPLAYABLE_CODE; reason: string; severity: 'warning' } > = [];
	for ( const members of groups.values() ) {
		if ( members.every( isReplayableChoiceGroup ) ) continue;
		const group = members[ 0 ]!.choiceGroup!;
		const why =
			members.map( ( state ) => state.choiceGroup!.replayReason ).find( Boolean ) ??
			( group.replay === 'unsupported' ? 'replay unsupported'
				: group.restoration !== 'verified' ? 'source restoration unverified'
				: group.coverage !== 'complete' ? 'partial coverage'
				: 'transition truncated' );
		losses.push( {
			code: INTERACTION_UNREPLAYABLE_CODE,
			reason: `choice group ${ group.group.selector } (${ group.choices.length } choices) ships as static markup: ${ why }`,
			severity: 'warning',
		} );
	}
	return losses;
}

type PopupTrigger = Pick< CapturedDialogInteraction[ 'trigger' ], 'ariaHaspopup' | 'dataBindings' >;

export function declaresDialog( trigger: Pick< PopupTrigger, 'ariaHaspopup' > ): boolean {
	return trigger.ariaHaspopup.toLowerCase() === 'dialog';
}

/** A dropdown field. One the visitor types into can rest without options, so it declares none. */
export function declaresOptions( trigger: Pick< CapturedDialogInteraction[ 'trigger' ], 'ariaHaspopup' | 'role' | 'tag' > ): boolean {
	return trigger.tag !== 'input' && ( trigger.role?.toLowerCase() === 'combobox' || trigger.ariaHaspopup.toLowerCase() === 'listbox' );
}

/** Whether two triggers name the same popup (`data-popupid`, `data-modal-target`, …). */
export function sharesPopupBinding( a: PopupTrigger, b: PopupTrigger ): boolean {
	return Object.entries( a.dataBindings ).some( ( [ name, value ] ) => b.dataBindings[ name ] === value );
}

/**
 * The whole popup another trigger naming the same one opened, without what
 * opening it changed on that trigger's own ancestors. A panel placed against
 * its trigger is not shared.
 */
export function sharedPopup( trigger: PopupTrigger, states: readonly CapturedDialogInteraction[] ): CapturedDialogInteraction[ 'dialog' ] {
	// `data-modal="true"` only says that a trigger opens some popup.
	const named = Object.fromEntries( Object.entries( trigger.dataBindings ).filter( ( [ name ] ) => /(?:id|target)$/.test( name ) ) );
	const shared = states.find( state => state.status === 'captured' && ! state.error && ( state.kind ?? 'dialog' ) === 'dialog' && state.dialog &&
		state.dialog.presentation !== 'dropdown' && ! state.dialog.htmlTruncated && sharesPopupBinding( state.trigger, { ...trigger, dataBindings: named } ) )?.dialog;
	if ( ! shared ) return undefined;
	const { ancestorState: _ancestorState, ...dialog } = structuredClone( shared );
	return dialog;
}

/** A control that opens a menu of its own, with that menu's markup and place before any probe pressed anything. */
export type AnnouncedTrigger = CapturedDialogInteraction[ 'trigger' ] & { closedMenu?: { selector: string; html: string; slot: MenuSlot } };
type MenuSlot = Omit< NonNullable< CapturedDropdownAncestorState[ 'placement' ] >, 'position' >;

/** Attributes in which two copies of one menu may differ: names, addresses and data, not what it says or looks like. */
const COPY_ATTRIBUTE = /^(?:id|for|href|src|srcset|xlink:href|data-.*|aria-(?:controls|labelledby|describedby|owns|activedescendant))$/;

/**
 * A listing repeats one menu per entry (a share menu on each card). One the
 * probe never pressed opens as an observed copy of it did, keeping its own
 * content. Only what the press changed on the menu itself is carried over, so
 * the two must say and look the same closed, and the press must have left the
 * observed menu's content and surroundings as they were.
 */
export function repeatedMenu( trigger: AnnouncedTrigger, triggers: readonly AnnouncedTrigger[], states: readonly CapturedDialogInteraction[] ): CapturedDialogInteraction[ 'dialog' ] {
	if ( ! trigger.closedMenu ) return undefined;
	const root = ( html: string ) => cheerio.load( html, null, false ).root().children();
	const content = ( menu: Element ): unknown[] => menu.childNodes.flatMap( node => node.type === 'text' ? node.data.trim() || [] : 'attribs' in node ? [ shape( node ) ] : [] );
	const shape = ( element: Element ): unknown => [
		element.tagName, Object.entries( element.attribs ).map( ( [ name, value ] ) => COPY_ATTRIBUTE.test( name ) ? [ name ] : [ name, value ] ).sort(), content( element ),
	];
	const same = ( a: unknown, b: unknown ) => JSON.stringify( a ) === JSON.stringify( b );
	const menu = root( trigger.closedMenu.html );
	if ( menu.length !== 1 ) return undefined;
	for ( const { status, error, trigger: observed, dialog } of states ) {
		if ( status !== 'captured' || error || ! dialog || dialog.role !== 'menu' || dialog.htmlTruncated || dialog.css ) continue;
		if ( ( [ 'tag', 'role', 'label', 'ariaHaspopup' ] as const ).some( name => observed[ name ] !== trigger[ name ] ) ) continue;
		const before = triggers.find( known => known.selector === observed.selector )?.closedMenu;
		const around = dialog.ancestorState, place = around?.placement;
		// Changes to an enclosing element, or an unread one, are the observed entry's own.
		if ( ! before || ! around || around.ancestors.length || around.status !== 'verified' && around.reason !== 'panel-slot-unproven' ) continue;
		if ( place && ( place.parentSelector !== before.slot.parentSelector || place.beforeSelector !== before.slot.beforeSelector || place.parentDepth !== trigger.closedMenu.slot.parentDepth ) ) continue;
		const closed = root( before.html ), opened = root( dialog.html );
		if ( closed.length !== 1 || opened.length !== 1 || closed.attr( 'id' ) !== opened.attr( 'id' ) ) continue;
		if ( ! same( shape( closed[ 0 ]! ), shape( menu[ 0 ]! ) ) || ! same( content( closed[ 0 ]! ), content( opened[ 0 ]! ) ) ) continue;
		const was = closed[ 0 ]!.attribs, is = opened[ 0 ]!.attribs;
		for ( const name of Object.keys( { ...was, ...is } ) ) {
			if ( ! COPY_ATTRIBUTE.test( name ) && was[ name ] !== is[ name ] ) menu.attr( name, is[ name ] ?? null );
		}
		const html = cheerio.load( '', null, false ).root().append( menu ).html()!;
		// Box evidence belongs to the observed copy's own nodes.
		const { boxTree: _boxTree, ...opening } = structuredClone( dialog );
		if ( place ) opening.ancestorState = { ...around, placement: { ...trigger.closedMenu.slot, position: place.position } };
		return { ...opening, selector: trigger.closedMenu.selector, id: menu.attr( 'id' ), html, htmlBytes: Buffer.byteLength( html ) };
	}
	return undefined;
}

/**
 * One panel serves every device. Where two devices styled the same selectors
 * differently, each version applies only while its own document is selected.
 * Styles only one device recorded stay unconditional. A device on which no
 * popup was opened shows the panel as the device whose document it shares does.
 */
function devicePanelCss( $: cheerio.CheerioAPI, cssDevices: Map< string, Set< string | undefined > > ): string[] {
	const recorded = new Set( [ ...cssDevices.values() ].flatMap( devices => [ ...devices ] ) );
	const unopened = [ ...assembledDeviceDocuments( $ ) ].filter( ( [ key ] ) => ! recorded.has( key ) );
	const gate = ( device: string ): string | undefined => {
		const own = assembledDeviceGate( $, device );
		if ( ! own ) return undefined;
		// A device with a document of its own falls back to the page's default one.
		const followers = unopened.filter( ( [ , document ] ) => document === device || ( ! recorded.has( document ) && own.includes( ':not(' ) ) );
		return [ own, ...followers.flatMap( ( [ key ] ) => assembledDeviceGate( $, key ) ?? [] ) ].join( ',' );
	};
	const sheets = [ ...cssDevices ].map( ( [ css, devices ] ) => {
		const [ device ] = devices;
		const scope = devices.size === 1 && device ? gate( device ) : undefined;
		const selectors = new Set< string >();
		if ( scope ) projectStylesheet( () => parseCss( css ).walkRules( rule => { selectors.add( rule.selector ); } ), () => undefined );
		return { css, device, scope, selectors };
	} );
	return sheets.map( ( { css, device, scope, selectors } ) => {
		const restyled = scope && sheets.some( other => other.scope && other.device !== device && [ ...other.selectors ].some( selector => selectors.has( selector ) ) );
		return restyled ? projectStylesheet( () => scopeCss( css, { scope } ), () => undefined ) ?? css : css;
	} );
}

/**
 * One panel serves every device, so it carries what each other device's own
 * capture of the popup placed differently, as an assembled page does for its
 * body. The panel stays as captured unless both hold the same controls and
 * every control, the observed close control included, keeps its place.
 */
function panelForDevices( $: cheerio.CheerioAPI, state: CapturedDialogInteraction, states: readonly CapturedDialogInteraction[] ): CapturedDialogInteraction {
	const { dialog, trigger } = state;
	const shared = ( candidate: CapturedDialogInteraction ) => ! candidate.gallery && ! candidate.error && candidate.dialog && ! candidate.dialog.htmlTruncated && candidate.dialog.presentation !== 'dropdown';
	if ( ! dialog?.device || ! shared( state ) || ! assembledDeviceGate( $, dialog.device )?.includes( ':not(' ) ) return state;
	const CONTROLS = 'input,select,textarea,button';
	const controls = ( html: string ) => cheerio.load( html, null, false )( CONTROLS ).length;
	const closes = ( html: string ) => ! dialog.closeControl || markAuthoredClose( $, $( html ).first(), dialog.closeControl, '' );
	let html = dialog.html;
	for ( const device of new Set( states.flatMap( other => other.dialog?.device ?? [] ) ) ) {
		if ( device === dialog.device || ! assembledDeviceGate( $, device ) ) continue;
		const others = states.filter( other => other.dialog?.device === device && shared( other ) );
		const other = others.find( candidate => candidate.trigger.selector === trigger.selector && candidate.trigger.label === trigger.label )?.dialog ?? sharedPopup( trigger, others );
		if ( ! other || other.html === dialog.html ) continue;
		const { body, evidence } = reconcileDeviceDocuments(
			{ [ dialog.device ]: `<body>${ html }</body>`, [ device ]: `<body>${ other.html }</body>` },
			{ kind: 'device', id: 'panel', rules: [], defaultDocument: dialog.device, documents: [ dialog.device, device ], evidence: 'captured panels' }
		);
		const merged = evidence.devices[ device ];
		const count = controls( html );
		if ( merged?.outcome === 'collapsed-identity-subset' && ! merged.divergedComponents && ! merged.desktopOnlyElements && ! merged.mobileOnlyElements &&
			controls( other.html ) === count && controls( body ) === count && ( closes( body ) || ! closes( html ) ) ) html = body;
	}
	return html === dialog.html ? state : { ...state, dialog: { ...dialog, html } };
}

/**
 * One visible loss per popup the copy lacks or holds only in part: a trigger
 * that declares a dialog or a field's options, or names one another trigger opened, but recorded
 * none, and a panel recorded before its content had arrived.
 */
export function popupInteractionLosses(
	states: readonly CapturedDialogInteraction[]
): Array< { code: typeof INTERACTION_UNREPLAYABLE_CODE; reason: string; severity: 'warning' } > {
	const popups = states.filter( state => ( state.kind ?? 'dialog' ) === 'dialog' );
	const captured = popups.filter( state => state.status === 'captured' );
	return popups.flatMap( state => {
		const unopened = [ 'no-dialog', 'click-failed' ].includes( state.status ) &&
			( declaresDialog( state.trigger ) || declaresOptions( state.trigger ) || captured.some( other => sharesPopupBinding( other.trigger, state.trigger ) ) );
		if ( ! unopened && ! ( state.status === 'captured' && state.error ) ) return [];
		const bindings = Object.entries( state.trigger.dataBindings ).map( ( [ name, value ] ) => ` ${ name }="${ value }"` ).join( '' );
		return [ {
			code: INTERACTION_UNREPLAYABLE_CODE,
			reason: `popup trigger "${ state.trigger.label ?? '' }" (${ state.trigger.selector }${ bindings }) ` +
				( unopened ? `has no recorded popup: ${ state.error ?? 'activating it opened nothing' }` : `has an incomplete popup: ${ state.error }` ),
			severity: 'warning' as const,
		} ];
	} );
}

export function wireCapturedDialogs(
	html: string,
	states: CapturedDialogInteraction[],
	initialDialogs: CapturedInitialDialog[] = [],
	uploads: NonNullable< InteractionStatesReport[ 'uploads' ] > = [],
	components: CapturedComponent[] = []
): string {
	// Wiring components reparses HTML and may insert panels ahead of identical
	// upload rows. Carry the original nodes across those passes by address.
	const address = uploads.length ? 'data-lib-upload-' + randomUUID() : '';
	const source = address ? cheerio.load( html ) : undefined;
	const targets = source ? resolveUploadTargets( source, uploads ) : [];
	if ( source ) {
		let index = 0;
		for ( const { button, input } of targets ) {
			for ( const node of [ button, input ] ) {
				if ( ! node.attr( address ) ) node.attr( address, String( ++index ) );
			}
		}
		html = source.html();
	}
	if ( components.length ) html = wireCapturedComponents( html, components );
	html = wireCapturedCollections( html, states );
	html = wireCapturedGalleries( html, states );
	// Disclosure/accordion panels (`kind === 'disclosure'`) are restored in
	// place, in the live DOM, before the page's HTML is ever serialized (see
	// `hydrateDisclosureContent`) — their content is already inline in `html`
	// here. Selectable-set states (`kind === 'selectable-set'`) are evidence of
	// a shared region. Choice-group states are the exception: their own group
	// markup is the observed transition and can be replayed without a source
	// runtime. Neither shape is a popup, so only dialog/menu-kind states are
	// wired as disclosures.
	const recorded = states.filter(
		( state ) =>
			state.status === 'captured' &&
			state.dialog?.html &&
			( state.kind === undefined || state.kind === 'dialog' || (
				state.kind === 'gallery' && state.gallery?.lightbox?.coverage === 'complete' &&
				state.gallery.closed && ! state.dialog.htmlTruncated
			) )
	);
	const choiceStates = states.filter( isReplayableChoiceGroup );
	const localDisclosures = html.includes('data-blocks-engine-capture-local-disclosure');
	if ( ! address && ! /data-blocks-engine-capture-upload/i.test( html ) && recorded.length === 0 && choiceStates.length === 0 && initialDialogs.length === 0 && !localDisclosures && !html.includes( 'data-blocks-engine-capture-source-selector' ) ) return html;
	const $ = cheerio.load( html );
	const captured = recorded.map( state => panelForDevices( $, state, recorded ) );
	let wired = 0;
	let hasMenuDialog = false;
	let listboxes = 0;
	const reusedPanels = new Map< AnyNode, string >();
	const choiceConfigs: Array< { transitions: Record< string, string >; scrollChildren?: number[] } > = [];
	const choiceGroups = new Map< string, NonNullable< CapturedDialogInteraction[ 'choiceGroup' ] >[] >();
	for ( const state of choiceStates ) {
		const group = state.choiceGroup!;
		const key = `${ group.group.selector }|${ group.group.id ?? '' }`;
		const existing = choiceGroups.get( key ) ?? [];
		existing.push( group );
		choiceGroups.set( key, existing );
	}
	for ( const groups of choiceGroups.values() ) {
		const descriptor = groups[ 0 ]!;
		const key = String( choiceConfigs.length );
		const transitions: Record< string, string > = {};
		for ( const group of groups ) transitions[ String( group.transition.selectedIndex ) ] = group.transition.html;
		const choices = descriptor.choices;
		const candidatesIn = ( root: AnyNode ) => $( root )
			.find( choices[ 0 ]?.tag || '*' )
			.filter( ( __, candidate ) => ( $( candidate ).attr( 'role' ) || '' ) === ( choices[ 0 ]?.role || '' ) )
			.toArray();
		const roots = selectViewportCopies( $, descriptor.group.selector, descriptor.group.tag, root => candidatesIn( root ).length === choices.length );
		roots.each( ( _, element ) => {
			$( element ).attr( 'data-blocks-engine-capture-choice-group', key );
			candidatesIn( element ).slice( 0, choices.length ).forEach( ( candidate, index ) =>
				$( candidate ).attr( 'data-blocks-engine-capture-choice-index', String( index ) )
			);
		} );
		if ( roots.length === 0 || Object.keys( transitions ).length === 0 ) continue;
		const scroller = descriptor.scroller;
		const scrollers = scroller
			? selectViewportCopies( $, scroller.selector, scroller.tag, node => $( node ).children().length > Math.max( ...scroller.children ) )
			: $( [] );
		scrollers.attr( 'data-blocks-engine-capture-choice-scroller', key );
		for ( const { selector, tag, hidden, text } of descriptor.effects ?? [] ) {
			selectViewportCopies( $, selector, tag, () => true ).attr( 'data-blocks-engine-capture-choice-effect',
				JSON.stringify( { group: Number( key ), hidden, text } ) );
		}
		choiceConfigs.push( { transitions, ...( scroller && scrollers.length > 0 ? { scrollChildren: scroller.children } : {} ) } );
	}
	// Resolve every trigger against the same pre-mutation tree. Inserting a
	// panel and its close button can shift positional selectors used by later
	// states in the same chrome landmark.
	const uploadTargets = targets.map( ( { field, button, input } ) => ( {
		field,
		button: $.root().find( `[${ address }="${ button.attr( address ) }"]` ),
		input: $.root().find( `[${ address }="${ input.attr( address ) }"]` ),
	} ) );
	if ( address ) $( '[' + address + ']' ).removeAttr( address );
	const capturedTriggers = captured.map( state => state.trigger.menuTriggerSelector
		? selectByCapturedSelector( $, state.trigger.menuTriggerSelector, undefined )
		: findTriggers( $, state.trigger ) );
	const sharedTriggers = captured.map( state => ( state.sharedTriggers ?? [] ).map( trigger => findTriggers( $, trigger ) ) );
	const capturedPanels = captured.map( ( { dialog } ) => {
		const source = selectByCapturedSelector( $, dialog?.selector, dialog?.tag );
		// Reconciliation can rename the resting panel inside a device island.
		// Use its exact generated alias only within that device's island.
		const device = dialog?.device;
		if ( source.length || ! device || ! dialog.id || dialog.selector !== `#${ nodePageHelpers.cssEscape( dialog.id, 'punctuation' ) }` ) return source;
		const alias = `${ dialog.id }--data-blocks-engine-capture-${ device }`;
		const matches = $( `#${ nodePageHelpers.cssEscape( alias, 'punctuation' ) }` ).filter( ( _, node ) =>
			( ! dialog.tag || ( node as Element ).tagName === dialog.tag ) && $( node ).closest( '[data-blocks-engine-capture-device-only]' ).attr( 'data-blocks-engine-capture-device-only' ) === device );
		return matches.length === 1 ? matches : source;
	} ).map( panels => panels.not( '[data-blocks-engine-capture-dialog-panel], [data-blocks-engine-capture-dialog-panel] *' ) );
	const capturedRestingPanels = captured.map( ( _, index ) => {
		const existingPanel = capturedPanels[ index ]!;
		// Responsive documents can retain the same source ID twice. Resolve
		// each trigger's resting root before removal detaches those documents.
		return new Map( capturedTriggers[ index ]!.toArray().map( element => {
			let resting = existingPanel;
			if ( resting.length > 1 ) {
				for ( const ancestor of $( element ).parents().toArray() ) {
					const local = existingPanel.filter( ( _, panel ) => $( panel ).parents().toArray().includes( ancestor ) );
					if ( local.length === 1 ) { resting = local; break; }
				}
			}
			return [ element, resting ];
		} ) );
	} );
	// Bind launchers before their items, including alternate launchers of the same menu.
	const ordered = [ ...captured.entries() ].sort( ( [ , a ], [ , b ] ) =>
		Number( Boolean( a.trigger.menuTriggerSelector ) ) - Number( Boolean( b.trigger.menuTriggerSelector ) ) );
	for ( const [ index, state ] of ordered ) {
		const existingPanel = capturedPanels[ index ]!;
		const restingPanels = capturedRestingPanels[ index ]!;
		const canReuse = state.dialog?.presentation === 'dropdown' || state.dialog?.restingInline === true;
		// An earlier exported panel contains a captured snapshot, not another
		// instance of the observed source control whose ID it happens to copy.
		const triggers = capturedTriggers[ index ]!
			.not( '[data-blocks-engine-capture-dialog-panel], [data-blocks-engine-capture-dialog-panel] *' );
		const parent = state.trigger.menuTriggerSelector && captured.find( candidate =>
			candidate.trigger.selector === state.trigger.menuTriggerSelector && candidate.dialog?.role === 'menu' );
		if ( state.trigger.menuTriggerSelector && ( ! parent || ! triggers.length ) ) continue;
		if ( !canReuse || ![ ...restingPanels.values() ].some( panel => panel.length === 1 ) ) removeCapturedDialog( $, existingPanel );
		triggers.each( ( _, element ) => {
			let trigger = $( element );
			if ( parent ) {
				const scope = trigger.closest( DEVICE_DOCUMENT ).get( 0 );
				const menus = captured.flatMap( ( candidate, i ) => {
					if ( candidate.dialog?.selector !== parent.dialog?.selector || candidate.dialog?.role !== 'menu' ) return [];
					return capturedTriggers[ i ]!.toArray().flatMap( node => {
						const owner = $( node );
						const id = owner.attr( 'data-blocks-engine-capture-dialog-trigger' );
						return id && owner.closest( DEVICE_DOCUMENT ).get( 0 ) === scope ? [ id ] : [];
					} );
				} );
				if ( ! menus.length ) return;
				// The shared interpreter uses a nonzero box to identify the active
				// responsive document. This control never receives pointer or tab input.
				// Site-wide aria-hidden rules must not collapse its box.
				const control = $( '<span aria-hidden="true" style="display:block!important;visibility:visible!important;position:fixed;width:1px;height:1px;opacity:0;pointer-events:none"></span>' );
				control.attr( 'data-blocks-engine-capture-menu-item', JSON.stringify( { item: state.trigger.id, menus } ) );
				// Alternate launchers can be in mutually hidden containers.
				( scope ? $( scope ) : $( 'body' ) ).append( control );
				trigger = control;
				hasMenuDialog = true;
			}
			if (state.gallery) {
				const width = trigger.closest('[data-blocks-engine-capture-gallery-capture-width]').attr('data-blocks-engine-capture-gallery-capture-width');
				if (width && Number(width) !== state.gallery.inline.viewport?.width) return;
				const existing = trigger.attr('aria-controls');
				if (trigger.attr('data-blocks-engine-capture-dialog-trigger') && existing) {
					const surface = gallerySurface($, trigger), panel = $('#' + nodePageHelpers.cssEscape(existing, 'punctuation'));
					const key = trigger.attr('data-blocks-engine-capture-dialog-trigger');
					surface.find('[data-blocks-engine-capture-dialog-close]').filter((_, close) => $(close).attr('data-blocks-engine-capture-dialog-close') === key && !$(close).closest('[data-blocks-engine-capture-dialog-panel]').length).remove();
					panel.attr('data-blocks-engine-capture-dialog-panel', existing);
					panel.find('[data-blocks-engine-capture-dialog-close]').attr('data-blocks-engine-capture-dialog-close', existing);
					trigger.attr('data-blocks-engine-capture-dialog-trigger', existing);
					surface.append(panel);
					return;
				}
			}
			if (
				trigger.closest( 'details.data-blocks-engine-capture-disclosure' ).length ||
				trigger.attr( 'data-blocks-engine-capture-listbox-trigger' ) ||
				trigger.attr( 'data-blocks-engine-capture-dialog-trigger' )
			) return;
			if ( state.dialog?.role?.toLowerCase() === 'listbox' || state.trigger.ariaHaspopup.toLowerCase() === 'listbox' ) {
				// Listboxes use their own replay surface, never the dialog reuse
				// path. Remove a retained source box rather than duplicating its IDs
				// and options alongside the captured opened state.
				existingPanel.remove();
				const key = String( listboxes++ );
				const panel = $( '<div hidden></div>' );
				panel.attr( 'data-blocks-engine-capture-listbox-panel', key ).html( state.dialog!.html );
				trigger.attr( 'data-blocks-engine-capture-listbox-trigger', key ).after( panel );
				// A combobox input stays the field the source rendered: `type=button`
				// would replace the control the visitor types into.
				if ( ! trigger.is( 'input' ) ) trigger.attr( 'type', 'button' );
				trigger.attr( 'aria-expanded', 'false' );
				return;
			}
			if ( state.dialog?.role === 'menu' && ! state.gallery ) nameMenuControl( trigger );
			const label = ( parent && state.trigger.label ) || trigger.attr( 'aria-label' ) || renderedText( trigger );
			const dropdown = state.dialog?.presentation === 'dropdown';
			const observed = resolveObservedAncestors( $, trigger, state.dialog?.ancestorState, dropdown );
			if ( state.dialog?.ancestorState && !observed ) trigger.attr( 'data-blocks-engine-capture-dialog-ancestor-unverified', state.dialog.ancestorState.reason ?? 'portable-owner-mismatch' );
			const bindings = ( observed?.state.ancestors ?? [] ).map( row => {
				if ( !state.dialog?.rootClassState?.some( delta => delta.root === row.tag ) ) return row;
				const { class: _closedClass, ...closed } = row.closed;
				const { class: _openedClass, ...opened } = row.opened;
				return { ...row, closed, opened };
			} ).filter( row => Object.keys( row.closed ).length );
			// Root classes may have moved onto a responsive document wrapper. Bind
			// by the closed tokens within this trigger's ancestor chain, not source
			// tag names or source depth. Replay already applies token deltas.
			for ( const delta of state.dialog?.rootClassState ?? [] ) {
				const parents = trigger.parents().toArray();
				const scope = trigger.closest( DEVICE_DOCUMENTS ).get( 0 );
				const candidates = parents.filter( node => node === scope || node.tagName === delta.root );
				const owner = candidates.find( node => {
					const tokens = classTokens( $( node ).attr( 'class' ) ?? null );
					return delta.removed.length > 0 && delta.removed.every( token => tokens.includes( token ) );
				} ) ?? ( delta.root === 'body' ? scope : undefined ) ?? candidates.find( node => node.tagName === delta.root );
				if ( !owner || owner.type !== 'tag' ) continue;
				// Responsive assembly also retains shared body classes on the outer
				// body. Mutable state belongs to the document wrapper alone: an
				// outer closed token would keep its adopted panel closed in CSS.
				if ( owner === scope && delta.root === 'body' ) $( 'body' ).removeClass( [ ...delta.removed, ...delta.added ].join( ' ' ) );
				bindings.push( { selector: delta.root, tag: owner.tagName, depth: parents.indexOf( owner ) + 1,
					closed: { class: delta.removed.flatMap( token => {
					const alias = `data-blocks-engine-capture-responsive-class-${ createHash( 'sha256' ).update( token ).digest( 'hex' ).slice( 0, 12 ) }`;
					return $( owner ).hasClass( alias ) ? [ token, alias ] : [ token ];
				} ).join( ' ' ) }, opened: { class: delta.added.join( ' ' ) }, classTokensOnly: true } );
			}
			if ( bindings.length ) trigger.attr( 'data-blocks-engine-capture-dialog-ancestor-state', JSON.stringify( bindings ) );
			const triggerState = resolveTriggerState( trigger, state.dialog?.ancestorState );
			if ( triggerState?.length ) trigger.attr( 'data-blocks-engine-capture-dialog-trigger-state', JSON.stringify( triggerState ) );
			// The label at rest must still be this control's own text.
			const triggerLabel = state.dialog?.ancestorState?.status === 'verified' ? state.dialog.ancestorState.triggerLabel : undefined;
			if ( triggerLabel && normalizedText( trigger.text() ) === triggerLabel.closed ) trigger.attr( 'data-blocks-engine-capture-dialog-trigger-label', JSON.stringify( triggerLabel ) );
			// Correspondence can retain the other viewport's opened tokens. The
			// authoring tree, not just the runtime's first apply(), must be closed.
			for ( const binding of bindings ) {
				const owner = trigger.parents().eq( binding.depth - 1 );
				applyClosedState( owner, binding.closed, binding.opened );
			}
			for ( const binding of triggerState ?? [] ) {
				const owner = binding.selector ? trigger.find( binding.selector.replace( /^:scope > /, '> ' ) ) : trigger;
				applyClosedState( owner, binding.closed, binding.opened );
			}
			const restingPanel = restingPanels.get( element ) ?? $( [] );
			const reusePanel = canReuse && restingPanel.length === 1;
			const reusedPanelId = restingPanel.length === 1 ? reusedPanels.get( restingPanel.get( 0 )! ) : undefined;
			// A source can reuse one responsive panel root for different trigger contents.
			// Retain its single DOM identity while replaying each observed state,
			// rather than binding every trigger to the first captured contents.
			if ( reusePanel || reusedPanelId ) {
				const snapshot = $( state.dialog!.html ).first();
				trigger.attr( 'data-blocks-engine-capture-dialog-panel-state', JSON.stringify( {
					html: snapshot.html() ?? '',
					style: ( snapshot.attr( 'style' ) ?? '' ).replace( /(display\s*:[^;!]+)\s*!important/gi, '$1' ),
					class: `${ snapshot.attr( 'class' ) ?? '' }${ dropdown ? ' data-blocks-engine-capture-dropdown' : '' }`.trim(),
				} ) );
			}
			if ( reusedPanelId ) {
				trigger.attr( 'data-blocks-engine-capture-dialog-trigger', reusedPanelId ).attr( 'aria-controls', reusedPanelId ).attr( 'aria-expanded', 'false' );
				if ( label ) trigger.attr( 'data-blocks-engine-capture-disclosure-label', label );
				if ( !trigger.attr( 'aria-haspopup' ) ) trigger.attr( 'aria-haspopup', dropdown ? 'menu' : 'dialog' );
				return;
			}
			const panelId = reusePanel && state.dialog?.id && existingPanel.length === 1 ? state.dialog.id : stableDialogId( $, trigger, state, label );
			const sourcePlaced = Boolean( observed?.parent );
			// Modality follows the observed source presentation: a dropdown leaves
			// the page interactive, so it does not claim aria-modal.
			const panel = reusePanel || sourcePlaced ? $( state.dialog!.html ).first() : $( `<div class="data-blocks-engine-capture-dialog" role="dialog"${ dropdown ? '' : ' aria-modal="true"' } hidden></div>` );
			if ( sourcePlaced ) panel.addClass( 'data-blocks-engine-capture-dialog' );
			if ( reusePanel || sourcePlaced ) {
				// Snapshot display overrides the source's closed-state rule, but must
				// still yield to our hidden-state rule on the same (reused) root.
				panel.attr( 'style', ( panel.attr( 'style' ) ?? '' ).replace( /(display\s*:[^;!]+)\s*!important/gi, '$1' ) );
				// A shared responsive document can show this same panel without its
				// phone toggle. In that state, authored CSS and inline styles own it.
				// The open snapshot loses the menu's aria-hidden CSS hook. Restore
				// its closed state even when no child item opened a dialog.
				const closedMenu = state.dialog?.role === 'menu' && state.dialog.restingConcealed && restingPanel.attr( 'aria-hidden' ) === 'true';
				if ( reusePanel ) {
					const resting = {
						style: closedMenu ? 'display:none!important' : restingPanel.attr( 'style' ) ?? null,
						class: `${ restingPanel.attr( 'class' ) ?? '' }${ dropdown ? ' data-blocks-engine-capture-dropdown' : '' }`.trim(),
						hidden: closedMenu || restingPanel.attr( 'hidden' ) !== undefined,
						...( state.dialog?.restingInline && !dropdown ? { html: restingPanel.html() ?? '' } : {} ),
					};
					panel.attr( 'data-blocks-engine-capture-existing-panel', JSON.stringify( {
						resting,
						opened: {
							style: panel.attr( 'style' ) ?? null,
							class: `${ panel.attr( 'class' ) ?? '' }${ dropdown ? ' data-blocks-engine-capture-dropdown' : '' }`.trim(),
						},
					} ) );
					// The panel keeps its opened content, but its root presentation is
					// the resting one: a consumer that never runs the portable runtime
					// must not show the menu open. Opening replays the snapshot above.
					// The marker leaves the panel to authored CSS; without it, the
					// disclosure stylesheet forces the first child visible.
					panel.attr( 'class', `${ resting.class }${ sourcePlaced ? ' data-blocks-engine-capture-dialog' : '' }` );
					if ( resting.style === null ) panel.removeAttr( 'style' );
					else panel.attr( 'style', resting.style );
					if ( ! sourcePlaced ) panel.attr( 'data-blocks-engine-capture-resting-panel', '' );
				}
				if ( restingPanel.attr( 'hidden' ) !== undefined ) panel.attr( 'hidden', '' );
				else panel.removeAttr( 'hidden' );
				if ( reusePanel && state.dialog?.restingInline ) {
					// Opened snapshots are replay evidence, not the initial authoring
					// tree. Keep the source's closed content and root attributes even
					// before (or without) the portable runtime running.
					restoreRestingPanel( restingPanel, panel );
					panel.attr( 'data-blocks-engine-capture-resting-panel', '' );
				}
				if ( sourcePlaced ) {
					panel.attr( 'data-blocks-engine-capture-observed-placement', 'true' );
					if ( !reusePanel || !state.dialog?.restingInline ) panel.attr( 'hidden', '' );
				}
			}
			panel.attr( 'id', panelId ).attr( 'data-blocks-engine-capture-dialog-panel', panelId );
			if ( dropdown ) panel.addClass( 'data-blocks-engine-capture-dropdown' );
			if ( dropdown && state.dialog?.anchor ) panel.attr( 'data-blocks-engine-capture-dialog-anchor', JSON.stringify( state.dialog.anchor ) );
			if ( state.dialog?.ariaLabel ) panel.attr( 'aria-label', state.dialog.ariaLabel );
			if ( !reusePanel && !sourcePlaced ) {
				panel.html( state.gallery?.lightbox
					? wireGalleryDialog( state.dialog!.html, state.gallery.lightbox, panelId )
					: state.dialog!.html );
				if ( !dropdown && !state.gallery && restingPanel.length === 1 ) {
					// A failed inline-resting observation chooses a wrapper, not a
					// different authoring state. Replay swaps its entire child root.
					trigger.attr( 'data-blocks-engine-capture-dialog-panel-state', JSON.stringify( {
						html: panel.html() ?? '',
						style: panel.attr( 'style' ) ?? null,
						class: panel.attr( 'class' ) ?? null,
					} ) );
					panel.empty().append( restoreRestingPanel( restingPanel ) );
					const resting = {
						html: panel.html() ?? '',
						style: panel.attr( 'style' ) ?? null,
						class: panel.attr( 'class' ) ?? null,
						hidden: true,
					};
					panel.attr( 'data-blocks-engine-capture-existing-panel', JSON.stringify( { resting, opened: resting } ) );
				}
			}
			if ( label ) trigger.attr( 'data-blocks-engine-capture-disclosure-label', label );
			trigger.attr( 'data-blocks-engine-capture-dialog-trigger', panelId );
			trigger.attr( 'aria-controls', panelId );
			trigger.attr( 'aria-expanded', 'false' );
			if ( ! trigger.attr( 'aria-haspopup' ) ) trigger.attr( 'aria-haspopup', dropdown ? 'menu' : 'dialog' );
			// A captured image lightbox is a viewport surface. Keeping it below a
			// transformed slide would make fixed positioning and hit ownership local.
			if (state.gallery) gallerySurface($, trigger).append(panel);
			else if ( reusePanel ) {
				restingPanel.replaceWith( panel );
				reusedPanels.set( restingPanel.get( 0 )!, panelId );
			}
			else if ( observed?.parent ) {
				if ( observed.before ) $( observed.before ).before( panel );
				else $( observed.parent ).append( panel );
			}
			else {
				// Keep generated flow content outside phrasing-only ancestors. Scan
				// the whole chain: a transparent/custom wrapper can sit inside a p.
				let insertionPoint = trigger;
				for ( const ancestor of trigger.parents().toArray() ) {
					if ( hasPhrasingContent( ancestor.tagName ) ) insertionPoint = $( ancestor );
				}
				insertionPoint.after( panel );
			}
			// The panel's own observed close control closes it here too. Opening
			// replays the panel state, so that markup carries the binding as well.
			const authoredClose = state.dialog?.closeControl && ( parent || ! dropdown ) && ! state.gallery
				? markAuthoredClose( $, reusePanel || sourcePlaced ? panel : panel.children().first(), state.dialog.closeControl, panelId )
				: false;
			if ( authoredClose ) {
				const replay = trigger.attr( 'data-blocks-engine-capture-dialog-panel-state' );
				if ( replay ) {
					const replayState = JSON.parse( replay ) as { html: string };
					const fragment = cheerio.load( `<div>${ replayState.html }</div>`, null, false );
					const container = fragment.root().children().first();
					// A reused root replays its children; a generated panel replays the root itself.
					markAuthoredClose( fragment, reusePanel ? container : container.children().first(), state.dialog!.closeControl!, panelId );
					trigger.attr( 'data-blocks-engine-capture-dialog-panel-state', JSON.stringify( { ...replayState, html: container.html() ?? '' } ) );
				}
			}
			if ( ( parent || ! dropdown ) && !state.gallery && ! authoredClose ) {
				const close = $( '<button type="button" class="data-blocks-engine-capture-generated-close" hidden>Close</button>' );
				close.attr( 'data-blocks-engine-capture-dialog-close', panelId );
				close.attr( 'aria-label', label ? `Close ${ label }` : 'Close' );
				panel.after( close );
			}
			wired++;
		} );
	}
	let sharedOpeners = 0;
	for ( const [ index, controls ] of sharedTriggers.entries() ) {
		const owners = capturedTriggers[ index ]!.filter( '[data-blocks-engine-capture-dialog-trigger]' );
		for ( const control of controls ) control.not( '[data-blocks-engine-capture-dialog-trigger],[data-blocks-engine-capture-dialog-panel] *' )
			.each( ( _, element ) => { if ( joinPanel( $, $( element ), owners ) ) sharedOpeners++; } );
	}
	for ( const [ index, state ] of captured.entries() ) if ( ! state.trigger.menuTriggerSelector ) sharedOpeners += wireDialogFragmentLinks( $, state, capturedTriggers[ index ]! );
	if ( ( sharedOpeners > 0 || hasMenuDialog ) && $( 'script[data-blocks-engine-capture-shared-panel-runtime]' ).length === 0 )
		$( 'head' ).append( `<script data-blocks-engine-capture-shared-panel-runtime="true">${ sharedOpeners ? SHARED_PANEL_RUNTIME : '' }${ hasMenuDialog ? MENU_DIALOG_RUNTIME : '' }</script>` );
	if ( listboxes > 0 && $( 'script[data-blocks-engine-capture-listbox-runtime]' ).length === 0 )
		$( 'head' ).append( `<script data-blocks-engine-capture-listbox-runtime="true">${ LISTBOX_RUNTIME }</script>` );
	if ( choiceConfigs.length > 0 && $( 'script[data-blocks-engine-capture-choice-runtime]' ).length === 0 ) {
		const config = JSON.stringify( choiceConfigs ).replace( /</g, '\\u003c' );
		$( 'head' ).append(
			`<script data-blocks-engine-capture-choice-runtime="true">${ CHOICE_GROUP_RUNTIME.replace( '__DLA_CHOICE_CONFIG__', config ) }</script>`
		);
	}
	for ( const state of initialDialogs ) {
		if ( state.status !== 'captured' || !state.dismissal?.verified || state.dialog.htmlTruncated ) continue;
		const panel = $( '<div class="data-blocks-engine-capture-dialog" role="dialog" aria-modal="true"></div>' );
		if ( state.dialog.ariaLabel ) panel.attr( 'aria-label', state.dialog.ariaLabel );
		panel.html( state.dialog.html );
		const close = findCloseControl( $, panel as cheerio.Cheerio< Element >, state.dismissal.control );
		if ( !close.length ) continue;
		const summary = $( '<summary></summary>' );
		for ( const [ name, value ] of Object.entries( close.attr() ?? {} ) ) {
			if ( name !== 'type' && name !== 'id' ) summary.attr( name, value );
		}
		summary.html( close.html() ?? state.dismissal.control.label ?? 'Close' );
		close.remove();
		const details = $( '<details class="data-blocks-engine-capture-disclosure data-blocks-engine-capture-initial-dialog" open></details>' );
		details.append( summary, panel );
		$( 'body' ).append( details );
		wired++;
	}
	if ( wired > 0 || $('[data-blocks-engine-capture-dialog-trigger]').length > 0 ) {
		// Styles the source added only once a panel opened (for example utility
		// classes compiled on demand) travel with the panel they style.
		const cssDevices = new Map< string, Set< string | undefined > >();
		for ( const { dialog } of captured ) if ( dialog?.css ) cssDevices.set( dialog.css, ( cssDevices.get( dialog.css ) ?? new Set() ).add( dialog.device ) );
		const panelCss = devicePanelCss( $, cssDevices ).join( '\n' );
		if ( panelCss && $( 'style[data-blocks-engine-capture-dialog-css]' ).length === 0 ) {
			$( 'head' ).append( `<style data-blocks-engine-capture-dialog-css="true">${ panelCss.replace( /<\/style/gi, '<\\/style' ) }</style>` );
		}
		if ( $( 'style[data-blocks-engine-capture-disclosure]' ).length === 0 ) {
			$( 'head' ).append( `<style data-blocks-engine-capture-disclosure="true">${ DISCLOSURE_CSS }</style>` );
		}
		if ( $( 'style[data-blocks-engine-capture-disclosure-base]' ).length === 0 ) {
			// First in <head>: a layer's priority is fixed where it is first
			// declared, so this must precede any author `@layer` statement.
			$( 'head' ).prepend( `<style data-blocks-engine-capture-disclosure-base="true">${ DISCLOSURE_BASE_CSS }</style>` );
		}
		if ( $( 'script[data-blocks-engine-capture-disclosure-runtime]' ).length === 0 ) {
			$( 'head' ).append(
				`<script data-blocks-engine-capture-disclosure-runtime="true">${ DISCLOSURE_RUNTIME }</script>`
			);
		}
	}
	if (localDisclosures && $('script[data-blocks-engine-capture-local-disclosure-runtime]').length === 0) {
		if ($('style[data-blocks-engine-capture-local-disclosure]').length === 0) {
			$('head').append('<style data-blocks-engine-capture-local-disclosure="true">[data-blocks-engine-capture-local-disclosure][hidden]{display:none!important}</style>');
		}
		$('head').append(`<script data-blocks-engine-capture-local-disclosure-runtime="true">${LOCAL_DISCLOSURE_RUNTIME}</script>`);
	}
	applyUploadEvidence( $, uploadTargets );
	// Correspondence addresses are only needed while resolving captured wiring.
	$( '[data-blocks-engine-capture-source-selector]' ).removeAttr( 'data-blocks-engine-capture-source-selector' );
	return $.html();
}

function resolveUploadTargets( $: cheerio.CheerioAPI, uploads: NonNullable< InteractionStatesReport[ 'uploads' ] > ) {
	return uploads.flatMap( field => {
		if ( uploads.some( other => other.trigger === field.trigger && other.triggerId === field.triggerId && other.selector !== field.selector ) ) return [];
		try {
			const button = $.root().find( field.trigger );
			const input = $.root().find( field.selector );
			return button.length === 1 && input.length === 1 ? [ { field, button, input } ] : [];
		} catch {
			return [];
		}
	} );
}

function applyUploadEvidence( $: cheerio.CheerioAPI, targets: ReturnType< typeof resolveUploadTargets > ) {
	const marker = 'data-blocks-engine-capture-upload';
	$( '[' + marker + ']' ).removeAttr( marker );
	const groups = new Map< Element, { selector: string; buttons: Element[] } >();
	for ( const { field, button, input } of targets ) {
		if ( button.length !== 1 || ( button.attr( 'id' ) ?? '' ) !== ( field.triggerId ?? '' ) || ! button.is( 'span[role=button]' ) || button.closest( '[role=menu],[data-blocks-engine-capture-dialog-trigger]' ).length ||
			( button.attr( 'aria-label' ) || button.text() ).trim() !== field.label ) continue;
		const form = button.closest( 'form' );
		if ( ! form.closest( 'body' ).length || input.length !== 1 || ! input.is( 'input[type=file]' ) || input.closest( 'form' )[ 0 ] !== form[ 0 ] ||
			input.is( '[disabled],[form]' ) || input.closest( 'fieldset[disabled]' ).length || input.is( '[multiple]' ) !== field.multiple ||
			( input.attr( 'accept' ) ?? '' ) !== field.accept || ( input.attr( 'name' ) ?? '' ) !== field.name || ( input.attr( 'id' ) ?? '' ) !== field.id ) continue;
		const node = input[ 0 ] as Element;
		groups.set( node, { selector: field.selector, buttons: [ ...groups.get( node )?.buttons ?? [], button[ 0 ] as Element ] } );
	}
	for ( const [ node, { selector, buttons } ] of groups ) {
		const input = $( node );
		const original = input.attr( 'id' );
		const id = original || 'upload-' + createHash( 'sha256' ).update( selector ).digest( 'hex' ).slice( 0, 12 );
		if ( /\s/.test( id ) || $( '[id]' ).filter( ( _, el ) => el !== node && el.attribs.id === id ).length ) continue;
		const meaningful = ( text: string ) => /[\p{L}\p{N}]/u.test( text );
		const caption = buttons.map( el => $( el ).text().trim() ).find( meaningful ) ||
			buttons.map( el => $( el ).attr( 'aria-label' ) ?? '' ).find( meaningful ) || 'Choose file';
		input.attr( 'id', id );
		if ( ! input.is( '[aria-label],[aria-labelledby]' ) && ! input.closest( 'label' ).length &&
			! $( 'label[for]' ).filter( ( _, el ) => el.attribs.for === id ).length ) {
			input.before( $( '<label>' ).attr( 'for', id ).attr( 'style', 'position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)' ).text( caption ) );
		}
		for ( const el of buttons ) {
			const button = $( el ).attr( marker, id ).removeAttr( 'aria-haspopup' );
			if ( ! button.is( '[aria-labelledby]' ) && ! meaningful( button.attr( 'aria-label' ) || button.text() ) ) button.attr( 'aria-label', caption );
		}
	}
}

const DEVICE_DOCUMENT = '.data-blocks-engine-capture-desktop-document,.data-blocks-engine-capture-mobile-document,.data-blocks-engine-capture-middle-document';
/**
 * Same-page links naming a captured modal by its id (`<a href="#dialog-id">`)
 * open the panel its observed trigger opens. The modal rests hidden, so the
 * browser has nothing to scroll to: such a link only works through a source
 * script, and export has moved the modal into its panel. The links share that
 * panel; each carries the opened snapshot the runtime replays from its trigger.
 *
 * A dropdown, a listbox or a panel that rests in the page's flow is left alone,
 * because a link to it can be an ordinary jump. So is a link whose document has
 * no panel for the dialog, or that sits outside an ancestor the panel's open
 * state changes.
 */
function wireDialogFragmentLinks(
	$: cheerio.CheerioAPI,
	state: CapturedDialogInteraction,
	observedTriggers: cheerio.Cheerio< AnyNode >
): number {
	const dialog = state.dialog;
	if ( ! dialog?.id || state.gallery || dialog.presentation !== 'modal' || dialog.restingInline ) return 0;
	const owners = observedTriggers.filter( '[data-blocks-engine-capture-dialog-trigger]' );
	if ( ! owners.length ) return 0;
	let wired = 0;
	const links = $( 'a[href^="#"]' )
		.not( '[data-blocks-engine-capture-dialog-trigger],[data-blocks-engine-capture-dialog-panel] *' )
		.filter( ( _, element ) => fragmentNames( $( element ).attr( 'href' )!, dialog.id! ) );
	links.each( ( _, element ) => { if ( joinPanel( $, $( element ), owners ) ) wired++; } );
	return wired;
}

/** Make a control one more trigger of the panel an observed trigger in its own document opens. */
function joinPanel( $: cheerio.CheerioAPI, control: cheerio.Cheerio< AnyNode >, owners: cheerio.Cheerio< AnyNode > ): boolean {
	const documentOf = ( node: cheerio.Cheerio< AnyNode > ) => node.closest( DEVICE_DOCUMENT ).get( 0 );
	const owner = owners.filter( ( _, candidate ) => documentOf( $( candidate ) ) === documentOf( control ) ).first();
	const panelId = owner.attr( 'data-blocks-engine-capture-dialog-trigger' );
	if ( ! panelId || $( `[data-blocks-engine-capture-dialog-trigger="${ panelId }"]` ).length >= MAX_TRIGGERS_PER_PANEL ) return false;
	// Ancestor bindings are addressed by depth from the trigger, so each one
	// is re-addressed to the same node from the control.
	const ownerParents = owner.parents().toArray();
	const controlParents = control.parents().toArray();
	const bindings = ( JSON.parse( owner.attr( 'data-blocks-engine-capture-dialog-ancestor-state' ) ?? '[]' ) as Array< { depth: number } > )
		.map( binding => ( { ...binding, depth: controlParents.indexOf( ownerParents[ binding.depth - 1 ]! ) + 1 } ) );
	if ( bindings.some( binding => binding.depth === 0 ) ) return false;
	if ( bindings.length ) control.attr( 'data-blocks-engine-capture-dialog-ancestor-state', JSON.stringify( bindings ) );
	const panelState = owner.attr( 'data-blocks-engine-capture-dialog-panel-state' );
	if ( panelState ) control.attr( 'data-blocks-engine-capture-dialog-panel-state', panelState );
	const label = control.attr( 'aria-label' ) || renderedText( control );
	if ( label ) control.attr( 'data-blocks-engine-capture-disclosure-label', label );
	control.attr( 'data-blocks-engine-capture-dialog-trigger', panelId ).attr( 'aria-controls', panelId ).attr( 'aria-expanded', 'false' );
	if ( ! control.attr( 'aria-haspopup' ) ) control.attr( 'aria-haspopup', 'dialog' );
	return true;
}

/**
 * Replace only the exact navigation button whose source click changed routes,
 * or point the exact router-driven anchor (href missing, empty, or naming
 * `documentUrl` without a fragment) at it in place (#2673). A lone button (its
 * sibling group is itself) is identified the same way: its label and a parent
 * holding no other button or link. Buttons with popup or
 * toggle semantics are never route candidates at the source, so a same-label
 * popup trigger stays a button. A route observed from a target-less fragment
 * anchor (`href`, #2679) rewires every anchor with that exact href.
 */
export function wireCapturedRouteNavigation( html: string, routes: CapturedRouteNavigation[], documentUrl?: string ): string {
	if ( routes.length === 0 ) return html;
	const $ = cheerio.load( html );
	let changed = false;
	let rewired = false;
	for ( const route of routes ) {
		// A target-less fragment anchor (#2679): every anchor carrying the exact
		// observed href (or its base-resolved spelling, which export writes when
		// an authored <base> names another document) is pointed at the
		// destination, wherever it sits, unless this document has an element the
		// fragment names (then it scrolls there).
		if ( route.href ) {
			if ( fragmentNamesElement( $, route.href ) ) continue;
			$( 'a[href]' ).each( ( _, element ) => {
				const href = $( element ).attr( 'href' );
				if ( href !== route.href && ( ! route.resolvedHref || href !== route.resolvedHref ) ) return;
				$( element ).attr( 'href', route.url );
				rewired = true;
			} );
			continue;
		}
		if ( route.siblings.length === 0 ) continue;
		// Responsive document merging may add wrappers or retain two device copies.
		// The observed sibling group, not a bare label, identifies those copies.
		$( 'header button,[role="banner"] button,nav button,[role="navigation"] button' ).each( ( _, element ) => {
			const button = $( element );
			if ( button.closest( 'form,a,details' ).length ) return;
			if ( button.is( '[aria-haspopup],[aria-expanded],[aria-controls],[role="tab"],[aria-pressed]' ) ) return;
			if ( normalizedText( button.attr( 'aria-label' ) || button.text() ) !== route.label ) return;
			const siblings = button.parent().children( 'button,a' ).map( ( __, sibling ) =>
				normalizedText( $( sibling ).attr( 'aria-label' ) || $( sibling ).text() )
			).get();
			if ( siblings.join( '\u0000' ) !== route.siblings.join( '\u0000' ) ) return;
			const link = $( '<a></a>' );
			for ( const [ name, value ] of Object.entries( button.attr() ?? {} ) ) {
				if ( name === 'type' || name === 'disabled' || name.startsWith( 'on' ) || name === 'role' ) continue;
				link.attr( name, value );
			}
			link.attr( 'href', route.url ).html( button.html() ?? '' );
			button.replaceWith( link );
			changed = true;
		} );
		// A router-driven anchor whose href names no other document (#2673) keeps
		// its element and attributes; only the href becomes the destination. Its
		// group is every anchor label in the nearest list or navigation container,
		// the same identity the probe recorded, so device copies match too.
		$( 'header a,[role="banner"] a,nav a,[role="navigation"] a' ).each( ( _, element ) => {
			const anchor = $( element );
			if ( ! hrefNamesNoOtherDocument( anchor.attr( 'href' ), documentUrl ) ) return;
			if ( anchor.parent().closest( 'form,a,details' ).length ) return;
			if ( anchor.is( '[aria-haspopup],[aria-expanded],[aria-controls],[role="tab"],[aria-pressed]' ) ) return;
			if ( normalizedText( anchor.attr( 'aria-label' ) || anchor.text() ) !== route.label ) return;
			const siblings = anchor.parent().closest( ROUTE_ANCHOR_GROUP ).find( 'a' ).map( ( __, sibling ) =>
				normalizedText( $( sibling ).attr( 'aria-label' ) || $( sibling ).text() )
			).get();
			if ( siblings.join( '\u0000' ) !== route.siblings.join( '\u0000' ) ) return;
			anchor.attr( 'href', route.url );
			changed = true;
		} );
	}
	if ( changed ) {
		// Empty fixed toaster shells can sit over the bottom tabs at tablet widths.
		// They have no content or controls to preserve, but still intercept clicks.
		$( 'div' ).toArray().reverse().forEach( element => {
			const shell = $( element );
			const classes = shell.attr( 'class' ) ?? '';
			if ( shell.children().length || normalizedText( shell.text() ) || shell.attr( 'role' ) || shell.attr( 'aria-label' ) ) return;
			if ( /(?:^|\s)fixed(?:\s|$)/.test( classes ) && /(?:^|\s)z-\S+/.test( classes ) ) shell.remove();
		} );
	}
	return changed || rewired ? $.html() : html;
}

/** Whether `#fragment` names an element of the document (an id or an `a[name]`), raw or decoded. */
function fragmentNamesElement( $: cheerio.CheerioAPI, href: string ): boolean {
	return $( '[id],a[name]' ).toArray().some( element => {
		const id = $( element ).attr( 'id' );
		const name = element.tagName === 'a' ? $( element ).attr( 'name' ) : undefined;
		return fragmentNames( href, id ) || fragmentNames( href, name );
	} );
}

/** Whether `#fragment` is this id or name, raw or decoded. */
function fragmentNames( href: string, name: string | undefined ): boolean {
	const raw = href.replace( /^#/, '' );
	if ( raw === name ) return true;
	try {
		return decodeURIComponent( raw ) === name;
	} catch {
		return false;
	}
}

/** Open snapshots are replay evidence; the authoring tree keeps the source root. */
function restoreRestingPanel( resting: cheerio.Cheerio<AnyNode>, panel = resting.clone() ): cheerio.Cheerio<AnyNode> {
	panel.html( resting.html() ?? '' );
	for ( const name of [ 'class', 'style', 'hidden' ] ) {
		const value = resting.attr( name );
		if ( value === undefined ) panel.removeAttr( name );
		else panel.attr( name, value );
	}
	return panel;
}

/**
 * A generated panel id names its control, not its position in this route's
 * wiring order (#1261). Identical chrome on two routes then gets the same id
 * for the same control even when one route also wires a page-local dialog
 * first, or the second document of a responsive pair: the key is the control's
 * accessible label and tag, the captured panel's role, label and presentation,
 * and the responsive document it sits in. Source ids are excluded because
 * builders rename them per route. Same-keyed controls within one document take
 * a counted suffix in document order.
 */
function stableDialogId(
	$: cheerio.CheerioAPI,
	trigger: cheerio.Cheerio<AnyNode>,
	state: CapturedDialogInteraction,
	label: string
): string {
	// The desktop document is the default one: its controls key as a single
	// document's do, so one route's desktop copy matches another's only copy.
	// Device islands retain their identity when moved into that default document.
	const document = trigger.closest( '.data-blocks-engine-capture-mobile-document,[class*="data-blocks-engine-capture-middle"]' );
	const scope = trigger.closest( '[data-blocks-engine-capture-device-only]' ).attr( 'data-blocks-engine-capture-device-only' ) ??
		( document.attr( 'class' ) ?? '' ).match( /data-blocks-engine-capture-(mobile|middle(?:-\d+)?)-document/ )?.[ 1 ] ?? '';
	const element = trigger.get( 0 );
	const key = [
		element && element.type === 'tag' ? element.tagName : '',
		normalizedText( label ),
		state.dialog?.role ?? '',
		normalizedText( state.dialog?.ariaLabel ?? '' ),
		state.dialog?.presentation ?? '',
		state.kind ?? 'dialog',
		scope,
	].join( '\u0000' );
	const base = `data-blocks-engine-capture-dialog-${ createHash( 'sha256' ).update( key ).digest( 'hex' ).slice( 0, 10 ) }`;
	let id = base;
	for ( let index = 2; $( `#${ id }` ).length || $( `[data-blocks-engine-capture-dialog-trigger="${ id }"]` ).length; index++ ) id = `${ base }-${ index }`;
	return id;
}

/**
 * A source script can bind a click to a plain element. As a menu opener it must
 * be reachable by keyboard, and an icon alone gives it no name to announce.
 */
function nameMenuControl( trigger: cheerio.Cheerio<AnyNode> ): void {
	if ( ! trigger.is( 'a,button,input,select,textarea,summary,[role]' ) ) trigger.attr( 'role', 'button' );
	if ( ! trigger.is( 'a[href],button,input,select,textarea,summary,[tabindex]' ) ) trigger.attr( 'tabindex', '0' );
	const named = trigger.attr( 'aria-label' ) || trigger.attr( 'aria-labelledby' ) || trigger.attr( 'title' ) || trigger.attr( 'alt' ) ||
		normalizedText( trigger.text() ) || trigger.find( '[aria-label],[alt]:not([alt=""]),title' ).length;
	if ( ! named ) trigger.attr( 'aria-label', 'Menu' );
}

function gallerySurface($: cheerio.CheerioAPI, trigger: cheerio.Cheerio<AnyNode>) {
	const document = trigger.closest('.data-blocks-engine-capture-desktop-document,.data-blocks-engine-capture-mobile-document,.data-blocks-engine-capture-middle-document,[class*="site-document-variant-"]');
	return document.length ? document : $('body');
}

/** Replay only the observed delta, preserving unrelated portable classes. */
function applyClosedState(
	node: cheerio.Cheerio< AnyNode >,
	closed: Record< string, string | null >,
	opened: Record< string, string | null >
): void {
	for ( const [ name, value ] of Object.entries( closed ) ) {
		if ( name === 'class' ) {
			const target = classTokens( value );
			node.removeClass( classTokens( opened[ name ] ?? null ).filter( token => !target.includes( token ) ).join( ' ' ) );
			node.addClass( target.join( ' ' ) );
			if ( value === null && !node.attr( name ) ) node.removeAttr( name );
		} else if ( value === null ) node.removeAttr( name );
		else node.attr( name, value );
	}
}

function hasKnownClassState( current: string | null, closed: string | null, opened: string | null ): boolean {
	const tokens = classTokens( current );
	return [ closed, opened ].some( value => classTokens( value ).every( token => tokens.includes( token ) ) );
}

function classTokens( value: string | null ): string[] {
	return ( value ?? '' ).split( /\s+/ ).filter( Boolean );
}

/**
 * Bind verified source evidence only to the unchanged local portable owner.
 * A dropdown also needs its proven source slot; a modal keeps its own mount
 * and replays only the ancestor changes.
 */
const DEVICE_DOCUMENTS = '.data-blocks-engine-capture-desktop-document,.data-blocks-engine-capture-mobile-document,.data-blocks-engine-capture-middle-document';

function resolveObservedAncestors(
	$: cheerio.CheerioAPI,
	trigger: cheerio.Cheerio< AnyNode >,
	state: CapturedDropdownAncestorState | undefined,
	dropdown: boolean
): { state: CapturedDropdownAncestorState; parent?: Element; before?: Element } | undefined {
	if ( state?.status !== 'verified' || dropdown && !state.placement || !Array.isArray( state.ancestors ) || state.ancestors.length > 8 || JSON.stringify( state ).length > 32768 ) return undefined;
	if ( !dropdown && state.ancestors.length === 0 && !state.trigger?.length && !state.triggerLabel ) return undefined;
	const parents = trigger.parents().toArray();
	for ( const row of state.ancestors ) {
		if ( !row || !row.closed || !row.opened ) return undefined;
		if ( !Number.isInteger( row.depth ) || row.depth < 1 || row.depth > MAX_DROPDOWN_ANCESTOR_DEPTH ) return undefined;
		const node = parents[ row.depth - 1 ];
		if ( !node || node.tagName !== row.tag || !selectByCapturedSelector( $, row.selector, row.tag ).toArray().includes( node ) ) return undefined;
		const names = Object.keys( row.closed );
		if ( names.length > 32 || names.length !== Object.keys( row.opened ).length ) return undefined;
		for ( const name of names ) {
			if ( !DROPDOWN_ANCESTOR_ATTRIBUTE_PATTERN.test( name ) ) return undefined;
			const closed = row.closed[ name ], opened = row.opened[ name ];
			if ( [ closed, opened ].some( value => value !== null && ( typeof value !== 'string' || Buffer.byteLength( value ) > 2048 ) ) ) return undefined;
			if ( closed === opened ) continue;
			// Correspondence may retain either viewport's state. Require a known
			// token set before binding, then restore the closed delta at export.
			const current = $( node ).attr( name ) ?? null;
			if ( name === 'class' ? !hasKnownClassState( current, closed, opened ) : current !== closed ) return undefined;
		}
	}
	if ( !dropdown || !state.placement ) return { state };
	const slots = selectByCapturedSelector( $, state.placement.parentSelector, undefined ).toArray().filter( ( node ): node is Element => node.type === 'tag' );
	// A responsive page holds one copy of an outside slot per device document.
	const scope = ( node: AnyNode ) => $( node ).closest( DEVICE_DOCUMENTS ).get( 0 );
	const outside = slots.filter( node => scope( node ) === scope( trigger.get( 0 )! ) );
	const parent = state.placement.parentDepth === 0 ? ( outside.length === 1 ? outside[ 0 ] : undefined ) : parents[ state.placement.parentDepth - 1 ];
	if ( !parent || !slots.includes( parent ) ) return undefined;
	if ( ![ 'static', 'relative', 'absolute', 'fixed', 'sticky' ].includes( state.placement.position ) ) return undefined;
	const beforeNodes = state.placement.beforeSelector ? selectByCapturedSelector( $, state.placement.beforeSelector, undefined ).toArray().filter( ( node ): node is Element => node.type === 'tag' && node.parent === parent ) : [];
	if ( state.placement.beforeSelector && beforeNodes.length !== 1 ) return undefined;
	return { state, parent, ...( beforeNodes[ 0 ] ? { before: beforeNodes[ 0 ] } : {} ) };
}

function resolveTriggerState( trigger: cheerio.Cheerio< AnyNode >, state: CapturedDropdownAncestorState | undefined ): CapturedDropdownAncestorState[ 'trigger' ] {
	if ( state?.status !== 'verified' || !Array.isArray( state.trigger ) || state.trigger.length > 128 || JSON.stringify( state ).length > 32768 ) return undefined;
	for ( const row of state.trigger ) {
		if ( !row || typeof row.selector !== 'string' || row.selector !== '' && !/^:scope > :nth-child\([1-9][0-9]*\)(?: > :nth-child\([1-9][0-9]*\))*$/.test( row.selector ) ) return undefined;
		const node = row.selector ? trigger.find( row.selector.replace( /^:scope > /, '> ' ) ) : trigger;
		if ( node.length !== 1 || node.prop( 'tagName' )?.toLowerCase() !== row.tag || row.classTokensOnly !== true ) return undefined;
		if ( !row.closed || !row.opened || [ row.closed.class, row.opened.class ].some( value => typeof value !== 'string' || Buffer.byteLength( value ) > 2048 ) ) return undefined;
		if ( !hasKnownClassState( node.attr( 'class' ) ?? null, row.closed.class, row.opened.class ) ) return undefined;
	}
	return state.trigger;
}

function removeCapturedDialog( $: cheerio.CheerioAPI, panels: cheerio.Cheerio< AnyNode > ): void {
	panels.not( 'details.data-blocks-engine-capture-disclosure *, [data-blocks-engine-capture-dialog-panel], [data-blocks-engine-capture-dialog-panel] *' ).each( ( _, element ) => {
		let ancestor = $( element ).parent();
		$( element ).remove();
		// Relocation can vacate a whole chain of source wrappers. Prune only
		// that chain, within body, without deleting semantic landmarks.
		while ( ancestor.parents( 'body' ).length && !ancestor.is( 'header,nav,main,aside,footer,section,form,search' ) ) {
			const roles = ( ancestor.attr( 'role' ) ?? '' ).split( /\s+/ );
			if ( roles.some( role => [ 'banner', 'navigation', 'main', 'complementary', 'contentinfo', 'region', 'form', 'search' ].includes( role ) ) ) break;
			if ( ancestor.children().length || ancestor.text().trim() ) break;
			const parent = ancestor.parent();
			ancestor.remove();
			ancestor = parent;
		}
	} );
}

/** Bind the panel's observed close control, found by its element path, tag and label. */
function markAuthoredClose(
	$: cheerio.CheerioAPI,
	root: cheerio.Cheerio< AnyNode >,
	control: NonNullable< NonNullable< CapturedDialogInteraction[ 'dialog' ] >[ 'closeControl' ] >,
	panelId: string
): boolean {
	let node = root;
	for ( const index of control.path ) {
		node = node.children().filter( ( _, child ) => ! [ 'script', 'style', 'noscript', 'iframe' ].includes( ( child as Element ).tagName ) ).eq( index );
		if ( ! node.length ) return false;
	}
	const element = node.get( 0 ) as Element | undefined;
	const label = ( node.attr( 'aria-label' ) || node.attr( 'title' ) || node.text() ).replace( /\s+/g, ' ' ).trim().slice( 0, 80 );
	if ( ! element || element.tagName !== control.tag || label !== control.label ) return false;
	node.attr( 'data-blocks-engine-capture-dialog-close', panelId );
	if ( ! node.is( 'a,button' ) ) node.attr( 'role', 'button' ).attr( 'tabindex', '0' );
	return true;
}

function findCloseControl(
	$: cheerio.CheerioAPI,
	dialog: cheerio.Cheerio< Element >,
	control: NonNullable< CapturedInitialDialog[ 'dismissal' ] >[ 'control' ]
) {
	if ( control.selector.startsWith( '#' ) ) {
		const byId = dialog.find( control.selector ).first();
		if ( byId.length ) return byId;
	}
	const label = ( control.label ?? '' ).replace( /\s+/g, ' ' ).trim().toLowerCase();
	return dialog
		.find(
			'[aria-label*="close" i],[title*="close" i],button[class*="close" i],[data-dismiss],[data-testid*="close" i]'
		)
		.filter( ( _, element ) => {
			if ( element.tagName !== control.tag ) return false;
			if ( !label ) return true;
			const text = ( $( element ).attr( 'aria-label' ) || $( element ).text() )
				.replace( /\s+/g, ' ' )
				.trim()
				.toLowerCase();
			return text === label;
		} )
		.first();
}

function findTriggers(
	$: cheerio.CheerioAPI,
	trigger: CapturedDialogInteraction[ 'trigger' ]
) {
	const label = ( trigger.label ?? '' ).replace( /\s+/g, ' ' ).trim().toLowerCase();
	// Responsive documents and runtime ID counters can repeat an ID or path
	// on unrelated controls. Several matches keep only the observed label.
	const labelled = ( matches: cheerio.Cheerio< AnyNode > ) => {
		if ( matches.length < 2 || ! label ) return matches;
		const named = matches.filter( ( _, element ) => normalizedText( $( element ).attr( 'aria-label' ) || $( element ).text() ).toLowerCase() === label );
		return named.length ? named : matches;
	};
	// Labels are recorded truncated to 40 characters.
	const named = ( element: AnyNode ) => normalizedText( $( element ).attr( 'aria-label' ) || $( element ).text() ).slice( 0, 40 ).trim().toLowerCase() === label;
	const byId = trigger.id ? $( `#${ nodePageHelpers.cssEscape( trigger.id, 'punctuation' ) }` ) : $( [] );
	// A per-load ID observed in one device document can belong to an
	// unrelated control in the shipped document. Prefer a labelled match.
	if ( byId.length && ( ! label || byId.toArray().some( named ) ) ) return labelled( byId );
	const bySelector = selectByCapturedSelector( $, trigger.selector, trigger.tag );
	if ( bySelector.length && ( ! label || ! byId.length || bySelector.toArray().some( named ) ) ) return labelled( bySelector );
	const byLabel = label ? $( 'button,summary,a,[role="button"]' ).filter( ( _, element ) => {
		if ( trigger.tag && element.tagName !== trigger.tag ) return false;
		if ( isNavigatingAnchor( $, element ) ) return false;
		const text = ( $( element ).attr( 'aria-label' ) || $( element ).text() )
			.replace( /\s+/g, ' ' )
			.trim()
			.toLowerCase();
		if ( ! text ) return false;
		return text.includes( label ) || label.includes( text );
	} ) : $( [] );
	if ( byLabel.length ) return byLabel;
	return byId.length ? labelled( byId ) : labelled( bySelector );
}

/**
 * Every viewport's copy of a captured element. When the viewports' subtrees
 * did not pair, the export holds a phone-only copy that retains its capture
 * address and a desktop-only copy that still sits at it.
 */
function selectViewportCopies(
	$: cheerio.CheerioAPI,
	selector: string,
	tag: string | undefined,
	matches: ( node: AnyNode ) => boolean
) {
	const selected = selectByCapturedSelector( $, selector, tag );
	if ( ! selected.closest( `.${ RESPONSIVE_MOBILE_ONLY_CLASS }` ).length ) return selected;
	const desktop = $( selector ).filter( ( _, node ) =>
		( ! tag || ( node as Element ).tagName === tag ) && $( node ).closest( `.${ RESPONSIVE_DESKTOP_ONLY_CLASS }` ).length > 0 && matches( node ) );
	return selected.add( desktop );
}

function selectByCapturedSelector(
	$: cheerio.CheerioAPI,
	selector: string | undefined,
	tag: string | undefined
) {
	if ( ! selector ) return $( [] );
	try {
		// A correspondence collapse can insert the phone-only subtree at a
		// different positional address. Prefer its retained capture address.
		const retained = $( '[data-blocks-engine-capture-source-selector]' ).filter( ( _, node ) =>
			$( node ).attr( 'data-blocks-engine-capture-source-selector' ) === selector && ( !tag || node.tagName === tag ) );
		if ( retained.length ) return retained;
		// Source cleanup may have removed a preceding sibling even before the
		// merge. Relax indexes only within retained inserted nodes, and only
		// when the full unchanged ancestry identifies exactly one candidate.
		const ancestry = ( value: string ) => value.replace( /:nth-(?:of-type|child)\(\d+\)/g, '' );
		const inserted = $( '[data-blocks-engine-capture-source-selector]' ).filter( ( _, node ) =>
			ancestry( $( node ).attr( 'data-blocks-engine-capture-source-selector' )! ) === ancestry( selector ) && ( !tag || node.tagName === tag ) );
		if ( inserted.length === 1 ) return inserted;
		// Source body-relative paths must start at each responsive document,
		// not at the assembled outer body whose children are now wrappers.
		const scoped = selector.replace( /^body(?=\s*>)/, ':is(.data-blocks-engine-capture-desktop-document,.data-blocks-engine-capture-mobile-document,.data-blocks-engine-capture-middle-document)' );
		const documents = $( '.data-blocks-engine-capture-desktop-document,.data-blocks-engine-capture-mobile-document,.data-blocks-engine-capture-middle-document' );
		let matches = scoped !== selector && documents.length ? $( scoped ) : $( selector );
		// Cleanup can remove preceding source siblings. Relax positional indexes
		// only when the unchanged ancestry identifies one node per document.
		if ( !matches.length && scoped !== selector && documents.length ) {
			const candidates = $( scoped.replace( /:nth-(?:of-type|child)\(\d+\)/g, '' ) );
			if ( documents.toArray().every( document => candidates.filter( ( _, node ) => $( node ).parents().toArray().includes( document ) ).length <= 1 ) ) matches = candidates;
		}
		if ( ! tag ) return matches;
		return matches.filter( ( _, element ) => ( element as Element ).tagName === tag );
	} catch {
		return $( [] );
	}
}

function isNavigatingAnchor( $: cheerio.CheerioAPI, element: Element ): boolean {
	if ( element.tagName !== 'a' ) return false;
	const href = ( $( element ).attr( 'href' ) ?? '' ).trim();
	if ( ! href || href === '#' || href.startsWith( '#' ) ) return false;
	const scheme = href.split( ':', 1 )[ 0 ]!.toLowerCase();
	return scheme !== 'javascript';
}

/** Missing, empty, or the current document without a fragment: the probe's anchor candidate rule. */
function hrefNamesNoOtherDocument( href: string | undefined, documentUrl: string | undefined ): boolean {
	if ( href === undefined || ! href.trim() ) return true;
	if ( ! documentUrl || href.includes( '#' ) ) return false;
	try {
		return new URL( href, documentUrl ).href === new URL( documentUrl ).href.replace( /#.*$/, '' );
	} catch {
		return false;
	}
}

function normalizedText( value: string ): string {
	return value.replace( /\s+/g, ' ' ).trim();
}

/** A control's text as a browser renders it: template, style and script contents are not shown. */
function renderedText( control: cheerio.Cheerio< AnyNode > ): string {
	return normalizedText( control.clone().find( 'template,style,script,noscript' ).remove().end().text() );
}

/** Site chrome: a landmark whose markup is the same on every route of a template. */
const CHROME_LANDMARK = 'header,nav,footer,[role="banner"],[role="navigation"],[role="contentinfo"]';

/**
 * The representative's captured dialog states that hold for a document derived
 * from it. A state carries over when every trigger and panel it resolves in the
 * derived document sits in a site-chrome landmark whose markup is identical in
 * the representative's document, so the observed behaviour is the same control.
 * Content regions take the member's own markup and never inherit behaviour.
 */
export function chromeInteractionStates( repHtml: string, derivedHtml: string, report: InteractionStatesReport | undefined ): InteractionStatesReport | undefined {
	if ( ! report?.states.length ) return undefined;
	const rep = cheerio.load( repHtml );
	const derived = cheerio.load( derivedHtml );
	const chrome = ( $: cheerio.CheerioAPI, element: AnyNode ): string | undefined => {
		const landmark = $( element ).parents( CHROME_LANDMARK ).last();
		const root = landmark.length ? landmark : $( element ).filter( CHROME_LANDMARK );
		return root.length ? $.html( root ) : undefined;
	};
	const unchanged = ( repNodes: cheerio.Cheerio< AnyNode >, derivedNodes: cheerio.Cheerio< AnyNode > ): boolean => {
		if ( ! derivedNodes.length || repNodes.length !== derivedNodes.length ) return false;
		return derivedNodes.toArray().every( ( node, index ) => {
			const markup = chrome( derived, node );
			return markup !== undefined && markup === chrome( rep, repNodes.get( index )! );
		} );
	};
	const states = report.states.filter( state => {
		if ( state.status !== 'captured' || ! unchanged( findTriggers( rep, state.trigger ), findTriggers( derived, state.trigger ) ) ) return false;
		const panel = state.dialog?.selector;
		if ( ! panel ) return true;
		const repPanels = selectByCapturedSelector( rep, panel, state.dialog?.tag );
		const derivedPanels = selectByCapturedSelector( derived, panel, state.dialog?.tag );
		return ! derivedPanels.length && ! repPanels.length || unchanged( repPanels, derivedPanels );
	} );
	return states.length ? { schema: report.schema, sourceUrl: report.sourceUrl, viewport: report.viewport, capturedAt: report.capturedAt, states } : undefined;
}
