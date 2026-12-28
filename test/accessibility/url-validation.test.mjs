import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import http from "node:http";
import { Duplex } from "node:stream";

import {
  UrlValidationError,
  normalizeTargetUrl,
  probeLocalUrlRedirectBoundary,
  validateLocalUrl,
  validateTargetUrls,
  validateUrlList,
} from "../../scripts/accessibility/url-validate.js";

describe("A11Y-1.5: validateLocalUrl", () => {
  it("A11Y-1.5: accepts http URLs on localhost and 127.0.0.1 and returns normalized URL string", () => {
    assert.equal(
      validateLocalUrl("http://localhost:4173/dashboard?tab=1#/panel"),
      "http://localhost:4173/dashboard?tab=1#/panel",
    );
    assert.equal(
      validateLocalUrl("http://127.0.0.1:3000"),
      "http://127.0.0.1:3000/",
    );
    assert.equal(
      validateLocalUrl("http://localhost:80/home"),
      "http://localhost/home",
    );
    assert.equal(
      validateLocalUrl("HTTP://LOCALHOST:4173/Upper/Path?K=V#Frag"),
      "http://localhost:4173/Upper/Path?K=V#Frag",
    );
  });

  it("A11Y-1.5: rejects non-http protocols (https, file, javascript, data, ws)", () => {
    for (const candidate of [
      "https://localhost:4173/",
      "https://127.0.0.1:4173/",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "data:text/html,<h1>hi</h1>",
      "ws://localhost:4173/",
    ]) {
      assert.throws(
        () => validateLocalUrl(candidate),
        (err) => err instanceof UrlValidationError,
        `expected rejection for ${candidate}`,
      );
    }
  });

  it("A11Y-1.5: rejects embedded credentials in URL authority", () => {
    for (const candidate of [
      "http://user:pass@localhost:4173/",
      "http://user@127.0.0.1:4173/",
      "http://:secret@localhost:4173/",
      "http://@localhost:4173/",
      "http://localhost\\@evil.com/",
    ]) {
      assert.throws(
        () => validateLocalUrl(candidate),
        (err) => err instanceof UrlValidationError,
        `expected rejection for credentials in ${candidate}`,
      );
    }
  });

  it("A11Y-1.5: diagnostics for malformed URL authorities never echo credentials", () => {
    for (const url of ["http://user:private-value@localhost:bad/", "http:user:private-value@localhost/"]) {
      assert.throws(
        () => validateLocalUrl(url),
        (err) => err instanceof UrlValidationError && !err.message.includes("private-value"),
      );
    }
  });

  it("A11Y-1.5: rejects external hosts, IPv6 loopback, non-standard IPv4 notations, and invalid ports", () => {
    for (const candidate of [
      "http://example.com/",
      "http://169.254.169.254/latest/meta-data/",
      "http://[::1]:4173/",
      "http://[::ffff:127.0.0.1]:4173/",
      "http://0.0.0.0:4173/",
      "http://127.0.0.2:4173/",
      "http://localhost.evil.com:4173/",
      "http://sub.localhost:4173/",
      "http://localhost.:4173/",
      "http://127.0.0.1.:4173/",
      "http://0177.0.0.1:4173/",
      "http://0x7f.0.0.1:4173/",
      "http://2130706433:4173/",
      "http://127.1:4173/",
      "http://localhost:0/",
      "http://localhost:65536/",
      "/relative/path",
      "localhost:4173/missing-scheme",
      "",
      "   ",
      "http://localhost:4173/\n",
      " http://localhost:4173/",
      "http://localhost:4173/a http://localhost:4173/b",
      null,
      123,
    ]) {
      assert.throws(
        () => validateLocalUrl(candidate),
        (err) => err instanceof UrlValidationError,
        `expected rejection for ${String(candidate)}`,
      );
    }
  });

  it("A11Y-1.5: enforces optional expectedOrigin and expectedPort boundaries", () => {
    assert.equal(
      validateLocalUrl("http://127.0.0.1:4173/items", {
        expectedOrigin: "http://127.0.0.1:4173",
        expectedPort: 4173,
      }),
      "http://127.0.0.1:4173/items",
    );

    assert.throws(
      () =>
        validateLocalUrl("http://localhost:4173/items", {
          expectedOrigin: "http://127.0.0.1:4173",
        }),
      (err) => err instanceof UrlValidationError,
    );

    assert.throws(
      () =>
        validateLocalUrl("http://127.0.0.1:9999/items", {
          expectedPort: 4173,
        }),
      (err) => err instanceof UrlValidationError,
    );

    assert.throws(
      () =>
        validateLocalUrl("http://127.0.0.1:4173/items", {
          expectedPort: Object.create(null),
        }),
      (err) => err instanceof UrlValidationError && err.code === "ERR_INVALID_PORT",
    );
  });
});

