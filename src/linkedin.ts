import { chromium, Browser, BrowserContext, ElementHandle, Locator, Page } from 'playwright';
import fs from 'fs';
import path from 'path';
import { windowOptions } from './browserWindow';

const CLOUDFLARE_FIX = 'Run the bot once with HEADLESS=false and tick "Verify you are human".';
const SIGN_IN_FIX = 'Run the bot once with HEADLESS=false and sign in.';
const MAX_ERROR_SCREENSHOTS = 50;

// LinkedIn serves the bot's profile one of two company Posts page layouts and
// switches between them from one run to the next (Dec 2026), so each page load
// finds out which one it got and reads posts and like state through it.
interface Layout {
  name: string;
  // A post, matched from the document; ads never match.
  post: string;
  // The post's Like button, matched inside the post.
  likeButton: string;
  isLiked(button: ElementHandle): Promise<boolean>;
  // The "Recent" choice in the open "Sort by" menu.
  recentOption(page: Page): Locator;
}

// Layout first seen in Dec 2026. The post list is a role="list" element whose
// data-testid starts with "organizationFeed"; each direct child is a post or an
// ad, and only posts have a reaction button. That button reads "Reaction button
// state: no reaction" until the viewer reacts, then names the reaction
// ("Reaction button state: Like"). It has no aria-pressed, and posts carry no id.
const FEED_LAYOUT_BUTTON = 'button[aria-label^="Reaction button state"]';
const FEED_LAYOUT: Layout = {
  name: 'organizationFeed list',
  post: `[data-testid^="organizationFeed"] > div:has(${FEED_LAYOUT_BUTTON})`,
  likeButton: FEED_LAYOUT_BUTTON,
  async isLiked(button) {
    const label = await button.getAttribute('aria-label');
    return !!label && label.startsWith('Reaction button state') && !/no reaction\s*$/i.test(label);
  },
  recentOption: (page) => page.getByRole('menuitem', { name: /^Recent$/ }).first(),
};

// The older layout, served again from Dec 19 2026. Each post is a div whose
// data-urn names an activity. Its Like button is the first button inside it whose
// label holds "Like" ("Unreact Like" once liked), and aria-pressed is "true" once
// liked. The sort menu's choices are plain dropdown items, not menuitems.
const URN_LAYOUT: Layout = {
  name: 'data-urn posts',
  post: 'div[data-urn*="activity"]',
  likeButton: 'button[aria-label*="Like"]',
  async isLiked(button) {
    return await button.getAttribute('aria-pressed') === 'true';
  },
  recentOption: (page) => page.locator('.artdeco-dropdown__item', { hasText: /^\s*Recent\s*$/ }).first(),
};

const LAYOUTS = [FEED_LAYOUT, URN_LAYOUT];

async function isPostLiked(layout: Layout, post: ElementHandle): Promise<boolean> {
  const button = await post.$(layout.likeButton);
  return !!button && layout.isLiked(button);
}

// Logs name a post by its author and first words, since the newer layout has no id.
async function describePost(post: ElementHandle): Promise<string> {
  const text = await post.evaluate((el) => (el as HTMLElement).innerText || '');
  return text.replace(/^\s*Feed post\s*/, '').replace(/\s+/g, ' ').trim().slice(0, 80);
}

export interface PageResult {
  page: string;
  newPostsFound: number;
  successfulLikes: number;
  failedPosts: number;
  status: 'SUCCESS' | 'ERROR' | 'TIMEOUT' | 'PARTIAL';
  errorMessage?: string;
}

export class LinkedInBot {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private email: string;
  private password: string;
  private headless: boolean;
  private userDataDir: string;

  constructor(email: string, password: string, headless: boolean = false, userDataDir?: string) {
    this.email = email;
    this.password = password;
    this.headless = headless;
    this.userDataDir = userDataDir || path.join(process.cwd(), '.browser-data');
  }

