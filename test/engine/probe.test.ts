import { afterAll, expect, test } from "bun:test";
import { opens, probe, webOf } from "../../src/running/src/actions.ts";

// The port probe sends one HEAD and nothing else: no GET, no body, no redirect followed.
const servers: { stop(force?: boolean): void }[] = [];
afterAll(() => servers.forEach((s) => s.stop(true)));

/** A local server that logs every request's method and answers with `respond`. */
function fake(respond: (req: Request) => Response) {
  const methods: string[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => (methods.push(req.method), respond(req)) });
  servers.push(server);
  return { listen: { pid: 1, port: server.port!, host: "127.0.0.1" }, methods };
}

test("an HTML server sees one HEAD and no GET", async () => {
  const s = fake(() => new Response("<title>secret</title>", { headers: { "content-type": "text/html; charset=utf-8" } }));
  const p = await probe(s.listen);
  expect(p).toEqual({ url: `http://127.0.0.1:${s.listen.port}/`, status: 200, web: true });
  expect(s.methods).toEqual(["HEAD"]);
});

test("an API answers HEAD with JSON: HTTP, not a page", async () => {
  const s = fake(() => Response.json({ ok: true }));
  const p = await probe(s.listen);
  expect(p?.web).toBe(false);
  expect(opens(p)).toBe(false);
  expect(s.methods).toEqual(["HEAD"]);
});

for (const status of [405, 501])
  test(`HEAD refused (${status}): HTTP with web unknown, never a GET`, async () => {
    const s = fake((req) => (req.method === "HEAD" ? new Response(null, { status, headers: { "content-type": "text/plain" } }) : new Response("<title>x</title>", { headers: { "content-type": "text/html" } })));
    const p = await probe(s.listen);
    expect(p).toEqual({ url: `http://127.0.0.1:${s.listen.port}/`, status, web: undefined });
    expect(opens(p)).toBe(true); // still offered to open
    await Bun.sleep(50);
    expect(s.methods).toEqual(["HEAD"]);
  });

test("no content type: HTTP with web unknown", async () => {
  const s = fake(() => new Response(null, { status: 204 }));
  const p = await probe(s.listen);
  expect(p?.web).toBeUndefined();
  expect(opens(p)).toBe(true);
  expect(s.methods).toEqual(["HEAD"]);
});

test("a redirect isn't followed", async () => {
  const s = fake((req) => (new URL(req.url).pathname === "/" ? new Response(null, { status: 302, headers: { location: "/login", "content-type": "text/plain" } }) : new Response("<title>login</title>", { headers: { "content-type": "text/html" } })));
  const p = await probe(s.listen);
  expect(p).toMatchObject({ status: 302, web: undefined });
  await Bun.sleep(50);
  expect(s.methods).toEqual(["HEAD"]);
});

test("a port that doesn't speak HTTP: null, and it got only the HEAD line", async () => {
  let received = "";
  const tcp = Bun.listen({
    hostname: "127.0.0.1", port: 0,
    socket: { data(sock, d) { received += d.toString(); sock.write("+PONG\r\n"); sock.end(); } },
  });
  servers.push(tcp);
  expect(await probe({ pid: 1, port: tcp.port, host: "127.0.0.1" })).toBeNull();
  expect(received.startsWith("HEAD / HTTP/1.1\r\n")).toBe(true);
  expect(received).not.toContain("GET ");
});

test("a silent port times out to null; a closed port is null", async () => {
  const tcp = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  servers.push(tcp);
  expect(await probe({ pid: 1, port: tcp.port, host: "127.0.0.1" }, 200)).toBeNull();
  const closed = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = closed.port;
  closed.stop(true);
  expect(await probe({ pid: 1, port, host: "127.0.0.1" }, 200)).toBeNull();
});

test("what a HEAD response says", () => {
  expect(webOf(200, "text/html")).toBe(true);
  expect(webOf(404, "text/html")).toBe(true);
  expect(webOf(200, "application/json")).toBe(false);
  expect(webOf(200, null)).toBeUndefined();
  expect(webOf(405, "text/html")).toBeUndefined();
  expect(webOf(501, "text/plain")).toBeUndefined();
  expect(webOf(301, "text/html")).toBeUndefined();
});
