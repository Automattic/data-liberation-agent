import type { CleanupRule } from '../../lib/source-cleanup.js';

/** Naver's own account and runtime features, present in every blog skin. They
 * act on the visitor's Naver account or on Naver's services, so a copy can only
 * ship them broken. The owner's title, menu, profile, categories, notices,
 * posts and widgets with content stay. */
export const naverBlogCleanupRules: CleanupRule[] = [
	{ id: 'naver-blog-account-bar', category: 'provider-service', selector: '#blog-gnb', evidence: 'Naver\'s account bar: sign-in, the visitor\'s own blog, neighbour blogs and Naver services.' },
	{ id: 'naver-blog-profile-menu', category: 'provider-service', selector: '#idMenuDiv', evidence: 'The profile pop-up menu (message, gift, café invite, add neighbour) acts on the visitor\'s Naver account.' },
	{ id: 'naver-blog-add-neighbour', category: 'provider-service', selector: '._addBuddyPop,#buddyRecommendLayer', evidence: 'Adding a neighbour needs a Naver account.' },
	// URL copy, add neighbour, share and report beside the post's byline.
	{ id: 'naver-blog-post-actions', category: 'provider-service', selector: '.blog2_post_function', evidence: 'Post actions (copy link, add neighbour, share, report) run on Naver\'s services.' },
	// Reactions and the comment toggle, then sharing and print, under each post.
	{ id: 'naver-blog-reactions', category: 'provider-service', selector: '.wrap_postcomment,.wrap_postedit,[id^="naverComment_"]', evidence: 'Reactions, comments and sharing need a Naver account and Naver\'s comment service.' },
	{ id: 'naver-blog-share', category: 'provider-service', selector: '.naver-splugin', evidence: 'Naver\'s share plugin sends the post to Naver services.' },
	{ id: 'naver-blog-owner-tools', category: 'provider-service', selector: '._tagInputArea,._cancelTag,._saveTag,#quickPostBanner,#quickPostPromotion', evidence: 'Tag editing and quick posting are for the signed-in owner on Naver.' },
];