  async initialize(): Promise<void> {
    console.log('Launching browser with persistent context...');

    // Launch browser with persistent context to save session
    this.context = await chromium.launchPersistentContext(this.userDataDir, {
      headless: this.headless,
      slowMo: this.headless ? 0 : 100,
      ...windowOptions(this.headless),
    });

    this.browser = this.context.browser()!;

    // Get or create a page
    const pages = this.context.pages();
    this.page = pages.length > 0 ? pages[0] : await this.context.newPage();

    await this.ensureLoggedIn();
  }

  private async ensureLoggedIn(): Promise<void> {
    if (!this.page) throw new Error('Page not initialized');

    console.log('Performing login...');

    try {
      // Probe the feed first: a valid session stays on /feed/, an expired one is
      // redirected away. /login is not used for this check because LinkedIn no
      // longer redirects logged-in sessions from it (it serves a Cloudflare page).
      await this.page.goto('https://www.linkedin.com/feed/', {
        waitUntil: 'domcontentloaded',
        timeout: 60000
      });

      // Wait for page to load
      await this.page.waitForTimeout(2000);

      // A Cloudflare check keeps the /feed/ URL, so the URL alone can't prove a
      // working session (this is how the bot reported "logged in" while blocked).
      const blocked = await this.detectBlockPage(false);
      if (blocked) {
        const shot = await this.saveErrorScreenshot('feed');
        throw new Error(`${blocked}${shot ? ` Screenshot: ${shot}` : ''}`);
      }

      if (this.page.url().includes('/feed/')) {
        console.log('Already logged in (session restored)');
        return;
      }

      await this.page.goto('https://www.linkedin.com/login', {
        waitUntil: 'domcontentloaded',
        timeout: 60000
      });
      await this.page.waitForTimeout(2000);

      const title = await this.page.title();
      if (title.includes('Cloudflare') || title.includes('Attention Required')) {
        throw new Error('LinkedIn login page blocked by Cloudflare. Log in once with HEADLESS=false to refresh the session.');
      }

      // Fill in credentials
      console.log('Filling in credentials...');
      await this.page.fill('#username', this.email);
      await this.page.fill('#password', this.password);
      await this.page.click('button[type="submit"]');

      // Wait for navigation to complete
      await this.page.waitForLoadState('domcontentloaded');
      await this.page.waitForTimeout(3000);

      // Check if login was successful or needs verification
      const postLoginUrl = this.page.url();
      if (postLoginUrl.includes('/checkpoint/')) {
        console.log('\n⚠️  VERIFICATION REQUIRED ⚠️');
        console.log('Please complete the verification in the browser window.');
        console.log('Waiting for you to complete verification...\n');

        // Wait for user to complete verification (max 5 minutes)
        await this.page.waitForURL('**/feed/**', { timeout: 300000 });
        console.log('✓ Verification completed! Session saved for future runs.');
      } else if (postLoginUrl.includes('/login')) {
        throw new Error('Login failed. Please check credentials.');
      } else if (postLoginUrl.includes('/feed/')) {
        console.log('Successfully logged in to LinkedIn');
      } else {
        console.log('Login completed, navigated to:', postLoginUrl);
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes('Timeout')) {
        console.log('⚠️  Page load timeout - checking current status...');
        const url = this.page.url();
        if (url.includes('/feed/')) {
          console.log('Already logged in (session restored)');
          return;
        }
      }
      throw error;
    }
  }

