/**
 * Unit tests run without DNS.
 *
 * The MCP page tools check a URL's host by resolving it before anything
 * else runs. A unit test that calls one with `https://example.com` then
 * waited on the machine's resolver: on a CI runner whose DNS was slow, a
 * whole file of such tests hit the 5 s timeout although nothing in them
 * was slow, and a test's result depended on the network.
 *
 * Before each test, every name now fails to resolve, as on a machine with
 * no network. The guard treats a name that does not resolve as allowed
 * and leaves the outcome to the browser, so a test of a public address
 * behaves as before. A test that needs a name to lead somewhere sets its
 * own resolver with `_setResolverForTests`; that replaces this one for
 * the rest of the test.
 *
 * Unit tests only: integration tests run the guard proxy, which connects
 * to the address a name resolves to.
 *
 * For the same reason the machine's own network addresses, which the
 * guard counts as this machine, are set to loopback only: tests use
 * private addresses such as 10.0.0.5 as "another machine", and a test
 * machine on such a network could hold one of them. A test that needs
 * own addresses sets them with `_setOwnAddressesForTests`.
 */
import { beforeEach } from "vitest";

import { _setResolverForTests } from "../src/core/net-guard/judge.js";
import { _setOwnAddressesForTests } from "../src/core/net-guard/own-addresses.js";

beforeEach(() => {
  _setOwnAddressesForTests(["127.0.0.1", "::1"]);
  _setResolverForTests(async (host) => {
    const err = new Error(`getaddrinfo ENOTFOUND ${host} (unit tests do not use DNS)`) as NodeJS.ErrnoException;
    err.code = "ENOTFOUND";
    throw err;
  });
});
