import { expect, it, onTestFinished, setSystemTime } from "bun:test";
import { readdir, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createOAuthLoginRefresh, type ProviderLogin } from "@coding-agent/ai";
import {
  readCredentialsFile,
  removeProviderLogin,
  saveProviderLogin,
} from "../src/credentials-file.ts";
import { createProviderDirectoryStartup } from "../src/provider-directory.ts";
import { captureCredentialSnapshot } from "../src/run-config.ts";
import { noSignalHandlers } from "./support/platform.ts";
import { bunLikeShebang, startProcess, withTemporaryDirectory } from "./support/process.ts";
import { replay, withProvider } from "./support/recorded-provider.ts";

const original = {
  flow: "xai-device",
  kind: "expiring",
  access: "original-access",
  refresh: "original-refresh",
  obtainedAt: 1,
} as const;
const rotated = {
  access_token: "rotated-access",
  refresh_token: "rotated-refresh",
  expires_in: 3600,
};

async function setup(home: string, expires: number, server: Bun.Server<undefined>) {
  const login: ProviderLogin = { ...original, expires };
  expect(await saveProviderLogin(home, "xai", login)).toMatchObject({ ok: true });
  return openBinding(home, server);
}

async function openBinding(home: string, server: Bun.Server<undefined>) {
  const startup = createProviderDirectoryStartup(
    captureCredentialSnapshot({ XAI_API_KEY: "environment-key" }),
    {
      home,
      credentialsFile: await readCredentialsFile(home),
      loginRefreshers: {
        "xai-device": createOAuthLoginRefresh({
          tokenEndpoint: new URL("/token", server.url).href,
          clientId: "test-client",
          fetch: globalThis.fetch,
        }),
      },
    },
  );
  const provider = () => startup.owner.reader.snapshot().providers.find(({ id }) => id === "xai");
  const bind = () => {
    const binding = startup.owner.execution.bind("xai", provider()?.models[0]?.id ?? "");
    if (binding === undefined) throw new Error("missing xAI binding");
    return (signal?: AbortSignal) =>
      binding.stream(binding.model, { messages: [] }, { signal }).result();
  };
  return {
    startup,
    provider,
    bind,
    request: bind(),
  };
}

it("refreshes inside the five-minute margin and uses the persisted rotation for the next request", async () => {
  const grants: string[] = [];
  using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      grants.push(await request.text());
      return Response.json(rotated);
    },
  });
  await withTemporaryDirectory(async (home) => {
    const run = await setup(home, Date.now() + 5 * 60_000 - 100, server);
    await withProvider(replay("xai/tool-call.txt"), async (sent) => {
      await run.request();
      await run.request();
      expect(sent.map(({ headers }) => headers.get("authorization"))).toEqual([
        "Bearer rotated-access",
        "Bearer rotated-access",
      ]);
    });
    expect(grants).toEqual([
      "grant_type=refresh_token&refresh_token=original-refresh&client_id=test-client",
    ]);
    expect(await readCredentialsFile(home)).toMatchObject({
      status: "loaded",
      logins: [{ login: { ...original, access: "rotated-access", refresh: "rotated-refresh" } }],
    });
    expect(await readdir(home)).toEqual(["credentials.json"]);
    const projection = JSON.stringify(run.startup.owner.reader.snapshot());
    for (const token of secrets) expect(projection).not.toContain(token);
    expect(
      run.startup.redactor.redact(
        "original-access original-refresh rotated-access rotated-refresh",
      ),
    ).toBe("[redacted] [redacted] [redacted] [redacted]");
  });
});

it("uses a fresh login without the lock and never refreshes on a Model Provider 401", async () => {
  let grants = 0;
  using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      grants++;
      return Response.json(rotated);
    },
  });
  await withTemporaryDirectory(async (home) => {
    const run = await setup(home, Date.now() + 6 * 60_000, server);
    await writeFile(join(home, "credentials.json.lock"), "active");
    await withProvider(
      () => Response.json({ error: { message: "rejected" } }, { status: 401 }),
      async (sent) => {
        await expect(run.request()).rejects.toMatchObject({ httpStatus: 401 });
        expect(sent.map(({ headers }) => headers.get("authorization"))).toEqual([
          "Bearer original-access",
        ]);
      },
    );
    expect(grants).toBe(0);
  });
});