  async checkPageForNewPosts(pageUrl: string): Promise<PageResult> {
    const result: PageResult = {
      page: pageUrl,
      newPostsFound: 0,
      successfulLikes: 0,
      failedPosts: 0,
      status: 'SUCCESS'
    };

    try {
      if (!this.page) throw new Error('Page not initialized');

      console.log(`\nChecking page: ${pageUrl}`);

      try {
        await this.page.goto(pageUrl, {
          waitUntil: 'domcontentloaded',
          timeout: 60000
        });
      } catch (error) {
        result.status = 'TIMEOUT';
        result.errorMessage = `Page load timeout: ${error instanceof Error ? error.message : 'Unknown error'}`;
        return result;
      }

      // Wait for posts to load
      await this.page.waitForTimeout(3000);

      const blocked = await this.detectBlockPage();
      if (blocked) {
        const shot = await this.saveErrorScreenshot(pageUrl);
        result.status = 'ERROR';
        result.errorMessage = `${blocked}${shot ? ` Screenshot: ${shot}` : ''}`;
        console.error(`✗ ${result.errorMessage}`);
        return result;
      }

      // The monitored pages always have posts, so none in either layout means the
      // page didn't render its feed (blocked, signed out, or a third layout).
      const layout = await this.detectLayout();
      let allPosts: ElementHandle[] = [];
      if (layout) {
        console.log(`Page layout: ${layout.name}`);
        await this.sortByRecent(layout);
        // Load posts until the first one already liked, the boundary of new posts.
        await this.loadPostsUntilLiked(layout);
        allPosts = await this.page.$$(layout.post);
      }
      console.log(`Found ${allPosts.length} total posts on the page`);

      if (!layout || allPosts.length === 0) {
        const shot = await this.saveErrorScreenshot(pageUrl);
        result.status = 'ERROR';
        result.errorMessage = `No posts found on the page (title: "${await this.page.title()}"); ` +
          `LinkedIn blocked the page or changed its layout.${shot ? ` Screenshot: ${shot}` : ''}`;
        console.error(`✗ ${result.errorMessage}`);
        return result;
      }

      // The boundary is a position, since the newer layout gives posts no id:
      // everything above the first liked post is new (newest first).
      let firstReactedIndex = -1;
      for (let i = 0; i < allPosts.length; i++) {
        if (await isPostLiked(layout, allPosts[i])) {
          firstReactedIndex = i;
          break;
        }
      }
      if (firstReactedIndex === -1) {
        console.log('No liked posts found, will process all posts');
      } else {
        console.log(`Last liked post is at index ${firstReactedIndex}: ${await describePost(allPosts[firstReactedIndex])}`);
      }

      const postsToProcess = firstReactedIndex === -1
        ? allPosts
        : allPosts.slice(0, firstReactedIndex);

      result.newPostsFound = postsToProcess.length;
      console.log(`Will process ${postsToProcess.length} new posts`);

      for (const post of postsToProcess) {
        try {
          console.log(`Processing post: ${await describePost(post)}`);

          // Scroll the post into view
          await post.scrollIntoViewIfNeeded();
          await this.page.waitForTimeout(500);

          // Like the post (it will check if already liked and skip if needed)
          const liked = await this.likePost(layout, post);

          if (liked) {
            result.successfulLikes++;
          } else {
            result.failedPosts++;
          }

          // Add delay between actions to avoid rate limiting
          await this.page.waitForTimeout(2000);
        } catch (error) {
          console.error('Error processing post:', error);
          result.failedPosts++;
        }
      }

      // Determine final status
      if (result.failedPosts > 0 && result.successfulLikes === 0) {
        result.status = 'ERROR';
      } else if (result.failedPosts > 0) {
        result.status = 'PARTIAL';
      }

      // Log summary
      console.log('\n=== SUMMARY ===');
      console.log(`✓ Process completed: ${result.status}`);
      console.log(`New posts found: ${result.newPostsFound}`);
      console.log(`Successfully liked: ${result.successfulLikes}`);
      console.log(`Failed/Skipped: ${result.failedPosts}`);
      console.log(`Page: ${pageUrl}`);
      console.log('===============\n');

      return result;
    } catch (error) {
      result.status = 'ERROR';
      result.errorMessage = error instanceof Error ? error.message : 'Unknown error';
      console.error('Error checking page:', error);
      return result;
    }
  }