describe("A11Y-1.5: validateUrlList and validateTargetUrls (argv separation and wait_on)", () => {
  it("A11Y-1.5 / A11Y-10.3: reject duplicate normalized scan targets before planning evidence", () => {
    for (const urls of [
      ["http://localhost:4173", "http://localhost:4173/"],
      ["http://localhost/page", "http://LOCALHOST:80/dir/../page"],
      ["http://127.0.0.1:4173/#app", "http://127.0.0.1:4173/#app"],
    ]) {
      assert.throws(() => validateTargetUrls({ urls }), (err) =>
        err instanceof UrlValidationError && err.code === "ERR_DUPLICATE_TARGET");
    }
    const urls = ["http://localhost/view?a", "http://localhost/view?b", "http://localhost/view?b#section"];
    assert.deepEqual(validateTargetUrls({ urls, wait_on: urls[0] }).urls, urls);
  });

  it("A11Y-1.5: parses urls[] and optional wait_on and returns separate normalized URL string arrays (never space-joined)", () => {
    const result = validateTargetUrls({
      urls: [
        "http://localhost:4173",
        "http://localhost:4173/about?view=full#team",
        "http://127.0.0.1:4173/contact",
      ],
      wait_on: "http://127.0.0.1:4173/healthz",
    });

    assert.deepEqual(result.urls, [
      "http://localhost:4173/",
      "http://localhost:4173/about?view=full#team",
      "http://127.0.0.1:4173/contact",
    ]);
    assert.deepEqual(result.urlArgs, [
      "http://localhost:4173/",
      "http://localhost:4173/about?view=full#team",
      "http://127.0.0.1:4173/contact",
    ]);
    assert.equal(typeof result.urlArgs, "object");
    assert.equal(Array.isArray(result.urlArgs), true);
    assert.equal(result.urlArgs.length, 3);
    assert.notStrictEqual(result.urlArgs, result.urls);
    assert.equal(result.waitOn, "http://127.0.0.1:4173/healthz");
    assert.deepEqual(result.waitOnArgs, ["http://127.0.0.1:4173/healthz"]);
  });

  it("A11Y-1.5: accepts omitted wait_on and camelCase waitOn while keeping urls as discrete string arguments", () => {
    const result = validateTargetUrls({
      urls: ["http://localhost:3000/"],
    });
    assert.deepEqual(result.urls, ["http://localhost:3000/"]);
    assert.deepEqual(result.urlArgs, ["http://localhost:3000/"]);
    assert.equal(result.waitOn, null);
    assert.deepEqual(result.waitOnArgs, []);

    const camelResult = validateTargetUrls({
      urls: ["http://localhost:3000/home"],
      waitOn: "http://127.0.0.1:3000/ready",
    });
    assert.deepEqual(camelResult.urls, ["http://localhost:3000/home"]);
    assert.equal(camelResult.waitOn, "http://127.0.0.1:3000/ready");
    assert.deepEqual(camelResult.waitOnArgs, ["http://127.0.0.1:3000/ready"]);
  });

  it("A11Y-1.5: rejects empty, non-array, sparse-hole, or partially invalid urls[] and invalid wait_on", () => {
    assert.throws(
      () => validateUrlList([]),
      (err) => err instanceof UrlValidationError,
    );
    assert.throws(
      () => validateUrlList([, "http://localhost:3000/"]),
      (err) => err instanceof UrlValidationError && err.code === "ERR_INVALID_URL",
    );
    assert.throws(
      () => validateUrlList(new Array(2)),
      (err) => err instanceof UrlValidationError && err.code === "ERR_INVALID_URL",
    );
    assert.throws(
      () => validateUrlList("http://localhost:3000/"),
      (err) => err instanceof UrlValidationError,
    );
    assert.throws(
      () =>
        validateTargetUrls({
          urls: ["http://localhost:3000/", "http://169.254.169.254/latest"],
        }),
      (err) => err instanceof UrlValidationError,
    );
    assert.throws(
      () =>
        validateTargetUrls({
          urls: ["http://localhost:3000/"],
          wait_on: "https://localhost:3000/health",
        }),
      (err) => err instanceof UrlValidationError,
    );
    assert.throws(
      () =>
        validateTargetUrls({
          urls: ["http://localhost:3000/"],
          wait_on: "",
        }),
      (err) => err instanceof UrlValidationError,
    );
    assert.throws(
      () =>
        validateTargetUrls({
          urls: ["http://localhost:3000/"],
          wait_on: "http://localhost:3000/a http://localhost:3000/b",
        }),
      (err) => err instanceof UrlValidationError,
    );
  });
});