it.each(["expired", "valid for four more minutes"] as const)(
  "fails the request and retries refresh later after a 503 when the access token is %s",
  async (validity) => {
    let attempt = 0;
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return attempt++ === 0
          ? Response.json({ error: "invalid_grant", detail: "original-refresh" }, { status: 503 })
          : Response.json({ access_token: rotated.access_token, expires_in: 3600 });
      },
    });
    await withTemporaryDirectory(async (home) => {
      const expired = validity === "expired";
      const run = await setup(home, expired ? 1 : Date.now() + 4 * 60_000, server);
      const before = await readCredentialsFile(home);
      expect(run.provider()?.credentialStatus).toEqual({
        state: "ready",
        source: "login",
        ...(expired ? { note: "login_expired_refreshable" } : {}),
      });
      await withProvider(replay("xai/tool-call.txt"), async (sent) => {
        await expect(run.request()).rejects.toThrow("Could not refresh sign-in for xai");
        expect(sent).toHaveLength(0);
        expect(await readCredentialsFile(home)).toEqual(before);
        expect(await readdir(home)).toEqual(["credentials.json"]);
        expect(run.provider()?.credentialStatus.state).toBe("ready");
        await run.request();
        expect(sent[0]?.headers.get("authorization")).toBe("Bearer rotated-access");
        expect(run.provider()?.credentialStatus).toEqual({ state: "ready", source: "login" });
      });
      expect(attempt).toBe(2);
      expect(await readCredentialsFile(home)).toMatchObject({
        status: "loaded",
        logins: [{ login: { access: "rotated-access", refresh: "original-refresh" } }],
      });
    });
  },
);

it.each([400, 401, 403])(
  "keeps a dead sign-in after token endpoint %i until the binding changes",
  async (status) => {
    let grants = 0;
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        grants++;
        return status === 400
          ? Response.json({ error: "invalid_grant", detail: "original-refresh" }, { status })
          : new Response("original-refresh", { status });
      },
    });
    await withTemporaryDirectory(async (home) => {
      const run = await setup(home, 1, server);
      const before = await readCredentialsFile(home);
      await withProvider(replay("xai/tool-call.txt"), async (sent) => {
        for (let request = 0; request < 2; request++) {
          await expect(run.request()).rejects.toThrow(
            "Sign-in for xai has expired. Run /login xai.",
          );
        }
        expect(sent).toHaveLength(0);
      });
      expect(grants).toBe(1);
      expect(run.provider()?.credentialStatus).toEqual({
        state: "failing",
        source: "login",
        failure: { kind: "login_expired" },
      });
      expect(await readCredentialsFile(home)).toEqual(before);
      expect(await readdir(home)).toEqual(["credentials.json"]);
    });
  },
);

it("reclaims a stale lock without applying a different sign-in to a pinned request", async () => {
  let grants = 0;
  using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      grants++;
      return Response.json(rotated);
    },
  });
  await withTemporaryDirectory(async (home) => {
    const run = await setup(home, Date.now() + 4 * 60_000, server);
    const replacement = { ...original, access: "replacement-access", expires: 1 };
    expect(await saveProviderLogin(home, "xai", replacement)).toMatchObject({ ok: true });
    const lock = join(home, "credentials.json.lock");
    await writeFile(lock, "left behind");
    const stale = new Date(Date.now() - 31_000);
    await utimes(lock, stale, stale);
    await withProvider(replay("xai/tool-call.txt"), async (sent) => {
      await expect(run.request()).rejects.toThrow(
        "Sign-in for xai was replaced. Restart Coding Agent to use the current sign-in.",
      );
      expect(sent).toHaveLength(0);
      expect(run.provider()?.credentialStatus).toEqual({
        state: "failing",
        source: "login",
        failure: { kind: "login_replaced" },
      });
      run.startup.useCredentialsFile(await readCredentialsFile(home));
      await expect(run.request()).rejects.toThrow("Sign-in for xai was replaced");
      expect(run.provider()?.credentialStatus.state).toBe("ready");
      await run.bind()();
      expect(sent[0]?.headers.get("authorization")).toBe("Bearer rotated-access");
    });
    expect(grants).toBe(1);
    expect(await readdir(home)).toEqual(["credentials.json"]);
  });
});

