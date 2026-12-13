import { once } from "node:events";
import { createServer } from "node:http";
import { setImmediate } from "node:timers/promises";
import { expect, vi } from "vitest";

type ExerciseClient = (fetch: typeof globalThis.fetch) => Promise<void>;

// Let the entire promise chain run while the upstream operation is still blocked.
export async function expectPending(operation: Promise<unknown>, started?: Promise<unknown>) {
  if (started !== undefined) await Promise.race([started, operation]);
  const state = await Promise.race([operation.then(() => "settled"), setImmediate("pending")]);
  expect(state).toBe("pending");
}

export async function expectUnfinishedResponseClosed(url: string, exercise: ExerciseClient) {
  const closed = Promise.withResolvers<void>();
  const upstream = createServer((_request, response) => {
    response.on("close", () => closed.resolve());
    response.writeHead(503, { "content-type": "application/json" });
    response.write('{"message":"private upstream failure"}');
  });
  const listening = once(upstream, "listening");
  upstream.listen(0, "127.0.0.1");
  await listening;
  let closeDeadline: ReturnType<typeof setTimeout> | undefined;
  try {
    const address = upstream.address();
    if (address === null || typeof address === "string") {
      throw new Error("expected a loopback upstream address");
    }
    const requests: string[] = [];
    await exercise((input, init) => {
      requests.push(input instanceof Request ? input.url : String(input));
      return fetch(`http://127.0.0.1:${address.port}`, init);
    });
    expect(requests).toEqual([url]);
    await Promise.race([
      closed.promise,
      new Promise<never>((_resolve, reject) => {
        closeDeadline = setTimeout(
          () => reject(new Error("upstream response was not promptly closed")),
          1000,
        );
      }),
    ]);
  } finally {
    clearTimeout(closeDeadline);
    upstream.closeAllConnections();
    await upstream[Symbol.asyncDispose]();
  }
}

export const lateFailures = ["Fetch rejection", "cancellation rejection"] as const;

export async function expectLateFailureContained<T>(
  failure: (typeof lateFailures)[number],
  start: (fetch: typeof globalThis.fetch) => Promise<T>,
  check: (result: Promise<T>) => Promise<void>,
) {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
  const upstream = Promise.withResolvers<Response>();
  const requestStarted = Promise.withResolvers<void>();
  const cancel = vi.fn(async () => {
    throw new Error("private cancellation failure");
  });
  try {
    const result = start(() => {
      requestStarted.resolve();
      return upstream.promise;
    });
    await expectPending(result, requestStarted.promise);
    deadline.abort(new DOMException("private deadline failure", "TimeoutError"));
    await check(result);
    if (failure === "Fetch rejection") {
      upstream.reject(new Error("private late Fetch failure"));
    } else {
      upstream.resolve(new Response(new ReadableStream<Uint8Array>({ cancel })));
    }
    await setImmediate();
    await check(result);
    expect(cancel).toHaveBeenCalledTimes(failure === "Fetch rejection" ? 0 : 1);
  } finally {
    timeout.mockRestore();
  }
}
