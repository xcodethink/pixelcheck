/**
 * What `describeError` says in cases that are easy to get wrong: a link that
 * is a file, an API error whose body is not what the service documents, and
 * a failure that names no address.
 */
import { describe, expect, it } from "vitest";

import { describeError } from "../src/core/error-text.js";

const firstLine = (err: unknown, ctx = {}) => describeError(err, ctx).split("\n")[0];

describe("an address that is a file to download", () => {
  const err = new Error("page.goto: Download is starting\nCall log:\n  - navigating to \"https://a.example/x.zip\"");

  it("says that it is not a page, and names it when it is known", () => {
    expect(firstLine(err, { url: "https://a.example/x.zip" })).toBe(
      "https://a.example/x.zip is a file to download, not a page, and PixelCheck saves no files. Open the page that links to it instead.",
    );
    expect(firstLine(err)).toMatch(/^The address is a file to download/);
  });

  it("does not say so because a page shows those words", () => {
    expect(describeError(new Error('page.click: Error: "Download is starting" covers the button'))).not.toMatch(/is a file/);
  });
});

describe("an error with a status that is not the service's documented reply", () => {
  /** As the SDK builds one: the HTTP status and the body it parsed. */
  const api = (error: unknown, message = "500 something") => Object.assign(new Error(message), { status: 500, error });

  it("is passed on as it is, not explained as something it may not be", () => {
    for (const body of [null, "gateway timeout", {}, { type: "error" }, { type: "error", error: "x" }, { type: "error", error: { type: 7 } }, { type: "ok", error: { type: "api_error" } }]) {
      expect(describeError(api(body)), JSON.stringify(body)).toBe("500 something");
    }
  });

  it("is explained when only the kind of error is given", () => {
    expect(firstLine(api({ type: "error", error: { type: "rate_limit_error" } }))).toBe(
      "The Anthropic API rate limit was reached. Wait a minute, then retry.",
    );
  });

  it("is passed on when the kind is new", () => {
    expect(describeError(api({ type: "error", error: { type: "novel_error", message: "?" } }))).toBe("500 something");
  });

  it("does not read a cut-off reply as one", () => {
    expect(describeError(new Error('401 {"type":"error","error":{"type":"authentication_error"}'))).toMatch(/^401 /);
  });
});

it("a failure without an address says so in general words", () => {
  expect(firstLine(new Error("page.goto: net::ERR_NAME_NOT_RESOLVED"))).toMatch(/^Could not open the page: /);
  expect(firstLine(new Error("page.goto: Timeout 5000ms exceeded."))).toMatch(/^Opening the page timed out after 5000 ms/);
});
