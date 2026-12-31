import { readDocument } from './parsed-documents.js';
import { NODE_ID_ATTRIBUTE } from './screenshot/box-tree.js';
import type { DeviceReconciliationEvidence } from './device-reconciliation.js';
import type { CapturedComponent } from './screenshot/component-states.js';

export interface ReconciledDisclosureAddress {
	profile: string;
	selector: string;
	panel: string;
	wiredSelector: string;
	wiredPanel: string;
}

function isLocalDisclosure( component: CapturedComponent ): boolean {
	return component.kind === 'disclosure' && component.status === 'captured' && !component.control && !component.clipped && !component.accordion && !component.states.some( state => state.evidence );
}

/** Recover the addresses of a captured pair carried into a device-only island. */
export function reconciledDisclosureAddresses( html: string, documents: Readonly<Record<string, string>>, evidence: DeviceReconciliationEvidence | undefined, components: readonly CapturedComponent[] ): ReconciledDisclosureAddress[] {
	const addresses: ReconciledDisclosureAddress[] = [];
	for ( const component of components ) {
		const { viewport, selector, panel } = component;
		if ( !isLocalDisclosure( component ) || !panel || !viewport?.id ) continue;
		const profile = viewport.id;
		if ( !/^[\w-]+$/.test( profile ) || evidence?.devices[ profile ]?.outcome !== 'collapsed-identity-subset' || !documents[ profile ] ) continue;
		const source = readDocument( documents[ profile ] );
		const assembled = readDocument( html );
		const island = `[data-blocks-engine-capture-device-only="${ profile }"]`;
		const addressOf = ( capturedSelector: string ): string | undefined => {
			let nodes;
			try { nodes = source( capturedSelector ); } catch { return undefined; }
			const id = nodes.attr( NODE_ID_ATTRIBUTE );
			if ( nodes.length !== 1 || !id || !/^n\d+$/.test( id ) || source( `[${ NODE_ID_ATTRIBUTE }="${ id }"]` ).length !== 1 ) return undefined;
			const node = `[${ NODE_ID_ATTRIBUTE }="${ id }"]`;
			// Capture node numbers are local to each device, not to the union.
			const scoped = `${ island }${ node }, ${ island } ${ node }`;
			return assembled( scoped ).length === 1 ? scoped : undefined;
		};
		const wiredSelector = addressOf( selector );
		const wiredPanel = addressOf( panel );
		if ( wiredSelector && wiredPanel ) addresses.push( { profile, selector, panel, wiredSelector, wiredPanel } );
	}
	return addresses;
}

/** Use the assembled addresses only for wiring; reports retain capture addresses. */
export function addressReconciledDisclosures( components: CapturedComponent[], addresses: readonly ReconciledDisclosureAddress[] = [] ): CapturedComponent[] {
	if ( !addresses.length ) return components;
	return components.map( component => {
		if ( !isLocalDisclosure( component ) ) return component;
		const address = addresses.find( row => row.profile === component.viewport?.id && row.selector === component.selector && row.panel === component.panel );
		return address ? { ...component, selector: address.wiredSelector, panel: address.wiredPanel } : component;
	} );
}
