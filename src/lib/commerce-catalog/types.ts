/**
 * `commerce-catalog.json`: one normalised record per product the source sells,
 * written beside `capture-receipt.json`. Static Site Importer's commerce
 * scorecard grades an import against it, so the field names are a published
 * contract (see docs/commerce-catalog.md): never rename one.
 */
import type { COMMERCE_CATALOG_SCHEMA } from '../diagnostics/schemas.js';

export const COMMERCE_CATALOG_FILE = 'commerce-catalog.json';

export type CommercePlatform = 'shopify' | 'woocommerce' | 'bigcommerce' | 'generic';
export type CommerceExtractor = 'json-ld' | 'microdata' | 'shopify-json' | 'woocommerce-store-api' | 'cards';

export interface CommerceVariant {
	name: string | null;
	options: Record< string, string >;
	/** Decimal string, two places, no currency symbol. */
	price: string | null;
	sku: string | null;
	available: boolean | null;
}

export interface CommerceProduct {
	source_url: string;
	name: string;
	slug: string;
	/** Current selling price. */
	price: string | null;
	/** Set only when the product is on sale (equal to `price`). */
	sale_price: string | null;
	/** List price. */
	regular_price: string | null;
	/** ISO 4217 code. */
	currency: string | null;
	sku: string | null;
	images: string[];
	categories: string[];
	variants: CommerceVariant[];
	/** Plain text. */
	description: string | null;
	/** Null when the source does not say. */
	available: boolean | null;
	evidence: { extractor: CommerceExtractor; locator: string };
}

export interface CommerceOmission {
	reason: string;
	detail: string;
}

export interface CommerceCatalog {
	schema: typeof COMMERCE_CATALOG_SCHEMA;
	platform: CommercePlatform;
	extractors_used: CommerceExtractor[];
	/** True only when the catalog was fully enumerated, not sampled from captured pages. */
	complete: boolean;
	product_count: number;
	omissions: CommerceOmission[];
	products: CommerceProduct[];
}

/** The receipt's `commerceCatalog` field; null when no catalog was written. */
export interface CommerceCatalogReceipt {
	path: string;
	platform: CommercePlatform;
	productCount: number;
	complete: boolean;
}
