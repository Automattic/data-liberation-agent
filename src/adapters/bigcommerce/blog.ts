import * as cheerio from 'cheerio';
import type { StructuredContentEntry } from '../../platform/types.js';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const clean = (value: string) => value.replace(/\s+/g, ' ').trim();

/** A Stencil blog date, `13th Sep 2022` or `Posted by Ann on 21st Jan 2020`, as its author and `Y-m-d`. */
export function bigcommerceBlogDate(text: string): { published: string; author: string } | undefined {
	const match = /^(?:Posted by (.+?) on )?(\d{1,2})(?:st|nd|rd|th)? ([A-Za-z]{3})[a-z]* (\d{4})$/.exec(clean(text));
	const month = match ? MONTHS.indexOf(match[3]!.toLowerCase()) + 1 : 0;
	if (!match || !month) return undefined;
	const published = `${match[4]}-${String(month).padStart(2, '0')}-${match[2]!.padStart(2, '0')}`;
	// Reject overflowed days such as 31st Feb.
	if (new Date(`${published}T00:00:00Z`).toISOString().slice(0, 10) !== published) return undefined;
	return { published, author: match[1] ?? '' };
}

/** The tag a `/blog/tag/<tag>` URL names; Stencil writes spaces as `+`. */
export function bigcommerceBlogTag(url: string): string | undefined {
	try {
		const match = /^\/blog\/tag\/([^/]+)\/?$/.exec(new URL(url).pathname);
		return match ? clean(decodeURIComponent(match[1]!.replace(/\+/g, ' '))) || undefined : undefined;
	} catch {
		return undefined;
	}
}

/** The source archive URL of a blog tag. */
export function bigcommerceBlogTagUrl(tag: string, url: string): string {
	return new URL(`/blog/tag/${encodeURIComponent(tag).replace(/%20/g, '+')}`, url).href;
}

/** One blog post's server document as a post entry, or undefined when it is not a dated Stencil post. */
export function bigcommerceBlogPost(html: string, url: string): StructuredContentEntry | undefined {
	const $ = cheerio.load(html);
	const article = $('article.blog').first();
	const title = clean(article.find('.blog-title').first().text());
	const date = bigcommerceBlogDate(article.find('.blog-date').first().text());
	const slug = /^\/blog\/([^/]+)\/?$/.exec(new URL(url).pathname)?.[1];
	if (!title || !date || !slug) return undefined;
	const terms = article.find('.tags a[href]').toArray().map(link => bigcommerceBlogTag(new URL($(link).attr('href')!, url).href)).filter((tag): tag is string => !!tag);
	const image = $('meta[property="og:image"]').attr('content')?.trim();
	return {
		permalink: url,
		slug,
		kind: 'post',
		title,
		contentHtml: article.find('.blog-post').first().html()?.trim() ?? '',
		published: date.published,
		updated: date.published,
		author: date.author,
		terms: [...new Set(terms)],
		...(image ? { image } : {}),
	};
}
