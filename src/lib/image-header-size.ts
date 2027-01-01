import { imageSize } from 'image-size';
import { isIntegrityError } from './failure-class.js';

/** Probe optional header metadata without treating a known bad JPEG as a bug. */
export function readImageHeaderSize( bytes: Uint8Array ): { width: number; height: number; orientation?: number } | undefined {
	try {
		return imageSize( bytes );
	} catch ( error ) {
		// image-size reports these data errors as TypeErrors, which the capture
		// boundary would otherwise classify as programmer errors.
		if ( error instanceof TypeError && ( error.message === 'Corrupt JPG, exceeded buffer limits' ||
			error.message === 'Invalid JPG, no size found' ) ) return undefined;
		if ( isIntegrityError( error ) ) throw error; // failure-class: integrity
		return undefined;
	}
}
