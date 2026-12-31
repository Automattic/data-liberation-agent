import { describe, expect } from 'vitest';
import { it } from '../../../test/browser.js';
import { applySourceCleanup, cleanupPolicy } from '../../lib/source-cleanup.js';
import { naverBlogAdapter } from './index.js';

// The framed post view of a made-up blog, reduced to the skin's structure.
const postView = `<!doctype html><body>
<div id="head-skin"><div id="body">
	<div id="blog-gnb"><div id="gnb-area" class="gnb"><ul>
		<li class="i3"><a class="link" href="https://blog.naver.com/MyBlog.naver">내 블로그</a></li>
		<li class="i4"><a class="link" href="https://section.blog.naver.com/BlogHome.naver?directoryNo=0&currentPage=1&groupId=0">이웃블로그</a></li>
		<li class="i1 login"><a class="btn_blog_login" href="https://nid.naver.com/nidlogin.login">로그인</a></li>
	</ul></div></div>
	<div id="whole-border"><div id="whole-body">
		<div id="top-area"><div id="blog-title"><h1>샘플 블로그 Sample</h1></div>
			<div id="blog-menu"><a href="/sampleblog">블로그</a> <a href="/sampleblog?categoryNo=4">책 Books</a></div></div>
		<div id="content-area"><div id="post-area">
			<div id="quickPostBanner" class="qk_wrap" style="display:none"><button class="qkb_post">글쓰기</button></div>
			<table class="post-body" id="notice-list"><caption>공지 목록</caption><tr><td><a href="/sampleblog/220000000002">공지 Notice post</a></td></tr></table>
			<div class="post"><div class="se-viewer">
				<div class="blog2_series"><a href="/PostList.naver?blogId=sampleblog&categoryNo=4">책 Books</a></div>
				<div class="pcol1">첫 글 First post</div>
				<div class="blog2_container"><span class="writer"><span class="nick">샘플</span> <span class="se_publishDate">2024. 1. 2. 10:00</span></span></div>
				<div class="blog2_post_function">
					<a class="url _setClipboard" href="https://blog.naver.com/sampleblog/220000000001">URL 복사</a>
					<a class="btn_buddy btn_addbuddy _buddy_popup_btn" href="#">이웃추가</a>
					<div class="overflow_menu"><a class="btn_overflow_menu" href="#">본문 기타 기능</a>
						<div class="lyr_overflow_menu"><a class="naver-splugin share" href="#">공유하기</a><a class="_report" href="#">신고하기</a></div></div>
				</div>
				<div class="se-main-container"><p>본문 Post body text.</p></div>
			</div>
			<div id="post_footer_contents"><div class="wrap_tag">
				<div id="tagList_220000000001"><a class="item" href="/PostListByTagName.naver?blogId=sampleblog&tagName=books">#books</a></div>
				<div style="display:none"><span class="wrap_input_text"><input type="text" class="input_text _tagInputArea" title="태그를 입력하세요."></span>
					<span class="wrap_btn"><a class="btn _cancelTag" href="#">취소</a><a class="btn _saveTag" href="#">확인</a></span></div>
			</div></div>
			<div class="post-btn post_btn2">
				<div class="wrap_postcomment"><div class="area_sympathy"><a class="u_likeit_button" href="#">공감 3</a></div>
					<div class="area_comment"><a class="btn_comment" href="#">댓글 2</a></div></div>
				<div class="wrap_postedit"><div class="naver-splugin"><a class="spi_btn_keep" href="#">Keep 보내기</a></div>
					<div class="area_btn_postedit"><a class="_printPost" href="#">인쇄</a></div></div>
			</div>
			<div id="naverComment_201_220000000001_ct" style="display:none"><a class="btn_write_comment" href="#">댓글쓰기</a></div>
			</div></div>
		</div>
		<div id="left-area"><div id="blog-profile" class="widget"><div class="con">
			<p class="image"><img src="/profile.png" alt=""></p>
			<div id="idMenuDiv" style="display:none"><table><caption>메뉴</caption><tr><td><table><caption>메뉴</caption>
				<tr><td class="_profileValidate">블로그보기</td></tr><tr><td class="_profileValidate">쪽지보내기</td></tr><tr><td class="_profileValidate">이웃맺기</td></tr>
			</table></td></tr></table></div>
			<div class="name"><strong id="nickNameArea">샘플</strong></div>
			<p class="caption">책을 읽고 기록합니다. Notes on books.</p>
			<div class="btn_area"><a class="btn btn_add_nb _addBuddyPop" href="#"><span class="blind">이웃추가</span></a></div>
		</div></div>
		<div id="blog-category" class="widget"><a href="/sampleblog?categoryNo=4">책 Books (3)</a></div></div>
	</div></div>
</div></div>
<div id="floating_bottom" class="floating_bottom"><div class="inner"><a id="spiButton" class="naver-splugin btn_splugin share" href="#">공유하기</a></div></div>
<div id="buddyRecommendLayer" class="pop_buddy_add_lyr" style="display:none"><strong class="tit">이웃으로 추가하시겠어요?</strong>
	<a class="btn_add_buddy _addBuddy" href="#">이웃추가</a></div>
</body>`;

describe.skipIf(process.env.SKIP_BROWSER_TESTS)('Naver Blog account chrome cleanup', () => {
	it('removes Naver account and runtime features while keeping the owner\'s blog', async ({ newPage }) => {
		const page = await newPage();
		try {
			await page.setContent(postView);

			const report = await applySourceCleanup(page, cleanupPolicy(naverBlogAdapter.liberation?.cleanupRules));

			for (const gone of ['#blog-gnb', '#idMenuDiv', '._addBuddyPop', '.btn_area', '#buddyRecommendLayer', '.blog2_post_function', '.post-btn',
				'[id^="naverComment_"]', '._tagInputArea', '.wrap_tag > div[style]', '#quickPostBanner', '#floating_bottom'])
				expect(await page.locator(gone).count(), gone).toBe(0);
			const text = await page.locator('body').innerText();
			for (const kept of ['샘플 블로그 Sample', '책 Books', '공지 Notice post', '첫 글 First post', '2024. 1. 2. 10:00', '본문 Post body text.', '#books', '책을 읽고 기록합니다.', '책 Books (3)'])
				expect(text).toContain(kept);
			expect(await page.locator('#blog-profile img').count()).toBe(1);
			expect(await page.locator('#tagList_220000000001').count()).toBe(1);
			expect(report.records.map(record => record.rule)).toEqual(expect.arrayContaining(['naver-blog-account-bar', 'naver-blog-profile-menu', 'naver-blog-add-neighbour',
				'naver-blog-post-actions', 'naver-blog-reactions', 'naver-blog-share', 'naver-blog-owner-tools']));
			expect(report.failures).toEqual([]);
		} finally { await page.close(); }
	});
});
