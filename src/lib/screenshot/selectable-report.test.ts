import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { exportFixture } from '../../../test/export-fixture.js';
import { exportWebsiteCapture } from '../capture-export.js';
import { INTERACTION_STATES_SCHEMA } from '../diagnostics/schemas.js';
import type { CapturedDialogInteraction } from './interaction-capture.js';

it('exports observed shared-region transitions for ordinary buttons as it does for authored tabs', () => {
	const sourceUrl = 'https://example-workshops.test/';
	const capture = exportFixture({ sourceUrl });
	const member = (group: string, index: number, role?: string): CapturedDialogInteraction => {
		const html = `<div id="${group}-results">${index === 0 ? 'All workshops' : 'Woodworking workshop'}</div>`;
		return {
			kind: 'selectable-set', status: 'captured',
			trigger: { selector: `#${group}-${index}`, tag: 'button', role, ariaHaspopup: '', dataBindings: {} },
			set: { selector: `#${group}`, size: 2, index },
			dialog: { selector: `#${group}-results`, tag: 'div', ariaModal: false, html, htmlBytes: html.length, htmlTruncated: false },
		};
	};
	const buttons = [member('topics', 0), member('topics', 1)];
	const tabs = [member('details', 0, 'tab'), member('details', 1, 'tab')];
	const unproven = { kind: 'selectable-set', status: 'no-dialog', trigger: member('actions', 0).trigger, set: { selector: '#actions', size: 2, index: 0 } };
	const markup = (group: string, attrs = '') => `<section><div id="${group}"><button id="${group}-0" ${attrs}>All</button><button id="${group}-1" ${attrs}>Woodworking</button></div><div id="${group}-results">All workshops</div></section>`;
	capture.page('/', `<html><body><main>${markup('details', 'role="tab"')}${markup('topics')}${markup('actions')}</main></body></html>`, { entry: {
		interactions: { schema: INTERACTION_STATES_SCHEMA, sourceUrl, capturedAt: '', viewport: { width: 1440, height: 900 }, states: [...tabs, ...buttons, unproven], initialDialogs: [] },
	} });
	const outputDir = capture.build();
	exportWebsiteCapture({ outputDir, sourceUrl, platform: 'generic', summary: {}, failures: [] });
	const { pages: [{ components }] } = JSON.parse(readFileSync(join(outputDir, 'interaction-states.json'), 'utf8'));
	expect(components.map(({ selector, kind, status, states }: { selector: string; kind: string; status: string; states: Array<{ evidence?: CapturedDialogInteraction }> }) =>
		[selector, kind, status, states.flatMap(({ evidence }) => evidence ? [evidence.trigger.selector] : [])])).toEqual([
		['#details', 'tabs', 'captured', ['#details-0', '#details-1']],
		['#topics', 'tabs', 'captured', ['#topics-0', '#topics-1']],
		['#actions', 'unsupported', 'unsupported', []],
	]);
});
