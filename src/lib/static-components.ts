import * as cheerio from 'cheerio';
import type { AnyNode, Element } from 'domhandler';
import type { CapturedComponent } from './screenshot/component-states.js';
import { resolveDisclosureControl } from './screenshot/disclosure-control.js';
import { withoutCaptureAttributes } from './interaction-projection.js';
import { applyWidthClasses } from './screenshot/initial-document.js';
import { DESKTOP_DOCUMENT_CLASS, MOBILE_DOCUMENT_CLASS, MIDDLE_DOCUMENT_CLASS } from './responsive-assembly.js';

function safeStateHtml(html: string): string {
	const $ = cheerio.load(html);
	sanitizeState($);
	return $.html();
}

function sanitizeState($: cheerio.CheerioAPI): void {
	$('script,iframe,object,embed,base').remove();
	$<Element, string>('*').each((_index, node) => {
		// Captured states come from the live DOM, before initial-document projection.
		applyWidthClasses($(node));
		for (const [name, value] of Object.entries($(node).attr() ?? {})) {
			if (/^on/i.test(name) || name === 'srcdoc' || /^(?:href|src|action|formaction)$/i.test(name) && /^\s*(?:javascript|vbscript|data:text\/html):/i.test(value)) $(node).removeAttr(name);
		}
	});
}

function observedCollectionControls(component: CapturedComponent, collection: NonNullable<CapturedComponent['collection']>): Set<string> {
	const states = new Map(collection.states.map(state => [state.id, state.members]));
	const members = new Map(collection.members.map(member => [member.key, member]));
	const identities = new Map<string, string | undefined>();
	const identity = (key: string): string | undefined => {
		if (identities.has(key)) return identities.get(key);
		const member = members.get(key);
		let value: string | undefined;
		if (member) {
			const $ = cheerio.load(member.html, {}, false);
			const root = $.root().children().first();
			const id = root.attr('id');
			const links = root.find('a[href]').map((_index, link) => $(link).attr('href')!).get().sort();
			// A widget can rotate its contents, changing both its text and its first link.
			if (id || links.length) value = JSON.stringify([root.prop('tagName'), id || null, id ? [] : links]);
		}
		identities.set(key, value);
		return value;
	};
	const changed = (from: string, to: string): boolean => {
		const before = states.get(from);
		const after = states.get(to);
		if (!before || !after) return false;
		if (before.length !== after.length) return true;
		const beforeKeys = new Set(before);
		const afterKeys = new Set(after);
		// Ignore order-only changes. Each missing key must pair with a new
		// key in the same slot and retain the same member identity.
		return before.some((key, index) => {
			const next = after[index];
			const removed = !afterKeys.has(key);
			const added = !beforeKeys.has(next);
			if (removed !== added) return true;
			if (!removed) return false;
			const original = identity(key);
			return original === undefined || original !== identity(next);
		});
	};
	const observed = new Set<string>();
	for (const { from, to, trigger } of component.transitions) {
		if (changed(from, to)) observed.add(trigger.selector);
	}
	for (const { id, trigger } of collection.states) {
		if (!trigger) continue;
		// Pagination snapshots describe individual pages; other probes record a
		// union across pages. Compare like with like so a no-op isn't credited
		// for the changes made by a separate pagination control.
		const page = /^(.*)-page-(\d+)$/.exec(id);
		let before = states.has('all-pages') ? 'all-pages' : component.initial;
		if (page) {
			const [, run, index] = page;
			// Only the initial run records page zero separately from its union.
			if (index === '1' && run !== component.initial) continue;
			before = index === '1' ? run : `${run}-page-${Number(index) - 1}`;
		}
		if (changed(before, id)) observed.add(trigger.selector);
	}
	return observed;
}

/**
 * Put each captured answer in its closed item, hidden, on the local-disclosure
 * contract: `wireCapturedDialogs` adds the runtime that toggles it.
 */
