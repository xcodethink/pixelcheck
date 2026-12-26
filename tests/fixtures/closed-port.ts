/**
 * A port on this machine that refuses every connection.
 *
 * Taking a free port and closing it again does not give one: between that
 * and the test's own connection, any program that asks for a free port can
 * be given the same one, and the tests of two runs at once ask for many.
 * Ports below 1024 are never given out that way, and this one is assigned
 * to a protocol nobody runs. It is also not on the list of ports a browser
 * refuses to open, so a page can use it.
 */
export const CLOSED_PORT = 2;
