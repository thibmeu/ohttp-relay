import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { MediaType } from "ohttp-ts";
import { describe, expect, it } from "vitest";
import { configFromEnv, createApp } from "../src/relay.ts";

const config = {
	gatewayUrl: "https://gateway.example/.well-known/ohttp-gateway",
	maxRequestSize: 1_048_576,
	corsOrigin: "*",
};

describe("configFromEnv", () => {
	it("throws when GATEWAY_URL is missing instead of defaulting", () => {
		expect(() => configFromEnv(() => undefined)).toThrow(/GATEWAY_URL/);
		expect(() =>
			configFromEnv((k) => (k === "GATEWAY_URL" ? "" : undefined)),
		).toThrow(/GATEWAY_URL/);
	});

	it("falls back to the default when MAX_REQUEST_SIZE is malformed", () => {
		// NaN would have failed open: every `bytes > NaN` comparison is false.
		const cfg = configFromEnv((k) =>
			k === "GATEWAY_URL" ? "https://gateway.example/ohttp" : "not-a-number",
		);
		expect(cfg.maxRequestSize).toBe(1_048_576);
	});

	it("uses the provided GATEWAY_URL and falls back for optional settings", () => {
		const cfg = configFromEnv((k) =>
			k === "GATEWAY_URL" ? "https://gateway.example/ohttp" : undefined,
		);
		expect(cfg.gatewayUrl).toBe("https://gateway.example/ohttp");
		expect(cfg.maxRequestSize).toBe(1_048_576);
		expect(cfg.corsOrigin).toBe("*");
	});
});

