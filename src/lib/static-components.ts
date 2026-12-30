import * as cheerio from 'cheerio';
import type { Element } from 'domhandler';
import type { CapturedComponent } from './screenshot/component-states.js';
import { resolveDisclosureControl } from './screenshot/disclosure-control.js';
import { withoutCaptureAttributes } from './interaction-projection.js';
import { applyWidthClasses } from './screenshot/initial-document.js';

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

/**
 * Shows and focuses a field that rests clipped in the page, through the classes
 * the source gave the elements around it, until focus or a press goes elsewhere.
 */
const FIELD_REVEAL_RUNTIME = `(function(){function ready(){document.querySelectorAll('[data-blocks-engine-capture-field-reveal-trigger]').forEach(function(trigger){
var rows=[];for(var node=trigger.parentElement;node;node=node.parentElement){var value=node.getAttribute('data-blocks-engine-capture-field-reveal');if(value!==null)try{rows.push([node,JSON.parse(value)]);}catch(_){}}
if(!rows.length)return;
var scope=rows[0][0],field=scope.querySelector('input[type="search"],input[type="text"],input:not([type]),textarea'),open=false;
if(!field)return;
function set(next){if(open===next)return;open=next;rows.forEach(function(row){var list=row[0].classList;list.remove.apply(list,row[1][open?'remove':'add']);list.add.apply(list,row[1][open?'add':'remove']);});}
trigger.addEventListener('click',function(){set(true);field.focus();});
scope.addEventListener('focusout',function(event){if(event.relatedTarget&&!scope.contains(event.relatedTarget))set(false);});
document.addEventListener('pointerdown',function(event){if(!scope.contains(event.target))set(false);});
});}if(document.readyState==='loading')document.addEventListener('DOMContentLoaded',ready);else ready();})();`;

/** A clipped panel is the only element its trigger controls within their nearest shared ancestor; ids repeat between copies. */
const CLIPPED_DISCLOSURE_RUNTIME = `(function(){
var marker='data-blocks-engine-capture-component-disclosure',groups=__GROUPS__,rested=new WeakMap();
function panelOf(trigger){
	var selector='#'+CSS.escape(trigger.getAttribute('aria-controls')||'none');
	for(var root=trigger.parentElement;root;root=root.parentElement){var found=root.querySelectorAll(selector);if(found.length)return found.length===1?found[0]:null;}
	return null;
}
function change(node,delta){
	delta.remove.forEach(function(name){node.classList.remove(name);});
	delta.add.forEach(function(name){node.classList.add(name);});
	Object.keys(delta.set).forEach(function(name){node.setAttribute(name,delta.set[name]);});
	delta.unset.forEach(function(name){node.removeAttribute(name);});
}
function restore(node,attributes){Object.keys(attributes).forEach(function(name){if(attributes[name]===null)node.removeAttribute(name);else node.setAttribute(name,attributes[name]);});}
function resting(node,delta){var saved={};['class'].concat(Object.keys(delta.set),delta.unset).forEach(function(name){saved[name]=node.getAttribute(name);});return saved;}
document.addEventListener('click',function(event){
	var trigger=event.target instanceof Element&&event.target.closest('['+marker+'^="clipped-"]');
	if(!trigger)return;
	var saved=rested.get(trigger);
	if(saved){
		restore(trigger,saved.trigger);restore(saved.panel,saved.attributes);
		if(saved.label!==undefined)trigger.innerHTML=saved.label;
		rested.delete(trigger);
		return;
	}
	var views=groups[trigger.getAttribute(marker).slice(8)],panel=panelOf(trigger);
	if(!views||!panel)return;
	var view=views.reduce(function(best,next){return Math.abs(innerWidth-next.width)<Math.abs(innerWidth-best.width)?next:best;});
	saved={panel:panel,attributes:resting(panel,view.panel),trigger:resting(trigger,view.trigger)};
	if(view.label!==undefined){saved.label=trigger.innerHTML;trigger.innerHTML=view.label;}
	change(trigger,view.trigger);change(panel,view.panel);
	rested.set(trigger,saved);
});
document.addEventListener('keydown',function(event){
	if(event.defaultPrevented||(event.key!=='Enter'&&event.key!==' ')||!(event.target instanceof Element))return;
	if(!event.target.matches('['+marker+'^="clipped-"][role="button"]:not(button,a[href],summary,input)'))return;
	event.preventDefault();
	event.target.click();
});
})();`;

interface ObservedDelta { add: string[]; remove: string[]; set: Record<string, string>; unset: string[] }

