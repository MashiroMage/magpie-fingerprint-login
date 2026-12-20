import { startServer } from "./lib/server.mjs";

const INSTANCE_KEY = Symbol.for("magpie.fingerprint-login.instance");
let starting;
let current;

function validPort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port > 0 && port <= 65535 ? port : 3496;
}

async function closePrevious(previous) {
  try {
    await previous?.close?.();
  } catch {
    // A stale host is best effort. Magpie will still be able to start the new host.
  }
}

export default {
  id: "magpie-fingerprint-login",
  server: async (input = {}, options = {}) => {
    if (current && !current.closed) return {};

    const previous = globalThis[INSTANCE_KEY];
    const record = {
      closed: false,
      service: null,
      close: async () => {
        record.closed = true;
        await record.service?.close?.();
        if (globalThis[INSTANCE_KEY] === record) delete globalThis[INSTANCE_KEY];
      },
    };
    current = record;
    globalThis[INSTANCE_KEY] = record;

    const run = (async () => {
      if (previous && previous !== record) await closePrevious(previous);
      if (record.closed) return null;
      const service = await startServer({
        port: validPort(options.port),
        client: input.client,
        magpie: input.magpie,
        pluginInput: input,
      });
      if (record.closed) {
        await service.close();
        return null;
      }
      record.service = service;
      console.log(`[fingerprint-login] listening on http://127.0.0.1:${service.port}`);
      return service;
    })().catch((error) => {
      if (!record.closed) {
        console.error(`[fingerprint-login] service failed: ${String(error?.message ?? error)}`);
        if (globalThis[INSTANCE_KEY] === record) delete globalThis[INSTANCE_KEY];
      }
      return null;
    });

    starting = run;
    await Promise.resolve();
    return {};
  },
};

export const __testing = {
  get starting() {
    return starting;
  },
  reset() {
    current?.close?.();
    current = null;
    starting = undefined;
    if (globalThis[INSTANCE_KEY]) delete globalThis[INSTANCE_KEY];
  },
};
