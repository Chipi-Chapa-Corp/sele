// oxlint-disable effecttsgo/node-builtin-import -- Exercises real Node HTTP/2 loopback fallback via subprocess.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import { describe, expect, it } from "@effect/vitest";

import { deviceHubNodeArgs } from "./deviceHubNodeArgs.ts";

const runHttp2ClientWithPreload = (port: number, token: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const [flag, preloadUrl] = deviceHubNodeArgs("unused.mjs", "linux");
    const script = `
      import http2 from "node:http2";
      const session = http2.connect("http://127.0.0.1:${port}");
      const req = session.request({ ":method": "GET", ":path": "/ping", authorization: "Bearer ${token}" });
      let body = "";
      req.on("data", (d) => { body += d.toString(); });
      req.on("end", () => { process.stdout.write(body); session.close(); });
      req.on("error", (e) => { process.stderr.write(String(e)); process.exit(1); });
      req.end();
    `;
    const child = NodeChildProcess.spawn(
      process.execPath,
      [flag!, preloadUrl!, "--input-type=module", "-e", script],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`child exited ${code}: ${stderr}`));
    });
  });

describe("deviceHubNodeArgs", () => {
  it("falls back to [::1] when 127.0.0.1 is held by a non-HTTP/2 service without leaking headers", async () => {
    const decoyReceived: Array<Buffer> = [];
    const decoy = NodeNet.createServer((socket) => {
      socket.on("data", (chunk) => decoyReceived.push(chunk));
    });
    await new Promise<void>((resolve) => decoy.listen(0, "127.0.0.1", resolve));
    const port = (decoy.address() as NodeNet.AddressInfo).port;

    const h2 = NodeHttp2.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`ipv6-ok:${req.headers.authorization}`);
    });
    let h2Listening = false;
    try {
      await new Promise<void>((resolve, reject) => {
        h2.once("error", reject);
        h2.listen(port, "::1", () => {
          h2Listening = true;
          resolve();
        });
      });

      const body = await runHttp2ClientWithPreload(port, "secret-grpc-token");
      expect(body).toBe("ipv6-ok:Bearer secret-grpc-token");
      expect(Buffer.concat(decoyReceived).toString("utf8")).not.toContain("secret-grpc-token");
    } finally {
      decoy.close();
      if (h2Listening) h2.close();
    }
  });

  it("connects cleanly when only 127.0.0.1 serves HTTP/2", async () => {
    const h2 = NodeHttp2.createServer((req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`ipv4-ok:${req.headers.authorization}`);
    });
    await new Promise<void>((resolve) => h2.listen(0, "127.0.0.1", resolve));
    const port = (h2.address() as NodeNet.AddressInfo).port;
    try {
      const body = await runHttp2ClientWithPreload(port, "v4-token");
      expect(body).toBe("ipv4-ok:Bearer v4-token");
    } finally {
      h2.close();
    }
  });
});