const secrets = [original.access, original.refresh, rotated.access_token, rotated.refresh_token];

const textResponse = (content = "Done") =>
  new Response(
    `data: ${JSON.stringify({
      id: "fake",
      choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: "stop" }],
    })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );

async function waitForFile(path: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await Bun.file(path).exists()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${path}`);
}

async function prepareProcesses(home: string, origin: string) {
  expect(await saveProviderLogin(home, "xai", { ...original, expires: 1 })).toMatchObject({
    ok: true,
  });
  await Bun.write(join(home, "task.md"), "# Task\n\nSay done.\n");
  await Bun.write(
    join(home, "models.json"),
    JSON.stringify({
      providers: { xai: { baseUrl: origin } },
    }),
  );
  return (name: string) =>
    startProcess([...bunLikeShebang, join(import.meta.dir, "support", "refresh-login-child.ts")], {
      cwd: home,
      env: { CODING_AGENT_HOME: home, TEST_OAUTH_ORIGIN: origin, TEST_RUN_NAME: name },
    });
}

it("rereads the shared Credentials File after a concurrent process commits a rotation", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const modelKeys: (string | null)[] = [];
  const grants: string[] = [];
  using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      if (new URL(request.url).pathname !== "/token") {
        modelKeys.push(request.headers.get("authorization"));
        return textResponse(`Done ${secrets.join(" ")}`);
      }
      grants.push((await request.formData()).get("refresh_token")?.toString() ?? "");
      entered.resolve();
      await release.promise;
      return Response.json(rotated);
    },
  });
  await withTemporaryDirectory(async (home) => {
    const start = await prepareProcesses(home, server.url.origin);
    const first = start("first");
    let second: ReturnType<typeof start> | undefined;
    try {
      await Promise.race([
        entered.promise,
        first.finished.then((result) => {
          throw new Error(JSON.stringify(result));
        }),
      ]);
      second = start("second");
      await waitForFile(join(home, "second", "run.json"));
      // Outlast the Settings File's usual one-second lock wait.
      await Bun.sleep(1250);
      release.resolve();
      const results = await Promise.all([first.finished, second.finished]);
      for (const [index, name] of ["first", "second"].entries()) {
        const run = results[index];
        expect(run).toMatchObject({
          exitCode: 0,
          stdout: "Done [redacted] [redacted] [redacted] [redacted]\n",
        });
        const records = await Promise.all(
          ["events.jsonl", "run.json", "result.json"].map((file) =>
            Bun.file(join(home, name, file)).text(),
          ),
        );
        const output = records.join("\n") + run?.stderr;
        for (const token of secrets) expect(output).not.toContain(token);
        expect(records[0]).toContain("Provider credentials absent from child environment");
      }
      expect(grants).toEqual(["original-refresh"]);
      expect(modelKeys).toEqual(["Bearer rotated-access", "Bearer rotated-access"]);
      expect(await readdir(home)).not.toContain("credentials.json.lock");
    } finally {
      release.resolve();
      first.signal("SIGKILL");
      second?.signal("SIGKILL");
      await Promise.all([first.finished, second?.finished]);
    }
  });
});

it.skipIf(noSignalHandlers)(
  "persists once the exchange starts even when a headless process is cancelled",
  async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let modelRequests = 0;
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        if (new URL(request.url).pathname !== "/token") {
          modelRequests++;
          return textResponse();
        }
        entered.resolve();
        await release.promise;
        return Response.json(rotated);
      },
    });
    await withTemporaryDirectory(async (home) => {
      const start = await prepareProcesses(home, server.url.origin);
      const process = start("cancelled");
      try {
        await Promise.race([
          entered.promise,
          process.finished.then((result) => {
            throw new Error(JSON.stringify(result));
          }),
        ]);
        process.signal("SIGTERM");
        await waitForFile(join(home, "cancelled", "result.json"));
        expect(await Promise.race([process.finished, Bun.sleep(200).then(() => "waiting")])).toBe(
          "waiting",
        );
        release.resolve();
        expect(await process.finished).toMatchObject({ exitCode: 130, killedBy: null });
        expect(await readCredentialsFile(home)).toMatchObject({
          status: "loaded",
          logins: [{ login: { refresh: "rotated-refresh" } }],
        });
        expect(await readdir(home)).not.toContain("credentials.json.lock");
        expect(modelRequests).toBe(0);
      } finally {
        release.resolve();
        process.signal("SIGKILL");
        await process.finished;
      }
    });
  },
);