function observedDelta(closed: Element, open: Element): ObservedDelta {
	const tokens = (node: Element) => (node.attribs.class ?? '').split(/\s+/).filter(Boolean);
	const [before, after] = [tokens(closed), tokens(open)];
	const portable = (name: string) => !/^(?:id|class|aria-controls|on.*|data-blocks-engine-.*|data-lib-.*)$/i.test(name);
	return {
		add: after.filter(name => !before.includes(name)),
		remove: before.filter(name => !after.includes(name)),
		set: Object.fromEntries(Object.entries(open.attribs).filter(([name, value]) => portable(name) && closed.attribs[name] !== value)),
		unset: Object.keys(closed.attribs).filter(name => portable(name) && !(name in open.attribs)),
	};
}

/**
 * An assembled page can hold one copy of a control per device, some of them never
 * operated, and a consumer rebuilds the tree around them. So a copy is recognized
 * by the panel it controls and what that panel says, not by where it was captured.
 */
function wireClippedDisclosures($: cheerio.CheerioAPI, components: CapturedComponent[]): boolean {
	const said = (root: cheerio.CheerioAPI, node: Element) => root(node).text().replace(/\s+/g, ' ').trim();
	const groups = new Map<string, Array<{ width: number; trigger: ObservedDelta; panel: ObservedDelta; label?: string }>>();
	for (const component of components) {
		if (!component.clipped || component.status !== 'captured') continue;
		const states = Object.fromEntries(component.states.map(state => {
			const root = cheerio.load(safeStateHtml(state.html));
			const trigger = root('[aria-controls]').get(0) as Element | undefined;
			const panel = trigger && root('[id]').toArray().find(node => root(node).attr('id') === trigger.attribs['aria-controls']) as Element | undefined;
			return [state.id, trigger && panel ? { root, trigger, panel, label: withoutCaptureAttributes(root(trigger).html() ?? '') } : undefined];
		}));
		const { closed, open } = states;
		if (!closed || !open) continue;
		const key = JSON.stringify([closed.panel.attribs.id, said(closed.root, closed.panel)]);
		groups.set(key, [...groups.get(key) ?? [], {
			width: component.viewport?.width ?? 0, trigger: observedDelta(closed.trigger, open.trigger), panel: observedDelta(closed.panel, open.panel),
			...(closed.label !== open.label ? { label: open.label } : {}),
		}]);
	}
	if (!groups.size) return false;
	const keys = [...groups.keys()];
	const used = new Set<number>();
	const byId = new Map<string, Element[]>();
	for (const node of $('[id]').toArray() as Element[]) byId.set(node.attribs.id!, [...byId.get(node.attribs.id!) ?? [], node]);
	for (const trigger of $('[aria-controls]').toArray() as Element[]) {
		const id = trigger.attribs['aria-controls']!;
		let panel: Element | undefined;
		for (const root of $(trigger).parents().toArray()) {
			const found = (byId.get(id) ?? []).filter(node => $.contains(root, node));
			if (found.length) { if (found.length === 1) panel = found[0]; break; }
		}
		if (!panel) continue;
		const group = keys.indexOf(JSON.stringify([id.replace(/--data-blocks-engine-capture-[\w-]+$/, ''), said($, panel)]));
		if (group < 0) continue;
		$(trigger).attr('data-blocks-engine-capture-component-disclosure', `clipped-${group}`);
		used.add(group);
	}
	if (!used.size) return false;
	const config = JSON.stringify([...groups.values()]).replace(/</g, '\\u003c');
	$('head').append(`<script data-blocks-engine-capture-component-disclosure-runtime>${CLIPPED_DISCLOSURE_RUNTIME.replace('__GROUPS__', () => config)}</script>`);
	return true;
}

function localDisclosureAddress($: cheerio.CheerioAPI, selector: string) {
	const documents = '[data-blocks-engine-capture-document-scope]';
	const retained = $('[data-blocks-engine-capture-source-selector]').filter((_i, node) => $(node).attr('data-blocks-engine-capture-source-selector') === selector);
	if (retained.length) return retained;
	const scoped = selector.replace(/^body(?=\s*>)/, documents);
	return $(scoped !== selector && $(documents).length ? scoped : selector);
}

/**
 * An assembled page can hold one copy of a collapsed section per device, at
 * another address. Such a copy is recognized by what was observed: a collapsed
 * button with the same name, beside the one panel that says the same.
 */