  private async likePost(layout: Layout, postElement: ElementHandle): Promise<boolean> {
    try {
      const likeButton = await postElement.$(layout.likeButton);

      if (!likeButton) {
        console.log('❌ Like button not found');
        return false;
      }

      if (await layout.isLiked(likeButton)) {
        console.log('⚠️  Post already liked');
        return false;
      }

      await likeButton.click();
      await this.page?.waitForTimeout(1000);

      // The button is the only record of the like, so a click that didn't take
      // must not be counted as one.
      if (!await layout.isLiked(likeButton)) {
        console.log(`❌ Clicked Like but the button still reads "${await likeButton.getAttribute('aria-label')}"`);
        return false;
      }
      console.log('✓ Liked post');
      return true;
    } catch (error) {
      console.error('❌ Error liking post:', error);
      return false;
    }
  }

  // Waits for the first post of either layout; null when neither appears.
  private async detectLayout(): Promise<Layout | null> {
    if (!this.page) return null;
    try {
      await this.page.waitForSelector(LAYOUTS.map((l) => l.post).join(', '), { timeout: 15000 });
    } catch {
      return null;
    }
    for (const layout of LAYOUTS) {
      if (await this.page.$(layout.post)) return layout;
    }
    return null;
  }

  private async loadPostsUntilLiked(layout: Layout): Promise<void> {
    if (!this.page) return;

    try {
      console.log('Scrolling to find last liked post...');

      let previousPostCount = 0;
      let lastScrollMoved = true;
      let scrollAttempts = 0;
      const maxScrollAttempts = 50;

      while (scrollAttempts < maxScrollAttempts) {
        const posts = await this.page.$$(layout.post);
        const currentPostCount = posts.length;

        console.log(`Checking ${currentPostCount} posts... (scroll attempt ${scrollAttempts + 1})`);

        for (let i = 0; i < posts.length; i++) {
          if (await isPostLiked(layout, posts[i])) {
            console.log(`✓ Found liked post at index ${i}`);
            return;
          }
        }

        // A batch of posts spans several scrolls, so an unchanged count only
        // means the end once the scroll area can't move any further.
        if (currentPostCount === previousPostCount && !lastScrollMoved) {
          console.log(`No new posts loaded after scrolling to the bottom (still at ${currentPostCount} posts)`);
          console.log('⚠️  Reached end of available posts, no liked posts found');
          return;
        }

        previousPostCount = currentPostCount;

        lastScrollMoved = await this.scrollFeed(layout, 1500);
        await this.page.waitForTimeout(3000); // let the next posts load
        scrollAttempts++;
      }

      console.log('⚠️  Reached maximum scroll attempts, no liked posts found');
    } catch (error) {
      console.error('Error finding last liked post:', error);
    }
  }

  // The newer layout scrolls inside its own container, where window.scrollBy does
  // nothing and no further posts load; the older one scrolls the window. So this
  // scrolls the posts' first scrollable ancestor, else the document.
  // Returns false when the scroll area was already at the bottom.
  private async scrollFeed(layout: Layout, pixels: number): Promise<boolean> {
    if (!this.page) return false;
    return this.page.evaluate(({ postSelector, px }) => {
      let el = document.querySelector(postSelector)?.parentElement || null;
      while (el) {
        const overflow = getComputedStyle(el).overflowY;
        if ((overflow === 'auto' || overflow === 'scroll') && el.scrollHeight > el.clientHeight) break;
        el = el.parentElement;
      }
      const scroller = el || document.scrollingElement || document.documentElement;
      const before = scroller.scrollTop;
      scroller.scrollBy(0, px);
      return scroller.scrollTop !== before;
    }, { postSelector: layout.post, px: pixels });
  }