function wireAccordion($: cheerio.CheerioAPI, component: CapturedComponent, { items, exclusive }: NonNullable<CapturedComponent['accordion']>): void {
	const group = $(component.selector).first();
	const triggers = group.find('[aria-expanded]');
	// The document must still be the one observed: same items, same open ones, none wired yet.
	if (triggers.length !== items.length || triggers.is('[aria-controls]')) return;
	const planned = items.map((item, index) => {
		const trigger = triggers.eq(index);
		const owner = group.children().filter((_i, child) => $(child).find(trigger).length > 0);
		const parent = item.path.slice(0, -1).reduce((node, step) => node.children().eq(step), owner);
		const position = item.path[item.path.length - 1]!;
		const present = item.open || item.slot ? parent.children().eq(position) : undefined;
		const state = component.states.find(state => state.id === `item-${index}`);
		const observed = item.open ? undefined : cheerio.load(safeStateHtml(state?.html ?? ''))('body').children().first();
		const valid = parent.length === 1 && (trigger.attr('aria-expanded') === 'true') === item.open
			&& (!present || present.length === 1 && !present.is(trigger) && !present.find(trigger).length) && (item.open || observed?.length === 1);
		return valid ? { item, trigger, parent, position, present, observed } : undefined;
	});
	if (planned.some(plan => !plan)) return;
	let next = 0;
	const allocate = () => {
		while ($(`[id="data-blocks-engine-capture-disclosure-panel-${next}"]`).length) next++;
		return `data-blocks-engine-capture-disclosure-panel-${next}`;
	};
	for (const { item, trigger, parent, position, present, observed } of planned.flatMap(plan => plan ? [plan] : [])) {
		const panel = observed ?? present!;
		const id = panel.attr('id');
		// The source may reuse one id for whichever answer is mounted.
		if (!id || $('[id]').toArray().some(node => node !== panel[0] && $(node).attr('id') === id)) panel.attr('id', allocate());
		if (!panel.attr('role')) panel.attr('role', 'region');
		panel.attr('data-blocks-engine-capture-hydrated-disclosure', 'true').attr('data-blocks-engine-capture-local-disclosure', 'true');
		trigger.attr('aria-controls', panel.attr('id')!);
		const icons = trigger.find('svg');
		for (const { index, name, open, closed } of item.icons) {
			icons.eq(index).attr(`data-blocks-engine-capture-disclosure-open-${name}`, open).attr(`data-blocks-engine-capture-disclosure-closed-${name}`, closed);
		}
		if (!observed) continue;
		observed.attr('hidden', '');
		if (present) present.replaceWith(observed.toString());
		else if (position < parent.children().length) parent.children().eq(position).before(observed.toString());
		else parent.append(observed.toString());
	}
	if (exclusive) group.attr('data-blocks-engine-capture-exclusive-disclosures', 'true');
}

/**
 * Turns a captured card between its two resting poses by pointer or keyboard.
 * Links and controls on a face keep their own activation.
 */
const TRANSFORM_TOGGLE_RUNTIME = `(function(){function ready(){document.querySelectorAll('[data-blocks-engine-capture-transform-toggle]').forEach(function(card){
var poses;try{poses=JSON.parse(card.getAttribute('data-blocks-engine-capture-transform-toggle')).poses;}catch(_){return;}
var trigger=card.closest('[data-blocks-engine-capture-transform-toggle-trigger]'),turned=false;
if(!trigger||!Array.isArray(poses)||poses.length!==2)return;
var controls='a[href],button,input,select,textarea,label,summary,video,audio,iframe';
if(trigger.tabIndex<0)trigger.tabIndex=0;
if(!trigger.matches('button,[role]')&&!trigger.querySelector(controls))trigger.setAttribute('role','button');
function toggle(){turned=!turned;
if(matchMedia('(prefers-reduced-motion: reduce)').matches)card.style.setProperty('transition','none','important');
else if(parseFloat(getComputedStyle(card).transitionDuration)===0)card.style.setProperty('transition','transform .6s ease','important');
card.style.setProperty('transform',poses[turned?1:0],'important');}
trigger.addEventListener('click',function(event){var control=event.target.closest(controls);if(!control||!trigger.contains(control)||control===trigger)toggle();});
trigger.addEventListener('keydown',function(event){if(event.target!==trigger||trigger.matches('button')||event.key!=='Enter'&&event.key!==' ')return;event.preventDefault();if(!event.repeat)toggle();});
});}if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',ready);else ready();})();`;

