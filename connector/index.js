/**
 * Host half of dsh-access-connector — M0 skeleton.
 *
 * Deliberately inert: no listener, no route, no credential, no config. The
 * bundle only proves it can be installed, rendered in Plugin Manager, and
 * removed without touching the running GUI.
 *
 * M1 fills this file in, in this order:
 *   1. `ctx.webServer`  — owner-facing routes: pair/start, status, devices, audit
 *   2. `ctx.connection` — independent HTTPS listener, device Peer, shared /api
 *   3. `ctx.credentials`— device token hashes, cookie key, tunnel secrets
 *   4. `ctx.webServer`  — client listener with certificate hot-swap (default off)
 *
 * Every registration belongs inside `apply` and must return its cleanup.
 */
export function apply() {}