it.each(["login", "logout"] as const)(
  "allows %s to wait for a refresh after cancelling the Model Turn",
  async (operation) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    using server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch() {
        entered.resolve();
        await release.promise;
        return Response.json(rotated);
      },
    });
    await withTemporaryDirectory(async (home) => {
      const run = await setup(home, 1, server);
      const cancellation = new AbortController();
      await withProvider(replay("xai/tool-call.txt"), async (sent) => {
        const request = run.request(cancellation.signal);
        try {
          await Promise.race([entered.promise, request]);
          cancellation.abort();
          await expect(request).rejects.toThrow();
          const update =
            operation === "login"
              ? saveProviderLogin(home, "openrouter", {
                  flow: "openrouter-pkce",
                  kind: "permanent",
                  access: "new-openrouter-key",
                  obtainedAt: Date.now(),
                })
              : removeProviderLogin(home, "xai");
          try {
            expect(await Promise.race([update, Bun.sleep(1_250).then(() => "waiting")])).toBe(
              "waiting",
            );
          } finally {
            release.resolve();
            await update;
          }
          expect(await update).toMatchObject({ ok: true, changed: true });
          expect(sent).toHaveLength(0);
          if (operation === "login") {
            expect(await readCredentialsFile(home)).toMatchObject({
              status: "loaded",
              logins: expect.arrayContaining([
                expect.objectContaining({
                  kind: "oauth",
                  providerId: "openrouter",
                  flow: expect.anything(),
                  login: expect.objectContaining({ access: "new-openrouter-key" }),
                }),
                expect.objectContaining({
                  kind: "oauth",
                  providerId: "xai",
                  flow: expect.anything(),
                  login: expect.objectContaining({ refresh: rotated.refresh_token }),
                }),
              ]),
            });
          } else {
            expect(await readCredentialsFile(home)).toEqual({ status: "missing" });
          }
          expect(await readdir(home)).not.toContain("credentials.json.lock");
        } finally {
          release.resolve();
          await run.startup.waitForLoginRefreshes();
        }
      });
    });
  },
);

it("ignores a rejected Model Turn that used the previous token generation", async () => {
  onTestFinished(() => {
    setSystemTime();
  });
  using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => Response.json(rotated),
  });
  await withTemporaryDirectory(async (home) => {
    const expires = Date.now() + 60 * 60_000;
    const run = await setup(home, expires, server);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let firstRequest = true;
    await withProvider(
      async () => {
        if (firstRequest) {
          firstRequest = false;
          entered.resolve();
          await release.promise;
          return Response.json({ error: { message: "rejected" } }, { status: 401 });
        }
        return textResponse();
      },
      async (sent) => {
        const first = run.request();
        void first.catch(() => {});
        try {
          await Promise.race([entered.promise, first]);
          // Enter the margin while the first Model Turn is still in flight.
          setSystemTime(expires - 60_000);
          await run.request();
          expect(sent.map(({ headers }) => headers.get("authorization"))).toEqual([
            "Bearer original-access",
            "Bearer rotated-access",
          ]);
        } finally {
          release.resolve();
          await expect(first).rejects.toMatchObject({ httpStatus: 401 });
        }
        expect(run.provider()?.credentialStatus).toEqual({ state: "ready", source: "login" });
      },
    );
  });
});

