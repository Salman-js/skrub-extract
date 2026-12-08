/** Force English so captures are language-stable (reuse key unchanged). */
export const CAPTURE_LOCALE = "en-US";

export const CAPTURE_ACCEPT_LANGUAGE = "en-US,en;q=0.9";

export const CAPTURE_EXTRA_HEADERS: Record<string, string> = {
  "Accept-Language": CAPTURE_ACCEPT_LANGUAGE,
};