describe("relay", () => {
	it.each(["GET", "HEAD"])("requests gateway keys with %s", async (method) => {
		let seen: Headers | undefined;
		const app = createApp({
			...config,
			fetcher: async (input, init) => {
				expect(String(input)).toBe(config.gatewayUrl);
				expect(init?.method).toBe(method);
				seen = new Headers(init?.headers);
				return new Response(method === "GET" ? "keys" : null, {
					headers: { "Content-Type": MediaType.KEYS },
				});
			},
		});
		const res = await app.fetch(
			new Request("https://relay/ohttp", {
				method,
				headers: {
					Accept: "application/client-unique",
					"Content-Type": "application/client-unique",
					Incremental: "?1",
					Cookie: "session=secret",
					Authorization: "Bearer token",
				},
			}),
		);
		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toBe(MediaType.KEYS);
		expect(await res.text()).toBe(method === "GET" ? "keys" : "");
		expect(seen?.get("Accept")).toBe(MediaType.KEYS);
		expect(seen?.get("Content-Type")).toBeNull();
		expect(seen?.get("Incremental")).toBeNull();
		expect(seen?.get("Cookie")).toBeNull();
		expect(seen?.get("Authorization")).toBeNull();
	});

	it("serves a health check without forwarding", async () => {
		let forwarded = false;
		const app = createApp({
			...config,
			fetcher: async () => {
				forwarded = true;
				return new Response();
			},
		});
		const res = await app.fetch(new Request("https://relay/health"));
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("OK");
		expect(forwarded).toBe(false);
	});

	it("rejects a POST with an unknown content-type with 415", async () => {
		const app = createApp(config);
		const res = await app.fetch(
			new Request("https://relay/ohttp", {
				method: "POST",
				headers: { "Content-Type": "text/plain" },
				body: "x",
			}),
		);
		expect(res.status).toBe(415);
	});

	it("rejects a body over the size limit with 413", async () => {
		const app = createApp({ ...config, maxRequestSize: 16 });
		const res = await app.fetch(
			new Request("https://relay/ohttp", {
				method: "POST",
				headers: {
					"Content-Type": MediaType.REQUEST,
					"Content-Length": "1024",
				},
				body: "x".repeat(1024),
			}),
		);
		expect(res.status).toBe(413);
	});

	// Real fetch against a real server: the default redirect: "follow" would
	// quietly land on /elsewhere and return its 200.
	it("does not follow a gateway redirect and answers 502", async () => {
		let followed = false;
		const gateway = createServer((req, res) => {
			req.resume();
			if (req.url === "/elsewhere") followed = true;
			res.writeHead(req.url === "/elsewhere" ? 200 : 307, {
				Location: "/elsewhere",
			});
			res.end("gateway-body");
		});
		await new Promise<void>((ok) => gateway.listen(0, "127.0.0.1", ok));
		const { port } = gateway.address() as AddressInfo;
		try {
			const app = createApp({
				...config,
				gatewayUrl: `http://127.0.0.1:${port}/ohttp`,
			});
			const res = await app.fetch(
				new Request("https://relay/ohttp", {
					method: "POST",
					headers: { "Content-Type": MediaType.REQUEST },
					body: "x",
				}),
			);
			expect(followed).toBe(false);
			expect(res.status).toBe(502);
			expect(res.headers.get("Location")).toBeNull();
			expect(res.headers.get("Content-Type")).toBe("application/json");
			expect(await res.text()).not.toContain("gateway-body");
		} finally {
			gateway.close();
		}
	});

	it("strips identifying headers before forwarding to the gateway", async () => {
		let seen: Headers | undefined;
		let seenUrl: string | undefined;
		const app = createApp({
			...config,
			fetcher: async (input, init) => {
				seenUrl = String(input);
				seen = new Headers(init?.headers);
				return new Response("ok", { status: 200 });
			},
		});

		const res = await app.fetch(
			new Request("https://relay/ohttp", {
				method: "POST",
				headers: {
					"Content-Type": MediaType.REQUEST,
					Cookie: "session=secret",
					Authorization: "Bearer token",
					"User-Agent": "spy/1.0",
					"X-Forwarded-For": "203.0.113.7",
				},
				body: "encrypted",
			}),
		);

		expect(res.status).toBe(200);
		expect(seenUrl).toBe(config.gatewayUrl);
		// Only the OHTTP content-type survives; nothing that identifies the client.
		expect(seen?.get("Content-Type")).toBe(MediaType.REQUEST);
		expect(seen?.get("Cookie")).toBeNull();
		expect(seen?.get("Authorization")).toBeNull();
		expect(seen?.get("User-Agent")).toBeNull();
		expect(seen?.get("X-Forwarded-For")).toBeNull();
	});

	it("cuts off a streamed body with no content-length at the limit", async () => {
		let forwarded = 0;
		const app = createApp({
			...config,
			maxRequestSize: 16,
			fetcher: async (_url, init) => {
				// Drain like a gateway would, so the limit fires mid-stream.
				const body = (init as RequestInit).body as ReadableStream<Uint8Array>;
				for await (const chunk of body as unknown as AsyncIterable<Uint8Array>)
					forwarded += chunk.byteLength;
				return new Response("ok");
			},
		});
		const res = await app.fetch(
			new Request("https://relay/", {
				method: "POST",
				headers: { "Content-Type": MediaType.CHUNKED_REQUEST },
				body: new Uint8Array(1024),
			}),
		);
		expect(res.status).toBe(413);
		expect(forwarded).toBeLessThanOrEqual(16);
	});

	it("keeps the gateway's status text", async () => {
		const app = createApp({
			...config,
			fetcher: async () =>
				new Response("no", { status: 429, statusText: "Slow Down" }),
		});
		const res = await app.fetch(
			new Request("https://relay/", {
				method: "POST",
				headers: { "Content-Type": MediaType.REQUEST },
				body: "x",
			}),
		);
		expect(res.status).toBe(429);
		expect(res.statusText).toBe("Slow Down");
	});

	// undici does not drop these for us: without stripHopByHop a gateway could
	// set a cookie on the very client this relay exists to keep unlinkable.
	it("does not relay the gateway's per-connection headers", async () => {
		const app = createApp({
			...config,
			fetcher: async () =>
				new Response("ok", {
					headers: {
						"Content-Type": MediaType.RESPONSE,
						"Set-Cookie": "gwtrack=1",
						Connection: "close",
						"Proxy-Authenticate": "Basic",
					},
				}),
		});
		const res = await app.fetch(
			new Request("https://relay/", {
				method: "POST",
				headers: { "Content-Type": MediaType.REQUEST },
				body: "x",
			}),
		);
		expect(res.headers.get("content-type")).toBe(MediaType.RESPONSE);
		expect(res.headers.getSetCookie()).toEqual([]);
		for (const hop of ["set-cookie", "connection", "proxy-authenticate"]) {
			expect(res.headers.get(hop), `${hop} must not reach the client`).toBe(
				null,
			);
		}
	});

	it("passes the gateway response body back to the client", async () => {
		const app = createApp({
			...config,
			fetcher: async () =>
				new Response("encapsulated response", {
					status: 200,
					headers: { "Content-Type": MediaType.RESPONSE },
				}),
		});
		const res = await app.fetch(
			new Request("https://relay/ohttp", {
				method: "POST",
				headers: { "Content-Type": MediaType.REQUEST },
				body: "encrypted",
			}),
		);
		expect(res.status).toBe(200);
		expect(await res.text()).toBe("encapsulated response");
	});
});