  // Returns a reason when LinkedIn served a bot check or a sign-in wall instead of
  // the requested page, else null.
  // includeSignIn=false during login, where a redirect to /login is expected and
  // handled by filling in the credentials.
  private async detectBlockPage(includeSignIn: boolean = true): Promise<string | null> {
    if (!this.page) return null;
    try {
      const url = this.page.url();
      if (includeSignIn && /\/(authwall|login|checkpoint|uas\/login)/.test(url)) {
        return `LinkedIn sent the bot to a sign-in page (${url}); the saved session is no longer valid. ${SIGN_IN_FIX}`;
      }
      const title = await this.page.title();
      const challengeFrame = await this.page.$('iframe[src*="challenges.cloudflare.com"]');
      const bodyText = await this.page.evaluate(() => document.body?.innerText?.slice(0, 2000) || '');
      if (
        /just a moment|attention required|cloudflare/i.test(title) ||
        challengeFrame ||
        /performing security verification|verify you are human/i.test(bodyText)
      ) {
        return `LinkedIn is showing a Cloudflare security check ("${title}") instead of the page. ${CLOUDFLARE_FIX}`;
      }
    } catch {
      // page mid-navigation: let the normal flow decide
    }
    return null;
  }

  // Saves what the browser shows for later review; keeps the newest few dozen.
  private async saveErrorScreenshot(label: string): Promise<string | null> {
    if (!this.page) return null;
    try {
      const dir = path.join(process.cwd(), 'error-screenshots');
      fs.mkdirSync(dir, { recursive: true });
      let name = label;
      try {
        name = new URL(label).pathname.split('/').filter(Boolean)[1] || label;
      } catch {
        // label is not a URL
      }
      const stamp = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().replace(/[:T]/g, '-').slice(0, 19);
      const file = path.join(dir, `linkedin-${stamp}-${name.replace(/[^\w.-]/g, '_')}.png`);
      await this.page.screenshot({ path: file });
      const old = fs.readdirSync(dir).filter((f) => f.startsWith('linkedin-')).sort();
      for (const f of old.slice(0, Math.max(0, old.length - MAX_ERROR_SCREENSHOTS))) {
        fs.unlinkSync(path.join(dir, f));
      }
      return file;
    } catch (e) {
      console.log(`(screenshot failed: ${e instanceof Error ? e.message : 'unknown error'})`);
      return null;
    }
  }

  private async sortByRecent(layout: Layout): Promise<void> {
    if (!this.page) return;

    try {
      console.log('Sorting posts by Recent...');

      // The control's text reads "Sort by: Top": a div with role="button" in the
      // newer layout, a <button> in the older one.
      const sortButton = this.page.getByRole('button', { name: /^Sort by/ }).first();

      if (await sortButton.count() === 0) {
        console.log('Sort button not found, posts may already be sorted or page structure changed');
        return;
      }

      if (/Recent/.test(await sortButton.innerText())) {
        console.log('✓ Already sorted by Recent');
        return;
      }

      // A click while the feed is still rendering can open nothing.
      for (let attempt = 0; attempt < 2; attempt++) {
        await sortButton.click();
        await this.page.waitForTimeout(1000);
        if (await sortButton.getAttribute('aria-expanded') === 'true') break;
      }

      // On the first page of one older-layout run the menu had no Recent choice
      // one second after the click, so give it a few more before giving up.
      const recentOption = layout.recentOption(this.page);
      const shown = await recentOption.waitFor({ state: 'visible', timeout: 5000 }).then(() => true, () => false);

      if (!shown) {
        console.log(`Recent option not found in sort menu (menu open: ${await sortButton.getAttribute('aria-expanded')})`);
        await this.page.keyboard.press('Escape');
        return;
      }

      await recentOption.click();
      await this.page.waitForTimeout(3000); // Wait for posts to reload
      console.log(/Recent/.test(await sortButton.innerText())
        ? '✓ Sorted by Recent'
        : 'Clicked Recent but the sort control does not show it');
    } catch (error) {
      console.log('Could not sort by recent (this is optional):', error);
    }
  }

  async close(): Promise<void> {
    if (this.context) {
      await this.context.close();
      console.log('Browser closed');
    }
  }
}