describe("A11Y-4.3: normalizeTargetUrl (ephemeral port canonicalization)", () => {
  it("A11Y-4.3: canonicalizes ephemeral loopback container port back to declaredOrigin while preserving path, query, and hash route", () => {
    assert.equal(
      normalizeTargetUrl(
        "http://127.0.0.1:54321/checkout?step=2&coupon=SAVE10#/payment/confirm",
        "http://localhost:4173",
      ),
      "http://localhost:4173/checkout?step=2&coupon=SAVE10#/payment/confirm",
    );

    assert.equal(
      normalizeTargetUrl(
        "http://localhost:59112/#/users/7?tab=security",
        "http://127.0.0.1:3000",
      ),
      "http://127.0.0.1:3000/#/users/7?tab=security",
    );

    assert.equal(
      normalizeTargetUrl("http://127.0.0.1:54321", "http://localhost:80"),
      "http://localhost/",
    );

    assert.equal(
      normalizeTargetUrl("http://localhost/docs?v=2#intro", "http://127.0.0.1:4173"),
      "http://127.0.0.1:4173/docs?v=2#intro",
    );
  });

  it("A11Y-4.3: normalizes without declaredOrigin (undefined or null) and preserves double-slash path without host confusion", () => {
    assert.equal(
      normalizeTargetUrl("http://localhost:80/app?x=1#/home"),
      "http://localhost/app?x=1#/home",
    );

    assert.equal(
      normalizeTargetUrl("http://localhost:4173/app?x=1#/home", null),
      "http://localhost:4173/app?x=1#/home",
    );

    assert.equal(
      normalizeTargetUrl("http://127.0.0.1:54321//evil.com/path?a=1#h", "http://localhost:4173"),
      "http://localhost:4173//evil.com/path?a=1#h",
    );
  });

  it("A11Y-4.3 / A11Y-1.5: rejects blanket scopes, external URLs, or invalid declaredOrigin", () => {
    for (const [url, origin] of [
      ["*", "http://localhost:4173"],
      ["/relative-only", "http://localhost:4173"],
      ["https://example.com/page", "http://localhost:4173"],
      ["http://127.0.0.1:54321/page", "https://localhost:4173"],
      ["http://127.0.0.1:54321/page", "http://example.com"],
      ["http://127.0.0.1:54321/page", ""],
      ["http://127.0.0.1:54321/a http://127.0.0.1:54321/b", "http://localhost:4173"],
    ]) {
      assert.throws(
        () => normalizeTargetUrl(url, origin),
        (err) => err instanceof UrlValidationError,
        `expected rejection for (${url}, ${String(origin)})`,
      );
    }

    assert.throws(
      () => normalizeTargetUrl("http://[::1]:54321/page", "http://localhost:4173"),
      (err) => err instanceof UrlValidationError,
    );
  });
});

/**
 * Attach baseline `net.Socket` methods expected by `node:http` onto an in-memory `Duplex` stream.
 */
function initInMemorySocketMethods(stream) {
  stream.setTimeout = () => stream;
  stream.setNoDelay = () => stream;
  stream.setKeepAlive = () => stream;
  stream.ref = () => stream;
  stream.unref = () => stream;
}

/**
 * Create an in-memory bidirectional stream pair implementing the socket surface used by `node:http`.
 */
function createInMemorySocketPair() {
  let clientSide;
  let serverSide;
  let timeoutId = null;

  const clearTimer = () => {
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
  };

  const makeHalf = (peer, onWrite) =>
    new Duplex({
      read() {},
      write(chunk, _encoding, callback) {
        onWrite?.();
        if (!peer().destroyed) {
          peer().push(chunk);
        }
        callback();
      },
      final(callback) {
        onWrite?.();
        if (!peer().destroyed) {
          peer().push(null);
        }
        callback();
      },
      destroy(err, callback) {
        clearTimer();
        if (!peer().destroyed) {
          peer().destroy();
        }
        callback(err);
      },
    });

  clientSide = makeHalf(() => serverSide);
  serverSide = makeHalf(() => clientSide, clearTimer);

  initInMemorySocketMethods(clientSide);
  initInMemorySocketMethods(serverSide);
  serverSide.remoteAddress = "127.0.0.1";
  clientSide.setTimeout = (ms, listener) => {
    clearTimer();
    if (typeof listener === "function") {
      clientSide.once("timeout", listener);
    }
    if (ms > 0) {
      timeoutId = setTimeout(() => {
        timeoutId = null;
        if (!clientSide.destroyed) {
          clientSide.emit("timeout");
        }
      }, ms);
    }
    return clientSide;
  };

  return [clientSide, serverSide];
}