/** Materialize only classified states and collections with observed membership changes. */
export function wireCapturedComponents(html: string, components: CapturedComponent[] = []): string {
	const $ = cheerio.load(html);
	let wired = false;
	let accordions = false;
	let cards = false;
	const tabPanels = new Set<string>();
	let collections = false;
	const carousels: Array<{ selector: string; initial: string; states: Record<string, string>; transitions: CapturedComponent['transitions'] }> = [];
	const disclosures: Array<Array<{ panel: string; panelSelector?: string; width?: number; clipped?: true; relabels?: true; states: Record<string, { trigger: string; panel: string }>; transitions: CapturedComponent['transitions'] }>> = [];
	const disclosureKeys = new Map<AnyNode, number>();
	const scopes = $('[data-blocks-engine-capture-document-scope]');
	for (const component of components) {
		if (component.kind === 'collection' && component.collection) {
			const observedControls = observedCollectionControls(component, component.collection);
			if (!observedControls.size) continue;
			const root = $(component.selector).first();
			if (!root.length) continue;
			root.empty();
			for (const member of component.collection.members) {
				// Document parsing discards standalone table rows and cells.
				const parsed = cheerio.load(member.html, {}, false);
				sanitizeState(parsed);
				const item = parsed.root().children().first();
				item.removeAttr('hidden');
				root.append(item);
			}
			for (const selector of component.collection.controls) {
				if (!observedControls.has(selector)) continue;
				$(selector).filter((_index, node) => !$(node).closest('a[href]').length)
					.attr('data-blocks-engine-capture-unsupported', 'collection').attr('aria-disabled', 'true').attr('disabled', '');
			}
			collections = true;
		}
		if (component.kind === 'carousel' && component.status === 'captured' && !component.states.some(state => state.evidence?.gallery)) {
			carousels.push({ selector: component.selector, initial: component.initial, states: Object.fromEntries(component.states.map(state => [state.id, safeStateHtml(state.html)])), transitions: component.transitions });
		}
		if (component.accordion) {
			if (component.status === 'captured') { wireAccordion($, component, component.accordion); accordions = true; }
			continue;
		}
		if (component.transformToggle) {
			const { depth, poses } = component.transformToggle;
			const card = $(component.selector).first();
			const trigger = depth ? card.parents().eq(depth - 1) : card;
			if (component.status !== 'captured' || !trigger.length || trigger.is('body,html')) continue;
			card.attr('data-blocks-engine-capture-transform-toggle', JSON.stringify({ poses }));
			trigger.attr('data-blocks-engine-capture-transform-toggle-trigger', '');
			cards = true;
			continue;
		}
		if (component.kind === 'disclosure' && component.status === 'captured') {
			// A proven control ships as authored, without `aria-controls`: a consumer
			// reads the relation from the undisplayed trigger. The runtime binds both.
			const control = component.control;
			const profile = component.viewport?.id;
			const scopeClass = profile === 'mobile' ? MOBILE_DOCUMENT_CLASS : profile === 'middle' ? MIDDLE_DOCUMENT_CLASS : DESKTOP_DOCUMENT_CLASS;
			const deviceScope = scopes.filter((_i, node) => !!profile && $(node).attr('data-blocks-engine-capture-device-document') === profile);
			const scope = (deviceScope.length ? deviceScope : scopes.filter((_i, node) => $(node).hasClass(scopeClass))).first();
			const scopeSelector = deviceScope.length ? `[data-blocks-engine-capture-device-document=${JSON.stringify(profile)}]` : '.' + scopeClass;
			const inScope = (selector: string) => scope.length ? scope.find(selector.replace(/^body > /, ':scope > ')) : $(selector);
			const trigger = control ? resolveDisclosureControl($, control) : component.panel ? inScope(component.selector).first() : $(component.selector).first();
			const panelId = control ? control.panel : trigger.attr('aria-controls');
			const observedId = component.states.find(state => state.evidence?.trigger.ariaControls)?.evidence?.trigger.ariaControls ?? panelId;
			if (!trigger.length || !panelId || trigger.is('details')) continue;
			const panelSelector = component.panel && inScope(component.panel).filter((_i, node) => $(node).attr('id') === panelId).length === 1
				? (scope.length ? `${scopeSelector} ` + component.panel.replace(/^body > /, '> ') : component.panel)
				: undefined;
			if (component.clipped && !panelSelector) continue;
			const states: Record<string, { trigger: string; panel: string }> = {};
			const labels: Record<string, string> = {};
			for (const state of component.states) {
				const parsed = cheerio.load(safeStateHtml(state.html));
				const panel = parsed('[id]').filter((_i, node) => parsed(node).attr('id') === observedId).first();
				const control = parsed('[aria-controls]').filter((_i, node) => parsed(node).attr('aria-controls') === observedId).first();
				if (!panel.length || !control.length) continue;
				states[state.id] = { trigger: control.toString(), panel: panel.toString() };
				labels[state.id] = withoutCaptureAttributes(control.html() ?? '');
			}
			if (states.open && states.closed) {
				const node = trigger[0]!;
				let key = disclosureKeys.get(node);
				if (key === undefined) {
					key = disclosures.length;
					disclosureKeys.set(node, key);
					disclosures.push([]);
					trigger.attr('data-blocks-engine-capture-component-disclosure', String(key));
				}
				const transitions = component.transitions.filter(edge => edge.trigger.selector !== (control?.selector ?? component.selector)).map(edge => scope.length ? {
					...edge, trigger: { ...edge.trigger, selector: `${scopeSelector} ` + edge.trigger.selector.replace(/^body > /, '> ') },
				} : edge);
				disclosures[key]!.push({ panel: panelId, panelSelector, width: component.viewport?.width, clipped: component.clipped, ...(labels.open !== labels.closed ? { relabels: true as const } : {}), states, transitions });
			}
		}

		if (component.status !== 'captured' || component.kind !== 'tabs') continue;
		const root = $(component.selector).first();
		if (!root.length) continue;
		const tabs = root.find('[role="tab"]');
		// A bound sibling region becomes the initial panel; observed panels follow it.
		let anchor = root;
		if (component.panel) {
			const region = $(component.panel).first();
			const panels = component.states.map(state => ({ state, panel: cheerio.load(safeStateHtml(state.html))('[role="tabpanel"]').first() }));
			const initial = panels.find(({ state }) => state.id === component.initial)?.panel;
			if (!region.length || !initial?.attr('id') || region.is(root.parents())) continue;
			for (const { state, panel } of panels) if (panel.attr('id')) tabs.eq(Number(state.id.slice(4))).attr('aria-controls', panel.attr('id')!);
			if (component.existingPanels) {
				// Replay the observed content in its authored slot, even if it mounted lazily.
				for (const { state, panel } of panels) {
					if (state.id === component.initial) continue;
					const existing = $('[id]').filter((_i, node) => $(node).attr('id') === panel.attr('id')).first();
					existing.replaceWith(panel.attr('hidden', '').toString());
				}
			}
			region.replaceWith(initial.toString());
			anchor = $('[id]').filter((_i, node) => $(node).attr('id') === initial.attr('id')).first();
		}
		for (const state of component.states) {
			if (state.id === component.initial) continue;
			const tab = tabs.eq(Number(state.id.slice(4)));
			const id = tab.attr('aria-controls');
			if (!id || $('[id]').toArray().some(node => $(node).attr('id') === id)) continue;
			const panel = cheerio.load(safeStateHtml(state.html))('[role="tabpanel"]').first();
			if (panel.attr('id') !== id) continue;
			panel.attr('hidden', '');
			anchor.after(panel.toString());
			if (component.panel) anchor = anchor.next();
		}
		root.attr('data-blocks-engine-capture-tabs', '');
		tabs.each((_i, tab) => {
			const id = $(tab).attr('aria-controls');
			if (id) tabPanels.add(id);
		});
		wired = true;
	}
	if (carousels.length) {
		const config = JSON.stringify(carousels).replace(/</g, '\\u003c');
		$('head').append(`<script data-blocks-engine-capture-component-carousel-runtime>(function(){var configs=${config};configs.forEach(function(config){config.current=config.initial;});document.addEventListener('click',function(event){configs.forEach(function(config){var edge=config.transitions.find(function(edge){return edge.from===config.current&&event.target.closest(edge.trigger.selector);});if(!edge)return;var root=document.querySelector(config.selector),holder=document.createElement('div');holder.innerHTML=config.states[edge.to];var replacement=holder.querySelector('body')||holder;var next=replacement.querySelector(config.selector);if(root&&next){root.replaceWith(next);config.current=edge.to;}});});})();</script>`);
	}
	if (disclosures.length) {
		const config = JSON.stringify(disclosures).replace(/</g, '\\u003c');
		$('head').append(`<script data-blocks-engine-capture-component-disclosure-runtime>(function(){
var configs=${config},openedViews=[];
function classDelta(node,before,after){
	before.classList.forEach(function(token){if(!after.classList.contains(token))node.classList.remove(token);});
	after.classList.forEach(function(token){if(!before.classList.contains(token))node.classList.add(token);});
	if(!after.hasAttribute('class')&&!node.classList.length)node.removeAttribute('class');
}
document.addEventListener('click',function(event){
	if(!(event.target instanceof Element))return;
	configs.forEach(function(views,key){
		var config=views.reduce(function(best,view){return Math.abs(innerWidth-view.width)<Math.abs(innerWidth-best.width)?view:best;});
		var trigger=document.querySelector('[data-blocks-engine-capture-component-disclosure="'+key+'"]');
		if(!trigger)return;
		var current=trigger.getAttribute('aria-expanded')==='true'?'open':'closed';
		if(current==='open'&&openedViews[key])config=openedViews[key];
		var next;
		if(trigger.contains(event.target)){
			next=current==='open'?'closed':'open';
		}else{
			var edge=config.transitions.find(function(edge){
				return edge.from===current&&edge.trigger.action==='click'&&event.target.closest(edge.trigger.selector);
			});
			if(!edge)return;
			next=edge.to;
		}
		var state=config.states[next];
		if(!state)return;
		var panel=config.panelSelector?document.querySelector(config.panelSelector):document.getElementById(config.panel);
		if(config.clipped&&!panel)return;
		var holder=document.createElement('div');
		holder.innerHTML=state.trigger;
		var observed=holder.firstElementChild;
		var left=config.states[next==='open'?'closed':'open'];
		holder=document.createElement('div');
		holder.innerHTML=left?left.trigger:'';
		// What only the state being left sets on the trigger goes with it.
		var previous=holder.firstElementChild;
		Array.from(previous.attributes).forEach(function(attr){
			if(!observed.hasAttribute(attr.name)&&!/^data-blocks-engine-/.test(attr.name)&&(!config.clipped||attr.name!=='class'))trigger.removeAttribute(attr.name);
		});
		Array.from(observed.attributes).forEach(function(attr){
			if(attr.name!=='id'&&!/^on/i.test(attr.name)&&(!config.clipped||!['class','aria-controls'].includes(attr.name)&&previous.getAttribute(attr.name)!==attr.value))trigger.setAttribute(attr.name,attr.value);
		});
		if(config.clipped)classDelta(trigger,previous,observed);
		if(config.relabels)trigger.innerHTML=observed.innerHTML;
		if(config.clipped){
			holder.innerHTML=state.panel;
			var after=holder.firstElementChild;
			holder=document.createElement('div');
			holder.innerHTML=left.panel;
			var before=holder.firstElementChild;
			// Keep the panel and its contents in their original slot. Apply only
			// observed changes so projected responsive classes survive toggling.
			classDelta(panel,before,after);
			if(before.getAttribute('style')!==after.getAttribute('style')){
				if(after.hasAttribute('style'))panel.setAttribute('style',after.getAttribute('style'));else panel.removeAttribute('style');
			}
		}else if(panel)panel.outerHTML=state.panel;else trigger.insertAdjacentHTML('afterend',state.panel);
		openedViews[key]=next==='open'?config:undefined;
	});
});
document.addEventListener('keydown',function(event){
	if(event.defaultPrevented||(event.key!=='Enter'&&event.key!==' ')||!(event.target instanceof Element))return;
	if(!event.target.matches('[data-blocks-engine-capture-component-disclosure][role="button"]:not(button,a[href],summary,input)'))return;
	event.preventDefault();
	event.target.click();
});
})();</script>`);
	}
	// Author display rules (e.g. a `grid` class) outrank the UA [hidden] rule.
	if (tabPanels.size) {
		const selectors = [...tabPanels].map(id => `[id="${id.replace(/[\\"<\n\r\f]/g, char => `\\${char.charCodeAt(0).toString(16)} `)}"][hidden]`);
		$('head').append(`<style data-blocks-engine-capture-component-visibility>${selectors.join(',')}{display:none!important}</style>`);
	}
	if (wired) $('head').append(`<script data-blocks-engine-capture-component-runtime>(function(){function ready(){document.querySelectorAll('[data-blocks-engine-capture-tabs]').forEach(function(root){var tabs=Array.from(root.querySelectorAll('[role="tab"]'));tabs.forEach(function(tab){tab.addEventListener('click',function(event){var link=event.target.closest('a[href]');if(link&&link.getAttribute('href').charAt(0)!=='#')event.preventDefault();tabs.forEach(function(other){var selected=other===tab;other.setAttribute('aria-selected',String(selected));other.tabIndex=selected?0:-1;var panel=document.getElementById(other.getAttribute('aria-controls'));if(panel)panel.hidden=!selected;});});});});}if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',ready);else ready();})();</script>`);
	if (cards) $('head').append(`<script data-blocks-engine-capture-transform-toggle-runtime>${TRANSFORM_TOGGLE_RUNTIME}</script>`);
	return wired || accordions || cards || collections || disclosures.length || carousels.length ? $.html() : html;
}
