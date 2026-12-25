/**
 * Credential names the URL redaction used to miss, and one-time tokens in a
 * path.
 *
 * Names were compared lower-cased only, so `api-key`, `access-key`,
 * `private_key` and `auth_code` kept their values while `apiKey` and
 * `x-api-key` lost them; `pass`, `pin`, `hash`, `magic`, `invite`,
 * `verification_code`, `assertion`, `SAMLResponse` and `oauth_verifier`
 * were not on the list at all. A reset or invitation token in the path
 * (`/reset/<token>`) was kept unless it had a known key prefix. These
 * values reached the reply, the logs and the reports.
 */
import { describe, expect, it } from "vitest";
import { isSensitiveParamName, REDACTED, redactText, redactUrl } from "../src/core/url-redaction.js";

const VALUE = "v4lu3Xq9";

describe("parameter names", () => {
  const missed = [
    "api-key",
    "access-key",
    "private_key",
    "auth_code",
    "pass",
    "hash",
    "magic",
    "invite",
    "verification_code",
    "assertion",
    "SAMLResponse",
    "oauth_verifier",
    "pin",
    "passcode",
    "Private.Key",
  ];

  for (const name of missed) {
    it(`redacts the value of ${name}`, () => {
      expect(isSensitiveParamName(name)).toBe(true);
      const out = redactUrl(`https://example.com/x?${name}=${VALUE}&page=2`);
      expect(out).toBe(`https://example.com/x?${name}=${REDACTED}&page=2`);
    });
  }

  it("redacts these names in page text as well", () => {
    const out = redactText(`GET https://api.example.com/v1?api-key=${VALUE}&auth_code=${VALUE} failed`);
    expect(out).not.toContain(VALUE);
    expect(out).toContain(`api-key=${REDACTED}`);
    expect(out).toContain(`auth_code=${REDACTED}`);
  });

  it("still leaves ordinary names alone", () => {
    for (const name of ["page", "p", "author", "code", "q", "lang", "sort", "passage_id"]) {
      expect(isSensitiveParamName(name), name).toBe(false);
    }
    expect(redactUrl("https://example.com/search?q=shoes&p=2&author=ann")).toBe(
      "https://example.com/search?q=shoes&p=2&author=ann",
    );
  });
});

describe("one-time tokens in the path", () => {
  const token = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b";

  for (const path of ["reset", "password-reset", "verify-email", "confirm", "invite", "magic-link", "unsubscribe", "activate"]) {
    it(`redacts the token after /${path}/`, () => {
      expect(redactUrl(`https://example.com/${path}/${token}`)).toBe(`https://example.com/${path}/${REDACTED}`);
    });
  }

  it("redacts it in a hash route too", () => {
    expect(redactUrl(`https://example.com/#/reset/${token}`)).toBe(`https://example.com/#/reset/${REDACTED}`);
  });

  it("redacts it before the :line:column of a stack frame or console location", () => {
    expect(redactText(`at load (https://example.com/reset/${token}:10:5)`)).toBe(
      `at load (https://example.com/reset/${REDACTED}:10:5)`,
    );
    expect(redactText(`https://example.com/verify-email/${token}:7 Uncaught TypeError`)).toBe(
      `https://example.com/verify-email/${REDACTED}:7 Uncaught TypeError`,
    );
  });

  it("redacts it after a segment in camel case", () => {
    expect(redactUrl(`https://example.com/passwordReset/${token}`)).toBe(
      `https://example.com/passwordReset/${REDACTED}`,
    );
  });

  it("redacts it after a segment where a capitalised word follows an acronym", () => {
    expect(redactUrl(`https://example.com/APIReset/${token}`)).toBe(`https://example.com/APIReset/${REDACTED}`);
    expect(redactUrl(`https://example.com/EMAILVerification/${token}`)).toBe(
      `https://example.com/EMAILVerification/${REDACTED}`,
    );
  });

  it("redacts it after words written together or in mixed case", () => {
    for (const segment of [
      "forgotpassword",
      "emailverification",
      "userinvite",
      "PASSWord",
      "RESet",
      "VERIFication",
      "account-PASSWord",
      "appReset",
      "setupreset",
      "groupReset",
    ]) {
      expect(redactUrl(`https://example.com/${segment}/${token}`)).toBe(`https://example.com/${segment}/${REDACTED}`);
    }
  });

  it("errs towards hiding: a longer word that holds a trigger counts too", () => {
    expect(redactUrl(`https://example.com/unconfirmed-orders/${token}`)).toBe(
      `https://example.com/unconfirmed-orders/${REDACTED}`,
    );
  });

  it("does not take presets for a reset", () => {
    for (const url of [
      `https://example.com/presets/${token}`,
      `https://example.com/my-presets/${token}`,
      `https://example.com/XMLPresets/${token}`,
      `https://example.com/userPresets/${token}`,
      `https://example.com/app_preset/${token}`,
    ]) {
      expect(redactUrl(url)).toBe(url);
    }
  });

  it("leaves the same shape alone after other segments", () => {
    for (const url of [
      `https://github.com/owner/repo/commit/${token}`,
      "https://shop.example.com/orders/2024-000123456789",
      "https://example.com/reset/help",
      "https://example.com/invite/my-first-team-page",
      "https://example.com/confirm/42",
    ]) {
      expect(redactUrl(url)).toBe(url);
    }
  });
});
