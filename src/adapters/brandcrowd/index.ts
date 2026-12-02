import type { PlatformAdapter } from '../../types.js';
import { defaultAdapter } from '../default/index.js';
import { discoverTenantHandle, tenantHandleRouteScope } from '../tenant-handle.js';
import { markBrandcrowdFooterLandmark } from './footer-landmark.js';

// BrandCrowd's builder serves every customer under one shared host as
// `/<handle>/...`. The host sitemap lists all customers, so discovery reads
// only the tenant homepage. Custom domains are not detected here and keep the
// whole-origin default.
export const brandcrowdAdapter: PlatformAdapter = {
	id: 'brandcrowd',
	detection: {
		hosts: ['brand.site'],
	},
	routeScope: tenantHandleRouteScope,
	discover: (url) => discoverTenantHandle(url),
	liberation: {
		...defaultAdapter.liberation,
		canonicalizeHtml: markBrandcrowdFooterLandmark,
	},
};