/**
 * Create an in-process HTTP cluster backed by real `node:http` `http.Server` and `http.request`
 * instances over in-memory `Duplex` sockets so tests exercise genuine `ClientRequest` and
 * `IncomingMessage` semantics without requiring outbound TCP `connect()`.
 */
function createStubHttpCluster() {
  const servers = new Map();
  const unregisteredTargets = [];

  const httpRequest = (options, onResponse) => {
    const authority = `${options.hostname}:${options.port}`;
    const entry = servers.get(authority);
    if (!entry) {
      unregisteredTargets.push(authority);
      const req = new EventEmitter();
      req.destroyed = false;
      req.destroy = (err) => {
        req.destroyed = true;
        if (err) {
          queueMicrotask(() => req.emit("error", err));
        }
        return req;
      };
      req.end = () => {
        queueMicrotask(() => {
          if (!req.destroyed) {
            const err = new Error(`connect ECONNREFUSED ${authority}`);
            err.code = "ECONNREFUSED";
            req.emit("error", err);
          }
        });
        return req;
      };
      return req;
    }

    return http.request(
      {
        ...options,
        agent: entry.agent,
      },
      onResponse,
    );
  };

  const addServer = (handler, host = "127.0.0.1", port = 4173) => {
    const server = http.createServer(handler);
    const agent = new http.Agent({ keepAlive: false });
    agent.createConnection = () => {
      const [clientSide, serverSide] = createInMemorySocketPair();
      queueMicrotask(() => server.emit("connection", serverSide));
      return clientSide;
    };

    const key = `${host}:${port}`;
    servers.set(key, { server, agent });

    return {
      server,
      port,
      origin: `http://${host}:${port}`,
      httpRequest,
      close: async () => {
        servers.delete(key);
        server.closeAllConnections();
        agent.destroy();
      },
    };
  };

  return {
    httpRequest,
    unregisteredTargets,
    addServer,
    closeAll: async () => {
      for (const [key, entry] of servers.entries()) {
        servers.delete(key);
        entry.server.closeAllConnections();
        entry.agent.destroy();
      }
    },
  };
}

/**
 * Start a standalone in-process `node:http` stub server with an injectable `httpRequest` transport.
 */
async function startStubServer(handler, host = "127.0.0.1", port = 4173) {
  const cluster = createStubHttpCluster();
  return cluster.addServer(handler, host, port);
}

