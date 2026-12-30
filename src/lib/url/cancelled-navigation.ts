/** Export's record of a cancelling handler it removed; dropped before the page is written. */
export const CANCELLED_LINK_ATTRIBUTE = 'data-blocks-engine-capture-cancelled-link';

/**
 * Whether an inline `onclick` always cancels the link it sits on.
 *
 * Such an anchor takes its visitor nowhere, so its `href` is not evidence of a
 * route. Only a handler made up entirely of cancelling statements qualifies. A
 * handler that calls anything else may navigate by itself (`location.href=…;
 * return false`), and `return confirm(…)` cancels only sometimes: both keep the
 * link. Listeners a script attaches are not visible here and keep it too.
 */
export function cancelsNavigation( onclick: string | null | undefined ): boolean {
	return CANCELLING_HANDLER.test( onclick ?? '' );
}

const CANCELLING_HANDLER = /^\s*(?:javascript:\s*)?(?:event\.(?:preventDefault|stopPropagation)\(\s*\)\s*;\s*)*(?:return\s+false|event\.preventDefault\(\s*\))\s*;?\s*$/;
