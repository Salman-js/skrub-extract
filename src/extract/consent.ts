import type { Page } from "playwright";

/** Common CMP root / accept selectors — best-effort, short budget. */
const CMP_SELECTORS = [
  "#onetrust-accept-btn-handler",
  "#onetrust-banner-sdk .onetrust-close-btn-handler",
  "#CybotCookiebotDialogBodyLevelButtonLevelOptinAllowAll",
  "#CybotCookiebotDialogBodyButtonAccept",
  "#didomi-notice-agree-button",
  ".didomi-continue-without-agreeing",
  "#qc-cmp2-ui button[mode='primary']",
  ".qc-cmp2-summary-buttons button[mode='primary']",
  "#truste-consent-button",
  ".trustarc-agree-btn",
  "#usercentrics-root [data-testid='uc-accept-all-button']",
  "button#accept-cookies",
  "button[aria-label*='Accept' i]",
  "button[aria-label*='Agree' i]",
];

const ACCEPT_TEXT =
  /^(accept( all)?|agree( and (?:proceed|continue))?|allow( all)?|got it|i agree|ok(ay)?|consent)$/i;

/**
 * Dismiss cookie / consent banners when present. Never throws; capped budget.
 */
export async function dismissConsentBanners(
  page: Page,
  budgetMs = 2500,
): Promise<void> {
  const deadline = Date.now() + budgetMs;
  try {
    for (const sel of CMP_SELECTORS) {
      if (Date.now() > deadline) return;
      const loc = page.locator(sel).first();
      try {
        if ((await loc.count()) === 0) continue;
        if (!(await loc.isVisible().catch(() => false))) continue;
        await loc.click({ timeout: 800 });
        await page.waitForTimeout(150);
        return;
      } catch {
        // try next
      }
    }

    // Text-based accept buttons in the first viewport.
    if (Date.now() > deadline) return;
    await page.evaluate((patternSource) => {
      const re = new RegExp(patternSource, "i");
      const buttons = Array.from(
        document.querySelectorAll("button, [role='button'], a"),
      );
      for (const el of buttons) {
        const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
        if (!text || text.length > 40) continue;
        if (!re.test(text)) continue;
        const rect = el.getBoundingClientRect();
        if (rect.bottom < 0 || rect.top > window.innerHeight) continue;
        if (rect.width < 2 || rect.height < 2) continue;
        (el as HTMLElement).click();
        return;
      }
    }, ACCEPT_TEXT.source);
  } catch {
    // Best-effort.
  }
}