describe("A11Y-1.5: probeLocalUrlRedirectBoundary (real ClientRequest/IncomingMessage transport seam)", () => {
  it("A11Y-1.5: returns post-redirect actualUrl and HTTP status for direct 200 and 404/500 responses", async () => {
    const stub = await startStubServer((req, res) => {
      if (req.url?.startsWith("/missing")) {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("not found");
        return;
      }
      if (req.url?.startsWith("/boom")) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end("server error");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/html" });
      res.end("<h1>ok</h1>");
    });

    try {
      const okRes = await probeLocalUrlRedirectBoundary(`${stub.origin}/app?tab=1#/home`, {
        expectedOrigin: stub.origin,
        expectedPort: stub.port,
        httpRequest: stub.httpRequest,
      });
      assert.equal(okRes.actualUrl, `${stub.origin}/app?tab=1#/home`);
      assert.equal(okRes.status, 200);
      assert.equal(okRes.ok, true);
      assert.equal(okRes.redirectCount, 0);

      const errRes = await probeLocalUrlRedirectBoundary(`${stub.origin}/missing`, {
        httpRequest: stub.httpRequest,
      });
      assert.equal(errRes.actualUrl, `${stub.origin}/missing`);
      assert.equal(errRes.status, 404);
      assert.equal(errRes.ok, false);
      assert.equal(errRes.redirectCount, 0);

      const serverErrRes = await probeLocalUrlRedirectBoundary(`${stub.origin}/boom`, {
        httpRequest: stub.httpRequest,
      });
      assert.equal(serverErrRes.actualUrl, `${stub.origin}/boom`);
      assert.equal(serverErrRes.status, 500);
      assert.equal(serverErrRes.ok, false);
      assert.equal(serverErrRes.redirectCount, 0);
    } finally {
      await stub.close();
    }
  });

  it("A11Y-1.5: follows 301/302/303/307/308 same-origin redirects (relative & absolute) for GET and HEAD while preserving post-redirect actualUrl, hash route, and status", async () => {
    const seenMethods = [];
    const stub = await startStubServer((req, res) => {
      seenMethods.push(`${req.method} ${req.url}`);
      if (req.url === "/r301") {
        res.writeHead(301, { Location: "/r302?step=1" });
        res.end();
        return;
      }
      if (req.url === "/r302?step=1") {
        res.writeHead(302, { Location: `${stub.origin}/r303` });
        res.end();
        return;
      }
      if (req.url === "/r303") {
        res.writeHead(303, { Location: "/r307" });
        res.end();
        return;
      }
      if (req.url === "/r307") {
        res.writeHead(307, { Location: "/r308" });
        res.end();
        return;
      }
      if (req.url === "/r308") {
        res.writeHead(308, { Location: `${stub.origin}/final?ready=1#/done` });
        res.end();
        return;
      }
      if (req.url === "/final?ready=1") {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(req.method === "HEAD" ? "" : "<h1>ready</h1>");
        return;
      }
      if (req.url === "/keep-hash") {
        res.writeHead(302, { Location: "/dest" });
        res.end();
        return;
      }
      if (req.url === "/dest") {
        res.writeHead(200);
        res.end("ok");
        return;
      }
      if (req.url === "/not-modified") {
        res.writeHead(304);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const getRes = await probeLocalUrlRedirectBoundary(`${stub.origin}/r301`, {
        expectedOrigin: stub.origin,
        expectedPort: stub.port,
        maxRedirects: 6,
        httpRequest: stub.httpRequest,
      });
      assert.equal(getRes.actualUrl, `${stub.origin}/final?ready=1#/done`);
      assert.equal(getRes.status, 200);
      assert.equal(getRes.ok, true);
      assert.equal(getRes.redirectCount, 5);
      assert.deepEqual(getRes.redirectChain, [
        { from: `${stub.origin}/r301`, to: `${stub.origin}/r302?step=1`, status: 301 },
        { from: `${stub.origin}/r302?step=1`, to: `${stub.origin}/r303`, status: 302 },
        { from: `${stub.origin}/r303`, to: `${stub.origin}/r307`, status: 303 },
        { from: `${stub.origin}/r307`, to: `${stub.origin}/r308`, status: 307 },
        { from: `${stub.origin}/r308`, to: `${stub.origin}/final?ready=1#/done`, status: 308 },
      ]);

      const headRes = await probeLocalUrlRedirectBoundary(`${stub.origin}/r307`, {
        expectedOrigin: stub.origin,
        expectedPort: stub.port,
        method: "head",
        httpRequest: stub.httpRequest,
      });
      assert.equal(headRes.actualUrl, `${stub.origin}/final?ready=1#/done`);
      assert.equal(headRes.status, 200);
      assert.equal(headRes.redirectCount, 2);
      assert.equal(seenMethods.includes("HEAD /r307"), true);
      assert.equal(seenMethods.includes("HEAD /r308"), true);
      assert.equal(seenMethods.includes("HEAD /final?ready=1"), true);

      const hashRes = await probeLocalUrlRedirectBoundary(`${stub.origin}/keep-hash#/client/tab`, {
        httpRequest: stub.httpRequest,
      });
      assert.equal(hashRes.actualUrl, `${stub.origin}/dest#/client/tab`);
      assert.equal(hashRes.status, 200);

      const notModRes = await probeLocalUrlRedirectBoundary(`${stub.origin}/not-modified`, {
        httpRequest: stub.httpRequest,
      });
      assert.equal(notModRes.status, 304);
      assert.equal(notModRes.ok, true);
      assert.equal(notModRes.redirectCount, 0);
    } finally {
      await stub.close();
    }
  });

  it("A11Y-1.5: supports localhost preview origin without cross-host drift", async () => {
    const stub = await startStubServer((req, res) => {
      if (req.url === "/old") {
        res.writeHead(301, { Location: "/new" });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end("ok");
    }, "localhost", 4173);

    try {
      const res = await probeLocalUrlRedirectBoundary(`${stub.origin}/old`, {
        expectedOrigin: stub.origin,
        expectedPort: stub.port,
        httpRequest: stub.httpRequest,
      });
      assert.equal(res.actualUrl, `${stub.origin}/new`);
      assert.equal(res.status, 200);
      assert.equal(res.redirectCount, 1);
    } finally {
      await stub.close();
    }
  });

  it("A11Y-1.5: rejects off-origin, protocol-switch, cross-host, wrong-port, credentialed, whitespace, and missing-Location redirects without following them", async () => {
    const cluster = createStubHttpCluster();
    let firstServerHits = 0;
    let secondServerHits = 0;

    const wrongPortStub = cluster.addServer(
      (_req, res) => {
        secondServerHits += 1;
        res.writeHead(200);
        res.end("wrong port");
      },
      "127.0.0.1",
      4174,
    );

    const redirectCases = new Map([
      ["/external", { target: "http://example.com/steal", code: "ERR_DISALLOWED_HOST" }],
      ["/metadata", { target: "http://169.254.169.254/latest/meta-data/", code: "ERR_DISALLOWED_HOST" }],
      ["/proto-relative", { target: "//evil.com/phish", code: "ERR_DISALLOWED_HOST" }],
      ["/backslash-relative", { target: "\\\\evil.com/phish", code: "ERR_DISALLOWED_HOST" }],
      ["/https-upgrade", { target: "https://127.0.0.1:4173/secure", code: "ERR_DISALLOWED_PROTOCOL" }],
      ["/wrong-port", { target: `${wrongPortStub.origin}/sneaky`, code: "ERR_ORIGIN_MISMATCH" }],
      ["/credentials", { target: "http://user:pass@127.0.0.1:4173/admin", code: "ERR_URL_CREDENTIALS" }],
      ["/octal-ip", { target: "http://0177.0.0.1:4173/admin", code: "ERR_DISALLOWED_HOST" }],
      ["/whitespace-location", { target: "http://127.0.0.1:4173/a http://127.0.0.1:4173/b", code: "ERR_REDIRECT_BOUNDARY" }],
    ]);

    const stub = cluster.addServer(
      (req, res) => {
        firstServerHits += 1;
        if (req.url === "/cross-host") {
          res.writeHead(302, { Location: `http://localhost:${stub.port}/cross` });
          res.end();
          return;
        }
        if (req.url === "/no-location") {
          res.writeHead(302);
          res.end();
          return;
        }
        const entry = redirectCases.get(req.url ?? "");
        if (entry) {
          res.writeHead(302, { Location: entry.target });
          res.end();
          return;
        }
        res.writeHead(200);
        res.end("ok");
      },
      "127.0.0.1",
      4173,
    );

    try {
      for (const [route, { code }] of redirectCases.entries()) {
        await assert.rejects(
          () =>
            probeLocalUrlRedirectBoundary(`${stub.origin}${route}`, {
              expectedOrigin: stub.origin,
              expectedPort: stub.port,
              httpRequest: cluster.httpRequest,
            }),
          (err) => err instanceof UrlValidationError && err.code === code,
          `expected ${code} redirect rejection for ${route}`,
        );
      }

      // Cross-host and missing-Location rejections also apply with default opts (derived from initial URL origin)
      await assert.rejects(
        () =>
          probeLocalUrlRedirectBoundary(`${stub.origin}/cross-host`, {
            httpRequest: cluster.httpRequest,
          }),
        (err) => err instanceof UrlValidationError && err.code === "ERR_ORIGIN_MISMATCH",
      );
      await assert.rejects(
        () =>
          probeLocalUrlRedirectBoundary(`${stub.origin}/no-location`, {
            httpRequest: cluster.httpRequest,
          }),
        (err) => err instanceof UrlValidationError && err.code === "ERR_MISSING_REDIRECT_LOCATION",
      );

      assert.equal(firstServerHits, redirectCases.size + 2);
      assert.equal(secondServerHits, 0, "wrong-port redirect target must never be requested");
      assert.deepEqual(cluster.unregisteredTargets, [], "external redirect targets must never be requested");
    } finally {
      await cluster.closeAll();
    }
  });

  it("A11Y-1.5: enforces maxRedirects limit on redirect chains and loops", async () => {
    const stub = await startStubServer((req, res) => {
      if (req.url === "/loop") {
        res.writeHead(302, { Location: "/loop" });
        res.end();
        return;
      }
      if (req.url === "/c1") {
        res.writeHead(303, { Location: "/c2" });
        res.end();
        return;
      }
      if (req.url === "/c2") {
        res.writeHead(308, { Location: "/c3" });
        res.end();
        return;
      }
      res.writeHead(200);
      res.end("end");
    });

    try {
      await assert.rejects(
        () =>
          probeLocalUrlRedirectBoundary(`${stub.origin}/loop`, {
            maxRedirects: 3,
            httpRequest: stub.httpRequest,
          }),
        (err) => err instanceof UrlValidationError && err.code === "ERR_TOO_MANY_REDIRECTS",
      );

      await assert.rejects(
        () =>
          probeLocalUrlRedirectBoundary(`${stub.origin}/c1`, {
            maxRedirects: 1,
            httpRequest: stub.httpRequest,
          }),
        (err) => err instanceof UrlValidationError && err.code === "ERR_TOO_MANY_REDIRECTS",
      );

      await assert.rejects(
        () =>
          probeLocalUrlRedirectBoundary(`${stub.origin}/c1`, {
            maxRedirects: 0,
            httpRequest: stub.httpRequest,
          }),
        (err) => err instanceof UrlValidationError && err.code === "ERR_TOO_MANY_REDIRECTS",
      );

      const exactRes = await probeLocalUrlRedirectBoundary(`${stub.origin}/c1`, {
        maxRedirects: 2,
        httpRequest: stub.httpRequest,
      });
      assert.equal(exactRes.actualUrl, `${stub.origin}/c3`);
      assert.equal(exactRes.status, 200);
      assert.equal(exactRes.redirectCount, 2);
    } finally {
      await stub.close();
    }
  });

  it("A11Y-1.5: rejects on probe timeout without hanging", async () => {
    let serverSocket;
    const stub = await startStubServer((_req, res) => {
      serverSocket = res.socket;
      // Intentionally delay response past timeoutMs
    });

    try {
      await assert.rejects(
        () =>
          probeLocalUrlRedirectBoundary(`${stub.origin}/slow`, {
            timeoutMs: 30,
            httpRequest: stub.httpRequest,
          }),
        (err) => err instanceof UrlValidationError && err.code === "ERR_REQUEST_TIMEOUT",
      );
    } finally {
      serverSocket?.destroy();
      await stub.close();
    }
  });

  it("A11Y-1.5: rejects invalid probe options and transport errors without requesting disallowed initial URLs", async () => {
    let called = 0;
    const spyTransport = (options, cb) => {
      called += 1;
      return http.request(options, cb);
    };

    await assert.rejects(
      () =>
        probeLocalUrlRedirectBoundary("https://localhost:4173/", {
          httpRequest: spyTransport,
        }),
      (err) => err instanceof UrlValidationError && err.code === "ERR_DISALLOWED_PROTOCOL",
    );
    await assert.rejects(
      () =>
        probeLocalUrlRedirectBoundary("http://localhost:4173/a http://localhost:4173/b", {
          httpRequest: spyTransport,
        }),
      (err) => err instanceof UrlValidationError && err.code === "ERR_INVALID_URL",
    );
    assert.equal(called, 0, "disallowed initial URLs must be rejected before invoking transport");

    for (const badOpts of [
      "invalid-string",
      123,
      true,
      [],
      { maxRedirects: -1 },
      { maxRedirects: Object.create(null) },
      { timeoutMs: 0 },
      { timeoutMs: Object.create(null) },
      { method: "POST" },
      { method: 123 },
      { method: Object.create(null) },
      { httpRequest: "not-a-function" },
      { httpRequest: null },
    ]) {
      await assert.rejects(
        () => probeLocalUrlRedirectBoundary("http://localhost:4173/", badOpts),
        (err) => err instanceof UrlValidationError && err.code === "ERR_INVALID_OPTIONS",
      );
    }

    await assert.rejects(
      () =>
        probeLocalUrlRedirectBoundary("http://127.0.0.1:4173/null-proto-err", {
          httpRequest: () => {
            throw Object.create(null);
          },
        }),
      (err) => err instanceof UrlValidationError && err.code === "ERR_REQUEST_FAILED",
    );

    await assert.rejects(
      () =>
        probeLocalUrlRedirectBoundary("http://127.0.0.1:4173/array-location", {
          httpRequest: (_options, onResponse) => {
            const req = new EventEmitter();
            req.destroyed = false;
            req.destroy = () => {
              req.destroyed = true;
              return req;
            };
            req.end = () => {
              queueMicrotask(() => {
                const res = new EventEmitter();
                res.statusCode = 302;
                res.headers = { location: ["/a", "/b"] };
                res.destroyed = false;
                res.destroy = () => {
                  res.destroyed = true;
                  return res;
                };
                res.resume = () => res;
                onResponse(res);
              });
              return req;
            };
            return req;
          },
        }),
      (err) => err instanceof UrlValidationError && err.code === "ERR_MISSING_REDIRECT_LOCATION",
    );

    const cluster = createStubHttpCluster();
    await assert.rejects(
      () =>
        probeLocalUrlRedirectBoundary("http://127.0.0.1:49999/unreachable", {
          httpRequest: cluster.httpRequest,
        }),
      (err) => err instanceof UrlValidationError && err.code === "ERR_REQUEST_FAILED",
    );
    assert.deepEqual(cluster.unregisteredTargets, ["127.0.0.1:49999"]);
  });

  it("A11Y-1.5: handles truncated/aborted response bodies and stalled post-header streams cleanly without unhandled errors or hung timers", async () => {
    let responseCount = 0;
    const stub = await startStubServer((req, res) => {
      responseCount += 1;
      if (req.url === "/stalled-stream") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write("data: hello\n\n");
        // Intentionally leave response stream open forever
        return;
      }
      if (req.url === "/truncated-body") {
        res.writeHead(200, { "Content-Length": "1024" });
        res.write("partial");
        // Simulate abrupt mid-body reset right after headers+chunk
        queueMicrotask(() => res.socket?.destroy(new Error("ECONNRESET mid-body")));
        return;
      }
      res.writeHead(200);
      res.end("ok");
    });

    try {
      const stalledRes = await probeLocalUrlRedirectBoundary(`${stub.origin}/stalled-stream`, {
        timeoutMs: 250,
        httpRequest: stub.httpRequest,
      });
      assert.equal(stalledRes.status, 200);
      assert.equal(stalledRes.ok, true);
      assert.equal(stalledRes.actualUrl, `${stub.origin}/stalled-stream`);

      const truncatedRes = await probeLocalUrlRedirectBoundary(`${stub.origin}/truncated-body`, {
        timeoutMs: 250,
        httpRequest: stub.httpRequest,
      });
      assert.equal(truncatedRes.status, 200);
      assert.equal(truncatedRes.ok, true);
      assert.equal(truncatedRes.actualUrl, `${stub.origin}/truncated-body`);

      // Direct post-header res.on('error') / req.destroy race on custom IncomingMessage-like stream
      let resDestroyed = false;
      let reqDestroyed = false;
      const customRaceRes = await probeLocalUrlRedirectBoundary("http://127.0.0.1:4173/race", {
        timeoutMs: 250,
        httpRequest: (_options, onResponse) => {
          const req = new EventEmitter();
          req.destroyed = false;
          req.destroy = () => {
            req.destroyed = true;
            reqDestroyed = true;
            return req;
          };
          req.end = () => {
            queueMicrotask(() => {
              const res = new EventEmitter();
              res.statusCode = 200;
              res.headers = {};
              res.destroyed = false;
              res.destroy = () => {
                res.destroyed = true;
                resDestroyed = true;
                queueMicrotask(() => res.emit("error", new Error("aborted")));
                return res;
              };
              res.resume = () => res;
              onResponse(res);
            });
            return req;
          };
          return req;
        },
      });
      assert.equal(customRaceRes.status, 200);
      assert.equal(resDestroyed, true, "response stream must be destroyed immediately after reading status/headers");
      assert.equal(reqDestroyed, true, "request must be destroyed immediately after settling");
      // Flush microtask queue to ensure res error event does not crash as unhandled
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(responseCount, 2);
    } finally {
      await stub.close();
    }
  });

  it("A11Y-1.5: enforces wall-clock timeoutMs on slow-loris trickles and transports omitting socket setTimeout", async () => {
    let trickleTimer = null;
    const slowLorisHttpRequest = (options, onResponse) => {
      const [clientSide, serverSide] = createInMemorySocketPair();
      // Ignore clientSide.setTimeout so only wall-clock timeout can abort the trickle
      clientSide.setTimeout = () => clientSide;
      const agent = new http.Agent({ keepAlive: false });
      agent.createConnection = () => clientSide;
      const req = http.request({ ...options, agent }, onResponse);
      // Drip partial HTTP response status line slowly so socket never idles and headers never finish
      const bytes = ["H", "T", "T", "P", "/", "1", ".", "1", " "];
      let idx = 0;
      trickleTimer = setInterval(() => {
        if (serverSide.destroyed || idx >= bytes.length) {
          clearInterval(trickleTimer);
          trickleTimer = null;
          return;
        }
        serverSide.push(bytes[idx]);
        idx += 1;
      }, 10);
      return req;
    };

    try {
      await assert.rejects(
        () =>
          probeLocalUrlRedirectBoundary("http://127.0.0.1:4173/trickle", {
            timeoutMs: 35,
            httpRequest: slowLorisHttpRequest,
          }),
        (err) => err instanceof UrlValidationError && err.code === "ERR_REQUEST_TIMEOUT",
      );
    } finally {
      if (trickleTimer !== null) {
        clearInterval(trickleTimer);
      }
    }

    // Also verify a bare transport that ignores options.timeout and never emits 'timeout'
    let cleanedReq = false;
    await assert.rejects(
      () =>
        probeLocalUrlRedirectBoundary("http://127.0.0.1:4173/no-socket-timeout", {
          timeoutMs: 25,
          httpRequest: () => {
            const req = new EventEmitter();
            req.destroyed = false;
            req.destroy = () => {
              req.destroyed = true;
              cleanedReq = true;
              return req;
            };
            req.end = () => req;
            return req;
          },
        }),
      (err) => err instanceof UrlValidationError && err.code === "ERR_REQUEST_TIMEOUT",
    );
    assert.equal(cleanedReq, true);
  });
});
