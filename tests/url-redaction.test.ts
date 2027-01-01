import { describe, it, expect } from "vitest";
import {
  redactUrl,
  redactText,
  isSensitiveParamName,
  looksLikeSecretValue,
  SENSITIVE_PARAM_NAMES,
  SENSITIVE_PARAM_PARTS,
} from "../src/core/url-redaction.js";

// Built at runtime so no credential-shaped literal sits in the source.
const JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NSJ9", "c2lnbmF0dXJlLXZhbHVl"].join(".");
const AWS_KEY_ID = "AKIA" + "IOSFODNN7EXAMPLE";
const GH_TOKEN = "ghp" + "_" + "a".repeat(36);
const ANTHROPIC_KEY = "sk-" + "ant-" + "api03-" + "b".repeat(24);

describe("redactUrl", () => {
  it("keeps a URL without credentials byte for byte", () => {
    const urls = [
      "https://example.com/",
      "https://example.com/docs/getting-started?lang=en&page=2#install",
      "https://example.com/search?q=hello+world&sort=new",
      "https://example.com/a%20b/c?x=%E4%BD%A0",
      "http://127.0.0.1:8080/path?country=US&code=VN",
    ];
    for (const u of urls) expect(redactUrl(u)).toBe(u);
  });

  it("redacts every exact sensitive name, case-insensitively, keeping the name", () => {
    for (const name of SENSITIVE_PARAM_NAMES) {
      const upper = name.toUpperCase();
      const out = redactUrl(`https://example.com/p?${upper}=value123&keep=1`);
      expect(out, name).toBe(`https://example.com/p?${upper}=[redacted]&keep=1`);
    }
  });

  it("redacts names that contain a sensitive part", () => {
    const out = redactUrl(
      "https://bucket.s3.amazonaws.com/f.pdf?X-Amz-Credential=AK%2F2026&X-Amz-Signature=abc123&X-Goog-Signature=def&my_reset_token=xyz&user_password_hint=q&csrfmiddleware=t",
    );
    expect(out).toBe(
      "https://bucket.s3.amazonaws.com/f.pdf?X-Amz-Credential=[redacted]&X-Amz-Signature=[redacted]&X-Goog-Signature=[redacted]&my_reset_token=[redacted]&user_password_hint=[redacted]&csrfmiddleware=[redacted]",
    );
  });

  it("leaves names that only look similar alone", () => {
    expect(redactUrl("https://example.com/?author=jane&keyword=shoes&monkey=1")).toBe(
      "https://example.com/?author=jane&keyword=shoes&monkey=1",
    );
  });

  it("removes user and password from the authority", () => {
    expect(redactUrl("https://admin:hunter2@example.com/panel")).toBe("https://example.com/panel");
    expect(redactUrl("https://deploy@example.com/x")).toBe("https://example.com/x");
  });

  it("redacts code only on an OAuth-looking URL", () => {
    expect(redactUrl("https://app.example.com/auth/callback?code=4%2F0Ab")).toBe(
      "https://app.example.com/auth/callback?code=[redacted]",
    );
    expect(redactUrl("https://app.example.com/landing?code=abc&state=xyz")).toBe(
      "https://app.example.com/landing?code=[redacted]&state=[redacted]",
    );
    expect(redactUrl("https://shop.example.com/checkout?code=SUMMER10")).toBe(
      "https://shop.example.com/checkout?code=SUMMER10",
    );
  });

  it("redacts Azure SAS se and sp together with sig", () => {
    expect(
      redactUrl("https://acct.blob.core.windows.net/c/f.txt?sv=2022-11-02&se=2026-12-31&sp=r&sig=abc%3D"),
    ).toBe("https://acct.blob.core.windows.net/c/f.txt?sv=2022-11-02&se=[redacted]&sp=[redacted]&sig=[redacted]");
    // Without sig, se and sp are ordinary parameters.
    expect(redactUrl("https://example.com/?se=1&sp=2")).toBe("https://example.com/?se=1&sp=2");
  });

  it("redacts credential-shaped values whatever the parameter is called", () => {
    const out = redactUrl(
      `https://example.com/cb?x=${JWT}&y=${AWS_KEY_ID}&z=${GH_TOKEN}&w=Bearer%20${JWT}&v=${ANTHROPIC_KEY}&n=42`,
    );
    expect(out).toBe(
      "https://example.com/cb?x=[redacted]&y=[redacted]&z=[redacted]&w=[redacted]&v=[redacted]&n=42",
    );
  });

  it("redacts credential-shaped path segments", () => {
    expect(redactUrl(`https://example.com/reset/${JWT}/confirm`)).toBe(
      "https://example.com/reset/[redacted]/confirm",
    );
  });

  it("redacts parameters in the fragment, as in the OAuth implicit flow", () => {
    expect(
      redactUrl("https://app.example.com/#access_token=abc&token_type=bearer&expires_in=3600&state=s1"),
    ).toBe("https://app.example.com/#access_token=[redacted]&token_type=[redacted]&expires_in=3600&state=[redacted]");
    // A hash route keeps its path; only its parameters are judged.
    expect(redactUrl("https://app.example.com/#/reset?token=abc&step=2")).toBe(
      "https://app.example.com/#/reset?token=[redacted]&step=2",
    );
    // A plain anchor is left alone.
    expect(redactUrl("https://example.com/docs#install")).toBe("https://example.com/docs#install");
    expect(redactUrl(`https://example.com/#${JWT}`)).toBe("https://example.com/#[redacted]");
  });

  it("judges a hash route like a path: credential segments and OAuth routes", () => {
    // The route, not the page path, is where a single-page app's callback lives.
    expect(redactUrl("https://app.example.com/#/callback?code=oauth-code-1")).toBe(
      "https://app.example.com/#/callback?code=[redacted]",
    );
    expect(redactUrl("https://app.example.com/#/auth/oauth/return?code=oauth-code-2&next=%2Fhome")).toBe(
      "https://app.example.com/#/auth/oauth/return?code=[redacted]&next=%2Fhome",
    );
    // A credential-shaped route segment, with or without parameters after it.
    expect(redactUrl(`https://app.example.com/#/reset/${JWT}?lang=en`)).toBe(
      "https://app.example.com/#/reset/[redacted]?lang=en",
    );
    expect(redactUrl(`https://app.example.com/#/reset/${JWT}`)).toBe("https://app.example.com/#/reset/[redacted]");
    // A route with neither keeps its bytes.
    expect(redactUrl("https://app.example.com/#/orders/4412?code=SUMMER")).toBe(
      "https://app.example.com/#/orders/4412?code=SUMMER",
    );
  });

  it("treats the part of a fragment before `?` as a route, with or without a slash", () => {
    expect(redactUrl("https://app.example.com/#login?code=oauth-c&state=s1")).toBe(
      "https://app.example.com/#login?code=[redacted]&state=[redacted]",
    );
    expect(redactUrl("https://app.example.com/#reset?api_key=k-123&lang=en")).toBe(
      "https://app.example.com/#reset?api_key=[redacted]&lang=en",
    );
    expect(redactUrl("https://app.example.com/#!/callback?code=c2")).toBe(
      "https://app.example.com/#!/callback?code=[redacted]",
    );
    expect(redactUrl("https://app.example.com/#?session=abc")).toBe("https://app.example.com/#?session=[redacted]");
    expect(redactUrl("https://app.example.com/#view?sig=abc&se=2026-01-01&sp=r")).toBe(
      "https://app.example.com/#view?sig=[redacted]&se=[redacted]&sp=[redacted]",
    );
    expect(redactUrl("https://example.com/docs#faq?")).toBe("https://example.com/docs#faq?");
  });

  it("never keeps the value of a sensitive parameter, wherever it is placed", () => {
    // Every exact name, in the query, in fragment parameters, and in the
    // parameters of every kind of fragment route.
    const value = "leak-check-value-91";
    const placements = [
      (pair: string) => `https://example.com/page?${pair}&page=2`,
      (pair: string) => `https://example.com/page#${pair}&page=2`,
      (pair: string) => `https://example.com/page#?${pair}`,
      (pair: string) => `https://example.com/page#login?${pair}`,
      (pair: string) => `https://example.com/page#/a/b?page=2&${pair}`,
      (pair: string) => `https://example.com/page#!/a?${pair}`,
      (pair: string) => `myapp://callback#${pair}`,
    ];
    const leaked: string[] = [];
    const names = [...SENSITIVE_PARAM_NAMES, ...SENSITIVE_PARAM_PARTS.map((part) => `app_${part}_v`)];
    for (const name of names) {
      // `code` needs an OAuth context, and `se` / `sp` need `sig` beside them.
      const extra = name === "code" ? "&state=s" : name === "se" || name === "sp" ? "&sig=x" : "";
      for (const place of placements) {
        const url = place(`${name}=${value}${extra}`);
        if (redactUrl(url).includes(value)) leaked.push(url);
      }
    }
    expect(leaked).toEqual([]);
  });

  it("never keeps a credential-shaped value, wherever it is placed", () => {
    const shapes = [JWT, AWS_KEY_ID, GH_TOKEN, ANTHROPIC_KEY];
    const placements = [
      (v: string) => `https://example.com/${v}/next`,
      (v: string) => `https://example.com/page?ref=${v}`,
      (v: string) => `https://example.com/page?${v}`,
      (v: string) => `https://example.com/page#${v}`,
      (v: string) => `https://example.com/page#ref=${v}`,
      (v: string) => `https://example.com/page#/reset/${v}`,
      (v: string) => `https://example.com/page#/reset/${v}?lang=en`,
      (v: string) => `https://example.com/page#login?ref=${v}`,
      (v: string) => `https://example.com/page#${v}?lang=en`,
      (v: string) => `javascript:go('${v}')`,
    ];
    const leaked: string[] = [];
    for (const v of shapes) {
      for (const place of placements) {
        const url = place(v);
        if (redactUrl(url).includes(v)) leaked.push(url);
      }
    }
    expect(leaked).toEqual([]);
  });

  it("redacts a credential that sits where a parameter name would be", () => {
    // No `=`: the whole part is the name.
    expect(redactUrl(`https://example.com/?${AWS_KEY_ID}`)).toBe("https://example.com/?[redacted]");
    expect(redactUrl(`https://example.com/download?${GH_TOKEN}&page=2`)).toBe(
      "https://example.com/download?[redacted]&page=2",
    );
    // Base64 padding: the first `=` is read as the separator, leaving the
    // token as the name and an empty value.
    expect(redactUrl(`https://example.com/#${JWT}=`)).toBe("https://example.com/#[redacted]");
    expect(redactUrl(`https://example.com/?${JWT}==&page=2`)).toBe("https://example.com/?[redacted]&page=2");
    // Ordinary names without a value are untouched.
    expect(redactUrl("https://example.com/?debug&page=")).toBe("https://example.com/?debug&page=");
  });

  it("handles schemes other than http", () => {
    expect(redactUrl("mailto:help@example.com?subject=Hi")).toBe("mailto:help@example.com?subject=Hi");
    expect(redactUrl("javascript:void(0)")).toBe("javascript:void(0)");
    expect(redactUrl(`javascript:send('${GH_TOKEN}')`)).toBe("javascript:send('[redacted]')");
    // An app's OAuth callback and a page with no address of its own.
    expect(redactUrl("myapp://callback#access_token=abc&state=s")).toBe(
      "myapp://callback#access_token=[redacted]&state=[redacted]",
    );
    expect(redactUrl("about:blank#access_token=abc&view=full")).toBe("about:blank#access_token=[redacted]&view=full");
    expect(redactUrl("file:///home/user/report.html?token=abc")).toBe("file:///home/user/report.html?token=[redacted]");
  });

  it("checks a string that is not a URL for credential shapes only", () => {
    expect(redactUrl(`not a url ${GH_TOKEN} here`)).toBe("not a url [redacted] here");
    expect(redactUrl("/relative/path?token=abc")).toBe("/relative/path?token=abc");
  });

  it("keeps parameters without a value and empty values as they were", () => {
    expect(redactUrl("https://example.com/?token&debug=&token=")).toBe("https://example.com/?token&debug=&token=");
  });

  describe("with an address the reader wrote", () => {
    it("keeps the values that are in it, wherever they are, and redacts the others", () => {
      const given = `https://example.com/invite/a1b2c3d4e5f6a7b8c9?key=k%2Fey-1&hash=xy==#sid=s1`;
      expect(redactUrl(given, given)).toBe(given);
      expect(redactUrl("https://example.com/next?key=k%2Fey-1&token=new-one#sid=s1&state=st", given)).toBe(
        "https://example.com/next?key=k%2Fey-1&token=[redacted]#sid=s1&state=[redacted]",
      );
      expect(redactUrl("https://example.com/reset/a1b2c3d4e5f6a7b8c9", given)).toBe("https://example.com/reset/a1b2c3d4e5f6a7b8c9");
      expect(redactUrl("https://example.com/reset/ffffc3d4e5f6a7b8c9", given)).toBe("https://example.com/reset/[redacted]");
      expect(redactUrl(`https://example.com/?view=${JWT}`, `https://example.com/${JWT}`)).toBe(`https://example.com/?view=${JWT}`);
      expect(redactUrl(`https://example.com/?view=${JWT}`, given)).toBe("https://example.com/?view=[redacted]");
    });

    it("does not take a part of a value for the value", () => {
      expect(redactUrl("https://example.com/?token=abc", "https://example.com/?token=abcdef")).toBe("https://example.com/?token=[redacted]");
      expect(redactUrl("https://example.com/?token=abc", "not an address, but it says abc")).toBe("https://example.com/?token=[redacted]");
    });

    it("still removes a name and password before the host", () => {
      const given = "https://me:pw@example.com/";
      expect(redactUrl(given, given)).toBe("https://example.com/");
    });
  });
});

