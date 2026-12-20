import http from "node:http";
import net from "node:net";

const CONNECT_TIMEOUT_MS = 15_000;

function stripBrackets(host) {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

export function needsSocksTunnel(proxy) {
  return Boolean(proxy && proxy.type === "socks5" && (proxy.username || proxy.password));
}

function readExact(socket, length, timeoutMs = CONNECT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    const onData = (chunk) => {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= length) {
        cleanup();
        const combined = Buffer.concat(chunks);
        const head = combined.subarray(0, length);
        const rest = combined.subarray(length);
        if (rest.length) socket.unshift(rest);
        resolve(head);
      }
    };
    const onError = (err) => { cleanup(); reject(err); };
    const onClose = () => { cleanup(); reject(new Error("socks5_closed")); };
    const timer = setTimeout(() => { cleanup(); reject(new Error("socks5_timeout")); }, timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    socket.on("data", onData);
    socket.once("error", onError);
    socket.once("close", onClose);
  });
}

function encodeTargetAddress(host, port) {
  const clean = stripBrackets(host);
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port, 0);
  if (net.isIP(clean) === 4) {
    return Buffer.concat([Buffer.from([0x01, ...clean.split(".").map(Number)]), portBuf]);
  }
  const hostBuf = Buffer.from(clean, "utf8");
  if (hostBuf.length > 255) throw new Error("socks5_host_too_long");
  return Buffer.concat([Buffer.from([0x03, hostBuf.length]), hostBuf, portBuf]);
}

export async function dialThroughSocks5(proxy, targetHost, targetPort, timeoutMs = CONNECT_TIMEOUT_MS) {
  const socket = net.createConnection({ host: stripBrackets(proxy.host), port: Number(proxy.port) });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("socks5_connect_timeout")); }, timeoutMs);
    socket.once("connect", () => { clearTimeout(timer); resolve(); });
    socket.once("error", (err) => { clearTimeout(timer); reject(err); });
  });

  try {
    const hasAuth = Boolean(proxy.username || proxy.password);
    socket.write(hasAuth ? Buffer.from([0x05, 0x02, 0x00, 0x02]) : Buffer.from([0x05, 0x01, 0x00]));
    const greeting = await readExact(socket, 2, timeoutMs);
    if (greeting[0] !== 0x05 || greeting[1] === 0xff) throw new Error("socks5_no_auth_method");

    if (greeting[1] === 0x02) {
      const userBuf = Buffer.from(String(proxy.username || ""), "utf8");
      const passBuf = Buffer.from(String(proxy.password || ""), "utf8");
      if (userBuf.length > 255 || passBuf.length > 255) throw new Error("socks5_auth_too_long");
      socket.write(Buffer.concat([Buffer.from([0x01, userBuf.length]), userBuf, Buffer.from([passBuf.length]), passBuf]));
      const authReply = await readExact(socket, 2, timeoutMs);
      if (authReply[1] !== 0x00) throw new Error("socks5_auth_failed");
    }

    const addrBuf = encodeTargetAddress(targetHost, targetPort);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrBuf]));
    const header = await readExact(socket, 4, timeoutMs);
    if (header[0] !== 0x05 || header[1] !== 0x00) throw new Error(`socks5_connect_failed_${header[1]}`);
    if (header[3] === 0x01) await readExact(socket, 6, timeoutMs);
    else if (header[3] === 0x04) await readExact(socket, 18, timeoutMs);
    else if (header[3] === 0x03) {
      const lenBuf = await readExact(socket, 1, timeoutMs);
      await readExact(socket, lenBuf[0] + 2, timeoutMs);
    }
    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

function parseAuthority(authority) {
  const raw = String(authority || "").trim();
  const ipv6 = raw.match(/^\[([^\]]+)\]:(\d+)$/);
  if (ipv6) return { host: ipv6[1], port: Number(ipv6[2]) };
  const idx = raw.lastIndexOf(":");
  if (idx <= 0) return null;
  const host = raw.slice(0, idx);
  const port = Number(raw.slice(idx + 1));
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

export async function openSocksTunnel(proxy) {
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    let target;
    try { target = new URL(req.url || ""); } catch {
      res.writeHead(400);
      return res.end("Bad proxy request");
    }
    const port = Number(target.port) || (target.protocol === "https:" ? 443 : 80);
    try {
      const upstream = await dialThroughSocks5(proxy, target.hostname, port);
      sockets.add(upstream);
      upstream.once("close", () => sockets.delete(upstream));
      const headers = { ...req.headers };
      delete headers["proxy-connection"];
      delete headers["proxy-authorization"];
      const upstreamReq = http.request({
        host: target.hostname,
        port,
        method: req.method,
        path: `${target.pathname}${target.search}`,
        headers,
        createConnection: () => upstream,
      }, (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode || 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      });
      upstreamReq.on("error", () => {
        if (!res.headersSent) res.writeHead(502);
        res.end("Bad gateway");
      });
      req.pipe(upstreamReq);
    } catch {
      res.writeHead(502);
      res.end("SOCKS5 tunnel failed");
    }
  });

  server.on("connect", async (req, clientSocket, head) => {
    sockets.add(clientSocket);
    clientSocket.once("close", () => sockets.delete(clientSocket));
    const parsed = parseAuthority(req.url);
    if (!parsed) {
      clientSocket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    try {
      const upstream = await dialThroughSocks5(proxy, parsed.host, parsed.port);
      sockets.add(upstream);
      upstream.once("close", () => sockets.delete(upstream));
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head?.length) upstream.write(head);
      upstream.pipe(clientSocket);
      clientSocket.pipe(upstream);
      const tearDown = () => {
        upstream.destroy();
        clientSocket.destroy();
      };
      upstream.once("error", tearDown);
      clientSocket.once("error", tearDown);
    } catch {
      clientSocket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
    }
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    close: async () => {
      for (const sock of sockets) sock.destroy();
      sockets.clear();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
