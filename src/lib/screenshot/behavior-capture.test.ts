import type { RequestListener } from 'node:http';

import { describe, expect } from 'vitest';
import { it as browserTest } from '../../../test/browser.js';
import { installProbeIntrinsics } from '../browser-kit/probe-intrinsics.js';
import { captureSourceBehavior } from './behavior-capture.js';
import { timeDependentTargets } from '../behavior-model.js';
import { learnClockBindings } from '../clock-behavior.js';

describe( 'automatic source behavior evidence', () => {

	let origin: string;
	const handler: RequestListener = ( request, response ) => {
		const variant = request.url?.includes( 'second' );
		const field = variant ? 'renamed-message' : 'editorial';
		const button = variant ? 'different-trigger' : 'replay';
		const text = variant ? 'Other saved copy' : 'Readable text';
		response.setHeader( 'content-type', 'text/html; charset=utf-8' );
		response.end( `<!doctype html><html><body><div id="${ button }">Replay</div><span id="${ field }">${ text }</span><span id="dynamic-stamp"></span><canvas id="drawing" width="400" height="200"></canvas><script>
		document.getElementById('dynamic-stamp').textContent=new Date().toISOString();
		const value=document.getElementById('${ field }'), saved=value.textContent;
		function type(){value.textContent='';let index=0;const timer=setInterval(()=>{value.textContent+=saved[index++];if(index===saved.length)clearInterval(timer)},${ variant ? 12 : 9 });}
		document.getElementById('${ button }').addEventListener('click',type); type();
		window.addEventListener('mousemove',()=>{const c=document.getElementById('drawing').getContext('2d');c.beginPath();${ variant ? 'c.moveTo(10,10);c.lineTo(200,100);c.stroke();' : 'c.arc(30,30,20,0,Math.PI*2);c.fill();' }});
		</script></body></html>` );
	};
 const it = browserTest.extend<{ sourceServer: void }>({ sourceServer: [async ({ serve }, use) => {
  ({ origin } = await serve(handler));
  await use();
 }, { auto: true }] });
	for ( const variant of [ false, true ] ) {
		it( `discovers renamed text/click and a ${ variant ? 'line' : 'circle' } canvas without a recipe`, async ({ newPage }) => {
			const page = await newPage( { viewport: { width: 768, height: 900 } } );
			try {
				const result = await captureSourceBehavior( page, `${ origin }/${ variant ? 'second' : '' }`, { startupMs: 500, replayMs: 500 } );
				const field = variant ? '#renamed-message' : '#editorial';
				const trigger = variant ? '#different-trigger' : '#replay';
				expect( result.status ).toBe( 'observed_untranslated' );
				expect( result.startup.text[ field ].length ).toBeGreaterThan( 3 );
				expect( result.replays.find( row => row.selector === trigger )?.trace.text[ field ].length ).toBeGreaterThan( 3 );
				expect( result.pointer.after[ '#drawing' ] ).not.toBe( result.pointer.before[ '#drawing' ] );
				const operations = result.pointer.trace.canvas[ '#drawing' ].methods;
				expect( operations[ variant ? 'lineTo' : 'arc' ] ).toBeGreaterThan( 0 );
				expect( operations[ variant ? 'arc' : 'lineTo' ] ).toBeUndefined();
			} finally { await page.close(); }
		} );
	}
	it( 'proves time-dependent content under controlled Date without mistaking editorial text for a clock', async ({ newPage }) => {
		const firstPage = await newPage();
		const secondPage = await newPage();
		try {
			const first = await captureSourceBehavior( firstPage, `${ origin }/`, { startupMs: 500, maxClicks: 0, fixedTime: '2031-02-03T04:17:00Z' } );
			const second = await captureSourceBehavior( secondPage, `${ origin }/`, { startupMs: 500, maxClicks: 0, fixedTime: '2032-08-14T19:43:00Z' } );
			expect( timeDependentTargets( first, second ) ).toEqual( [ '#dynamic-stamp' ] );
			const learned = learnClockBindings( first, second );
			expect( learned ).toEqual( { bindings: [ { selector: '#dynamic-stamp', role: 'iso', confidence: 'two_controlled_dates' } ], unsupported: [] } );
		} finally { await firstPage.close(); await secondPage.close(); }
	} );
	it( 'binds every clock field when probes run with the native Date', async ({ serve, newContext }) => {
		const clock = await serve( ( _request, response ) => {
			response.setHeader( 'content-type', 'text/html; charset=utf-8' );
			response.end( `<!doctype html><html lang="en"><body><span id="hh"></span>:<span id="mm"></span> <span id="meridiem"></span> <span id="zone"></span> <span id="day"></span><script>
			const now=new Date(),two=v=>String(v).padStart(2,'0'),set=(id,text)=>{document.getElementById(id).textContent=text};
			const offset=-now.getTimezoneOffset()/60;
			set('hh',two(now.getHours()%12||12));set('mm',two(now.getMinutes()));set('meridiem',now.getHours()<12?'AM':'PM');
			set('zone','(GMT '+(offset>=0?'+':'')+offset+')');
			set('day',now.toLocaleDateString('en-US',{weekday:'long',month:'short',day:'numeric',year:'numeric'}).toUpperCase());
			</script></body></html>` );
		} );
		const observe = async ( timezoneId: string, fixedTime: string ) => {
			const context = await newContext( { timezoneId } );
			await installProbeIntrinsics( context );
			return captureSourceBehavior( await context.newPage(), `${ clock.origin }/`, { startupMs: 500, maxClicks: 0, fixedTime } );
		};
		const [ first, second ] = await Promise.all( [
			observe( 'UTC', '2031-02-03T04:17:00Z' ),
			observe( 'Europe/Berlin', '2032-08-14T19:43:00Z' ),
		] );
		const { bindings, unsupported } = learnClockBindings( first, second );
		expect( unsupported ).toEqual( [] );
		expect( Object.fromEntries( bindings.map( ( { selector, role } ) => [ selector, role ] ) ) ).toEqual( {
			'#hh': 'hour12', '#mm': 'minute', '#meridiem': 'ampm', '#zone': 'gmtOffset', '#day': 'dateUpper',
		} );
	} );
} );
