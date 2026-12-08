import { chromium, type Browser } from "playwright";

/**
 * Shared Chromium across jobs. Fresh context per job; restart on crash.
 */
export class BrowserPool {
  private browser: Browser | null = null;
  private launching: Promise<Browser> | null = null;

  async get(): Promise<Browser> {
    if (this.browser?.isConnected()) return this.browser;
    if (this.launching) return this.launching;

    this.launching = (async () => {
      try {
        if (this.browser) {
          try {
            await this.browser.close();
          } catch {
            // ignore
          }
          this.browser = null;
        }
        const browser = await chromium.launch({
          headless: true,
          args: ["--disable-dev-shm-usage", "--no-sandbox"],
        });
        browser.on("disconnected", () => {
          if (this.browser === browser) this.browser = null;
        });
        this.browser = browser;
        return browser;
      } finally {
        this.launching = null;
      }
    })();

    return this.launching;
  }

  async close(): Promise<void> {
    const b = this.browser;
    this.browser = null;
    if (b) {
      try {
        await b.close();
      } catch {
        // ignore
      }
    }
  }
}