describe("isSensitiveParamName / looksLikeSecretValue", () => {
  it("classifies names", () => {
    expect(isSensitiveParamName("Access_Token")).toBe(true);
    expect(isSensitiveParamName("x-amz-security-token")).toBe(true);
    expect(isSensitiveParamName("page")).toBe(false);
    expect(isSensitiveParamName("code")).toBe(false);
  });

  it("classifies values", () => {
    expect(looksLikeSecretValue(JWT)).toBe(true);
    expect(looksLikeSecretValue(AWS_KEY_ID)).toBe(true);
    expect(looksLikeSecretValue("hello world")).toBe(false);
    expect(looksLikeSecretValue("eyJ")).toBe(false);
  });
});

describe("redactText", () => {
  it("redacts URLs inside free text and leaves the words around them", () => {
    const text = `Open https://example.com/reset?token=abc123&lang=en to reset, or go to https://example.com/help.`;
    expect(redactText(text)).toBe(
      "Open https://example.com/reset?token=[redacted]&lang=en to reset, or go to https://example.com/help.",
    );
  });

  it("removes user:pass@ from a URL in text", () => {
    expect(redactText("proxy is http://admin:hunter2@10.0.0.1:3128 now")).toBe("proxy is http://10.0.0.1:3128 now");
  });

  it.each([
    ["in the password", "see https://me:hunter-two… for more", "see https://[redacted]… for more"],
    ["in a password that starts with digits", "https://me:12345678…", "https://[redacted]…"],
    ["after a sign that could end a sentence", "https://me:hunter!)…", "https://[redacted]…"],
    ["in a password with an IPv6 address before it", "http://[::1]:hunter…", "http://[redacted]…"],
    ["with three dots", "git clone https://me:hunter... failed", "git clone https://[redacted]... failed"],
    ["at the end of a quoted text", '"https://me:hunter…" (cut)', '"https://[redacted]…" (cut)'],
    ["in the host, after the password", "https://me:hunter2@files.exam…", "https://files.exam…"],
    ["in a token in the path", "https://a.example/reset/abcdef1234567890ab…", "https://a.example/reset/[redacted]…"],
    ["in a token in the query", "https://a.example/?token=abc12…", "https://a.example/?token=[redacted]…"],
  ])("redacts an address cut %s", (_where, text, shown) => {
    expect(redactText(text)).toBe(shown);
  });

  it("keeps a cut address that holds no credentials, and a port", () => {
    for (const text of [
      "Connecting to http://localhost:3000…",
      "Connecting to http://localhost:3000...",
      "https://shop.exam…",
      "http://[2001:db8::1]:8080…",
      "http://[2001:db8::1…",
      "https://a.example/a:b…",
      "https://a.example/docs/getting-started…",
      // Not cut: a made-up port in a manual.
      "Open http://localhost:PORT, then sign in.",
    ]) {
      expect(redactText(text)).toBe(text);
    }
  });

  it("redacts credential shapes that are not inside a URL", () => {
    const text = `token ${JWT} key ${AWS_KEY_ID} gh ${GH_TOKEN} anthropic ${ANTHROPIC_KEY}`;
    const out = redactText(text);
    for (const secret of [JWT, AWS_KEY_ID, GH_TOKEN, ANTHROPIC_KEY]) expect(out).not.toContain(secret);
    expect(out).toBe("token [redacted] key [redacted] gh [redacted] anthropic [redacted]");
  });

  it("keeps text without credentials unchanged, including punctuation after a URL", () => {
    const texts = [
      "Welcome back. Your order #4412 ships Tuesday.",
      "See (https://example.com/docs?page=2), then continue.",
      "Email us at help@example.com.",
    ];
    for (const t of texts) expect(redactText(t)).toBe(t);
  });

  it("leaves an address that was redacted before as it is", () => {
    for (const text of ["at https://a.example/?token=[redacted]", "(https://a.example/?token=[redacted]).", "https://a.example/reset/[redacted], then"]) {
      expect(redactText(text)).toBe(text);
    }
  });

  it("never throws on odd input", () => {
    expect(redactText("")).toBe("");
    expect(redactText("https://")).toBe("https://");
    expect(redactText("http://[::1")).toBe("http://[::1");
  });
});