function collapsedCopies($: cheerio.CheerioAPI, component: CapturedComponent) {
	const closed = cheerio.load(safeStateHtml(component.states.find(state => state.id === 'closed')?.html ?? ''));
	const [button, panel] = closed('body').children().toArray() as Element[];
	const said = (root: cheerio.CheerioAPI, node: Element) => {
		const copy = root(node).clone();
		copy.find('script,style,template,noscript').remove();
		return copy.text().replace(/\s+/g, ' ').trim();
	};
	if (!button || !panel || !closed(button).is('button[aria-expanded="false"]') || !said(closed, panel)) return [];
	return ($('button[aria-expanded="false"]:not([aria-controls],[aria-haspopup])').toArray() as Element[]).flatMap(node => {
		const trigger = $(node);
		if (trigger.attr('aria-label') !== button.attribs['aria-label'] || said($, node) !== said(closed, button)) return [];
		for (const beside of [trigger.siblings(), trigger.parent().siblings()]) {
			const neighbour = beside.filter((_i, sibling) => (sibling as Element).tagName === panel.tagName && said($, sibling as Element) === said(closed, panel));
			if (neighbour.length) return neighbour.length === 1 ? [{ trigger, neighbour }] : [];
		}
		return [];
	});
}

/** Materialize only classified states and collections with observed membership changes. */
export function wireCapturedComponents(html: string, components: CapturedComponent[] = []): string {
	const $ = cheerio.load(html);
	let wired = false;
	let accordions = false;
	let cards = false;
	let fields = false;
	const tabPanels = new Set<string>();
	let collections = false;
	const carousels: Array<{ selector: string; initial: string; states: Record<string, string>; transitions: CapturedComponent['transitions'] }> = [];
	const disclosures: Array<{ trigger: string; panel: string; initial: string; relabels?: true; container?: CapturedComponent['container']; states: Record<string, { trigger: string; panel: string }>; transitions: CapturedComponent['transitions'] }> = [];
	for (const component of components) {
		if (component.kind === 'collection' && component.collection) {
			const observedControls = observedCollectionControls(component, component.collection);
			if (!observedControls.size) continue;
			const root = $(component.selector).first();
			if (!root.length) continue;
			root.empty();
			// A control that only rewrites the cards in place (a language switch) adds none:
			// keep the members of the initial run and of the controls that changed the list.
			const runs = new Set([component.initial, 'all-pages', ...component.collection.states
				.filter(({ id, trigger }) => trigger && !/-page-\d+$/.test(id) && observedControls.has(trigger.selector)).map(({ id }) => id)]);
			const listed = new Set<string>(), rewritten = new Set<string>();
			for (const { id, members } of component.collection.states) for (const key of members) (runs.has(id.replace(/-page-\d+$/, '')) ? listed : rewritten).add(key);
			for (const member of component.collection.members) {
				if (rewritten.has(member.key) && !listed.has(member.key)) continue;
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
		if (component.fieldReveal) {
			const trigger = $(component.selector).first();
			const parents = trigger.parents();
			const rows = component.fieldReveal.ancestors.map(({ depth, add, remove }) => ({ node: parents.eq(depth - 1), add, remove }));
			const value = ({ add, remove }: { add: string[]; remove: string[] }) => JSON.stringify({ add, remove });
			// The document must still rest as observed, and one element replays one change.
			if (!rows.length || !rows.every(row => row.node.length && !row.node.is('body,html') && row.remove.every(name => row.node.hasClass(name)) && !row.add.some(name => row.node.hasClass(name))
				&& [undefined, value(row)].includes(row.node.attr('data-blocks-engine-capture-field-reveal')))) continue;
			for (const row of rows) row.node.attr('data-blocks-engine-capture-field-reveal', value(row));
			trigger.attr('data-blocks-engine-capture-field-reveal-trigger', '');
			fields = true;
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
		if (component.kind === 'disclosure' && component.status === 'captured' && !component.clipped) {
			// A proven control ships as authored, without `aria-controls`: a consumer
			// reads the relation from the undisplayed trigger. The runtime binds both.
			const control = component.control;
			const local = !control && component.panel && !component.states.some(state => state.evidence);
			const trigger = control ? resolveDisclosureControl($, control) : local ? localDisclosureAddress($, component.selector).filter('button:not([aria-controls])') : $(component.selector).first();
			// Bind the observed neighbour in its existing slot. Fail closed if
			// responsive assembly doesn't leave a unique local pair.
			const neighbour = local ? localDisclosureAddress($, component.panel!).filter((_i, node) => {
				const parent = $(node).parent().get(0);
				return parent === trigger.parent().get(0) || parent === trigger.parent().parent().get(0);
			}) : undefined;
			const pairs = [{ trigger, neighbour }, ...(local ? collapsedCopies($, component).filter(copy => copy.trigger.get(0) !== trigger.get(0)) : [])];
			for (const { trigger, neighbour } of pairs) {
				if (trigger.length !== 1 || trigger.is('details') || trigger.is('[data-blocks-engine-capture-component-disclosure]')) continue;
				let panelId = control ? control.panel : trigger.attr('aria-controls');
				if (neighbour) {
					if (neighbour.length !== 1 || neighbour.get(0) === trigger.get(0) || trigger.parents().toArray().some(parent => parent === neighbour.get(0))) continue;
					panelId = neighbour.attr('id');
					if (!panelId || $('[id]').filter((_i, node) => $(node).attr('id') === panelId).length !== 1) {
						let index = disclosures.length;
						do { panelId = `disclosure-panel-${index++}`; } while ($(`#${panelId}`).length);
					}
				}
				if (!panelId) continue;
				const states: Record<string, { trigger: string; panel: string }> = {};
				const labels: Record<string, string> = {};
				for (const state of component.states) {
					const parsed = cheerio.load(safeStateHtml(state.html));
					const panel = neighbour ? parsed('body').children().eq(1) : parsed('[id]').filter((_i, node) => parsed(node).attr('id') === panelId).first();
					const observed = neighbour ? parsed('body').children().first() : parsed('[aria-controls]').filter((_i, node) => parsed(node).attr('aria-controls') === panelId).first();
					if (!panel.length || !observed.length) continue;
					if (neighbour) {
						if (!observed.is('button') || panel.prop('tagName') !== neighbour.prop('tagName')) continue;
						if (state.id === 'closed' && (observed.attr('aria-label') !== trigger.attr('aria-label') || observed.text().trim() !== trigger.text().trim())) continue;
						panel.attr('id', panelId);
						if (state.id === 'closed') panel.attr('hidden', '').attr('style', `${panel.attr('style') ?? ''};display:none!important`);
						observed.attr('aria-controls', panelId).attr('aria-expanded', String(state.id === 'open'));
					}
					states[state.id] = { trigger: observed.toString(), panel: panel.toString() };
					labels[state.id] = withoutCaptureAttributes(observed.html() ?? '');
				}
				if (states.open && states.closed) {
					if (neighbour) {
						neighbour.attr('id', panelId);
						trigger.attr('aria-controls', panelId).attr('aria-expanded', 'false');
					}
					trigger.attr('data-blocks-engine-capture-component-disclosure', String(disclosures.length));
					// The marked trigger toggles by itself; its address in the captured
					// document could match an unrelated element of the assembled one.
					disclosures.push({ trigger: component.selector, panel: panelId, initial: component.initial, ...(neighbour && component.container ? { container: component.container } : {}), ...(labels.open !== labels.closed ? { relabels: true as const } : {}), states, transitions: local ? [] : control ? component.transitions.filter(edge => edge.trigger.selector !== control.selector) : component.transitions });
				}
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
var configs=${config};
configs.forEach(function(config){config.current=config.initial;});
document.addEventListener('click',function(event){
	if(!(event.target instanceof Element))return;
	configs.forEach(function(config,key){
		var trigger=document.querySelector('[data-blocks-engine-capture-component-disclosure="'+key+'"]');
		if(!trigger)return;
		var next;
		if(trigger.contains(event.target)){
			next=trigger.getAttribute('aria-expanded')==='true'?'closed':'open';
		}else{
			var edge=config.transitions.find(function(edge){
				return edge.from===config.current&&edge.trigger.action==='click'&&event.target.closest(edge.trigger.selector);
			});
			if(!edge)return;
			next=edge.to;
		}
		var state=config.states[next];
		if(!state)return;
		var holder=document.createElement('div');
		holder.innerHTML=state.trigger;
		var observed=holder.firstElementChild;
		var left=config.states[next==='open'?'closed':'open'];
		holder=document.createElement('div');
		holder.innerHTML=left?left.trigger:'';
		// What only the state being left sets on the trigger goes with it.
		Array.from(holder.firstElementChild?holder.firstElementChild.attributes:[]).forEach(function(attr){
			if(!observed.hasAttribute(attr.name)&&!/^data-blocks-engine-/.test(attr.name))trigger.removeAttribute(attr.name);
		});
		Array.from(observed.attributes).forEach(function(attr){
			if(attr.name!=='id'&&!/^on/i.test(attr.name))trigger.setAttribute(attr.name,attr.value);
		});
		if(config.relabels)trigger.innerHTML=observed.innerHTML;
		var panel=document.getElementById(config.panel);
		var classes=config.container&&panel&&panel.parentElement&&panel.parentElement.classList;
		if(classes){
			classes.remove.apply(classes,config.container[next==='open'?'remove':'add']);
			classes.add.apply(classes,config.container[next==='open'?'add':'remove']);
		}
		if(panel)panel.outerHTML=state.panel;else trigger.insertAdjacentHTML('afterend',state.panel);
		config.current=next;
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
	if (fields) $('head').append(`<script data-blocks-engine-capture-field-reveal-runtime>${FIELD_REVEAL_RUNTIME}</script>`);
	const clipped = wireClippedDisclosures($, components);
	return clipped || wired || accordions || cards || fields || collections || disclosures.length || carousels.length ? $.html() : html;
}