it("bounds an unfinished token response and leaves the rotating grant available for a later request", async () => {
  const release = Promise.withResolvers<void>();
  let attempt = 0;
  using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch() {
      if (attempt++ === 0) await release.promise;
      return Response.json(rotated);
    },
  });
  try {
    await withTemporaryDirectory(async (home) => {
      const run = await setup(home, 1, server);
      await withProvider(replay("xai/tool-call.txt"), async (sent) => {
        const startedAt = performance.now();
        await expect(run.request()).rejects.toThrow("Could not refresh sign-in for xai");
        expect(performance.now() - startedAt).toBeGreaterThanOrEqual(14_900);
        expect(sent).toHaveLength(0);
        expect(await readCredentialsFile(home)).toMatchObject({
          logins: [{ login: { refresh: "original-refresh" } }],
        });
        expect(await readdir(home)).toEqual(["credentials.json"]);
        await run.request();
        expect(sent[0]?.headers.get("authorization")).toBe("Bearer rotated-access");
      });
    });
  } finally {
    release.resolve();
  }
}, 25_000);

it("keeps a pinned binding current when an unrelated sign-in brings in a peer rotation", async () => {
  let grants = 0;
  using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      grants++;
      return Response.json(rotated);
    },
  });
  await withTemporaryDirectory(async (home) => {
    const run = await setup(home, 1, server);
    const peer = await openBinding(home, server);
    await withProvider(
      () => textResponse(),
      async () => {
        await peer.request();
      },
    );
    const update = await saveProviderLogin(home, "openrouter", {
      kind: "permanent",
      flow: "openrouter-pkce",
      access: "openrouter-access",
      obtainedAt: 2,
    });
    if (!update.ok) throw new Error("could not save the other sign-in");
    run.startup.useCredentialsFile(update.file);
    await withProvider(
      () => Response.json({ error: { message: "rejected" } }, { status: 401 }),
      async (sent) => {
        await expect(run.request()).rejects.toMatchObject({ httpStatus: 401 });
        expect(sent.map(({ headers }) => headers.get("authorization"))).toEqual([
          "Bearer rotated-access",
        ]);
      },
    );
    expect(grants).toBe(1);
    expect(run.provider()?.credentialStatus).toMatchObject({
      state: "failing",
      source: "login",
      failure: { kind: "request_rejected", httpStatus: 401 },
    });
  });
});

it("records a terminal refresh outcome even after the initiating Model Turn is cancelled", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch() {
      entered.resolve();
      await release.promise;
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    },
  });
  await withTemporaryDirectory(async (home) => {
    const run = await setup(home, 1, server);
    const cancellation = new AbortController();
    const observed = Promise.withResolvers<void>();
    const unsubscribe = run.startup.owner.reader.subscribe(() => {
      if (run.provider()?.credentialStatus.state === "failing") observed.resolve();
    });
    try {
      await withProvider(
        () => textResponse(),
        async (sent) => {
          const request = run.request(cancellation.signal);
          void request.catch(() => {});
          try {
            await Promise.race([entered.promise, request]);
            cancellation.abort();
          } finally {
            release.resolve();
          }
          await expect(request).rejects.toThrow();
          await observed.promise;
          expect(sent).toHaveLength(0);
          expect(run.provider()?.credentialStatus).toEqual({
            state: "failing",
            source: "login",
            failure: { kind: "login_expired" },
          });
        },
      );
    } finally {
      unsubscribe();
    }
  });
});

it("cancels a pending lock acquisition without exchanging the grant", async () => {
  let grants = 0;
  using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch() {
      grants++;
      return Response.json(rotated);
    },
  });
  await withTemporaryDirectory(async (home) => {
    const run = await setup(home, 1, server);
    const lock = join(home, "credentials.json.lock");
    await writeFile(lock, "held by another writer");
    await withProvider(
      () => textResponse(),
      async (sent) => {
        const cancellation = new AbortController();
        const request = run.request(cancellation.signal);
        void request.catch(() => {});
        await Bun.sleep(50);
        cancellation.abort();
        await expect(request).rejects.toThrow();
        await run.startup.waitForLoginRefreshes();
        expect(sent).toHaveLength(0);
      },
    );
    expect(grants).toBe(0);
    expect(await Bun.file(lock).text()).toBe("held by another writer");
  });
});
