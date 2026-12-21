import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { needsSocksTunnel, openSocksTunnel } from "../lib/socks-tunnel.mjs";

test("needsSocksTunnel matches SOCKS5 proxies", () => {
  assert.equal(needsSocksTunnel(null), false);
  assert.equal(needsSocksTunnel({ type: "http", host: "127.0.0.1", port: 8080, username: "u" }), false);
  assert.equal(needsSocksTunnel({ type: "socks5", host: "127.0.0.1", port: 1080 }), true);
  assert.equal(needsSocksTunnel({ type: "socks5", host: "127.0.0.1", port: 1080, username: "u", password: "p" }), true);
  assert.equal(needsSocksTunnel({ type: "socks5", host: "127.0.0.1", port: 1080, password: "p" }), true);
});

test("openSocksTunnel completes single-packet SOCKS5 handshake and tunnels CONNECT traffic", async () => {
  const socksServer = net.createServer((sock) => {
    let step = 0;
    sock.on("data", (chunk) => {
      if (step === 0) {
        step = 1;
        sock.write(Buffer.from([0x05, 0x00]));
      } else if (step === 1) {
        step = 2;
        // Send full 10-byte SOCKS5 IPv4 reply in one packet (regression test for Bun socket.unshift).
        sock.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0x04, 0x38]));
      } else {
        sock.write(Buffer.concat([Buffer.from("ECHO:"), chunk]));
      }
    });
  });
  await new Promise((resolve) => socksServer.listen(0, "127.0.0.1", resolve));
  const socksPort = socksServer.address().port;

  const tunnel = await openSocksTunnel({ type: "socks5", host: "127.0.0.1", port: socksPort });
  try {
    assert.ok(Number.isInteger(tunnel.port) && tunnel.port > 0);
    assert.equal(tunnel.url, `http://127.0.0.1:${tunnel.port}`);
    const client = net.createConnection({ host: "127.0.0.1", port: tunnel.port });
    await new Promise((resolve, reject) => {
      client.once("connect", resolve);
      client.once("error", reject);
    });
    client.write("CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n");
    const statusLine = await new Promise((resolve, reject) => {
      client.once("data", (d) => resolve(d.toString("utf8")));
      client.once("error", reject);
    });
    assert.match(statusLine, /^HTTP\/1\.1 200 /);
    client.write("hello");
    const echoed = await new Promise((resolve, reject) => {
      client.once("data", (d) => resolve(d.toString("utf8")));
      client.once("error", reject);
    });
    assert.equal(echoed, "ECHO:hello");
    client.destroy();
  } finally {
    await tunnel.close();
    await new Promise((resolve) => socksServer.close(resolve));
  }
});
