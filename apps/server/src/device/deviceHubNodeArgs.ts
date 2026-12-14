// expo-device-hub detaches emulators without hiding their Windows console. Closing that
// console terminates the emulator; keep the workaround scoped to the hub process.
const WINDOWS_EMULATOR_PRELOAD = `
import childProcess from "node:child_process";
import { basename } from "node:path";
const spawn = childProcess.spawn;
childProcess.spawn = function(command, ...args) {
  if (typeof command === "string" && basename(command).toLowerCase() === "emulator.exe") {
    const index = Array.isArray(args[0]) ? 1 : 0;
    args[index] = { ...args[index], detached: false, windowsHide: true };
  }
  return Reflect.apply(spawn, this, [command, ...args]);
};
`;

// Android Emulator binds gRPC to 8554 on both loopback families by default; if another
// service (such as RTSP/mediamtx) holds 127.0.0.1:8554, QEMU falls back to [::1]:8554
// while still advertising grpc.port=8554. serve-emu connects to http://127.0.0.1:<port>
// directly, so race both loopback families for the HTTP/2 SETTINGS preface.
const LOOPBACK_H2_PRELOAD = `
import http2 from "node:http2";
import net from "node:net";
import { Duplex } from "node:stream";
import { syncBuiltinESMExports } from "node:module";

const H2_PREFACE = Buffer.from("PRI * HTTP/2.0\\r\\n\\r\\nSM\\r\\n\\r\\n");

const isH2Settings = (buf) =>
  buf.length >= 9 &&
  buf[3] === 0x04 &&
  (buf[4] & 0xfe) === 0 &&
  (buf[5] & 0x7f) === 0 &&
  buf[6] === 0 &&
  buf[7] === 0 &&
  buf[8] === 0;

const createLoopbackH2Socket = (port) => {
  let winner = null;
  let settled = false;
  let skipPreface = H2_PREFACE.length;
  const pendingWrites = [];
  const candidates = ["127.0.0.1", "::1"].map((host) => ({
    host,
    socket: net.connect({ host, port }),
    connected: false,
    dead: false,
    rxChunks: [],
    rxLen: 0,
    lastErr: null,
  }));

  const writeFiltered = (socket, buf, cb) => {
    if (skipPreface > 0) {
      if (buf.length <= skipPreface) {
        skipPreface -= buf.length;
        cb();
        return;
      }
      const rest = buf.subarray(skipPreface);
      skipPreface = 0;
      socket.write(rest, cb);
      return;
    }
    socket.write(buf, cb);
  };

  const duplex = new Duplex({
    read() {
      if (winner) winner.resume();
    },
    write(chunk, enc, cb) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, enc);
      if (winner) {
        writeFiltered(winner, buf, cb);
      } else {
        pendingWrites.push([buf, cb]);
      }
    },
    final(cb) {
      if (winner) winner.end(cb);
      else pendingWrites.push([null, cb]);
    },
    destroy(err, cb) {
      clearTimeout(fallbackTimer);
      for (const c of candidates) c.socket.destroy();
      cb(err);
    },
  });
  duplex.setNoDelay = (v) => {
    if (winner) winner.setNoDelay(v);
    return duplex;
  };
  duplex.setKeepAlive = (e, d) => {
    if (winner) winner.setKeepAlive(e, d);
    return duplex;
  };
  duplex.setTimeout = (ms, cb) => {
    if (winner) winner.setTimeout(ms, cb);
    return duplex;
  };
  duplex.ref = () => {
    if (winner) winner.ref();
    return duplex;
  };
  duplex.unref = () => {
    if (winner) winner.unref();
    return duplex;
  };

  const pick = (chosen) => {
    if (settled) return;
    settled = true;
    clearTimeout(fallbackTimer);
    winner = chosen.socket;
    winner.setNoDelay(true);
    for (const c of candidates) {
      if (c !== chosen) {
        c.socket.removeAllListeners();
        c.socket.destroy();
      }
    }
    winner.removeAllListeners("data");
    winner.removeAllListeners("error");
    winner.removeAllListeners("close");
    winner.removeAllListeners("end");

    const rx = Buffer.concat(chosen.rxChunks);
    chosen.rxChunks.length = 0;

    for (const [buf, cb] of pendingWrites) {
      if (buf === null) winner.end(cb);
      else writeFiltered(winner, buf, cb);
    }
    pendingWrites.length = 0;

    if (rx.length > 0 && !duplex.push(rx)) winner.pause();
    winner.on("data", (d) => {
      if (!duplex.push(d)) winner.pause();
    });
    winner.on("end", () => duplex.push(null));
    winner.on("error", (e) => duplex.destroy(e));
    winner.on("close", () => {
      if (!duplex.destroyed) duplex.destroy();
    });
    duplex.emit("connect");
  };

  const checkDead = () => {
    if (settled) return;
    const alive = candidates.filter((c) => !c.dead);
    if (alive.length === 0) {
      settled = true;
      clearTimeout(fallbackTimer);
      const err =
        candidates[0].lastErr ||
        candidates[1].lastErr ||
        new Error(\`Could not connect to 127.0.0.1:\${port}\`);
      for (const [, cb] of pendingWrites) cb(err);
      pendingWrites.length = 0;
      duplex.destroy(err);
    }
  };

  const fallbackTimer = setTimeout(() => {
    if (settled) return;
    const chosen = candidates.find((c) => !c.dead && c.connected);
    if (chosen) pick(chosen);
  }, 500);
  fallbackTimer.unref?.();

  for (const c of candidates) {
    c.socket.setNoDelay(true);
    c.socket.on("connect", () => {
      c.connected = true;
      c.socket.write(H2_PREFACE);
    });
    c.socket.on("data", (chunk) => {
      if (settled) return;
      c.rxChunks.push(chunk);
      c.rxLen += chunk.length;
      if (c.rxLen >= 9) {
        if (isH2Settings(Buffer.concat(c.rxChunks))) {
          pick(c);
        } else {
          c.dead = true;
          c.socket.destroy();
          checkDead();
        }
      }
    });
    c.socket.on("error", (e) => {
      if (settled) return;
      c.dead = true;
      c.lastErr = e;
      checkDead();
    });
    c.socket.on("close", () => {
      if (settled) return;
      c.dead = true;
      checkDead();
    });
  }

  return duplex;
};

const origConnect = http2.connect;
http2.connect = function(authority, options, listener) {
  let opts = options;
  let cb = listener;
  if (typeof options === "function") {
    cb = options;
    opts = undefined;
  }
  if (!opts?.createConnection) {
    try {
      const parsed = new URL(String(authority));
      if (parsed.protocol === "http:" && parsed.hostname === "127.0.0.1" && parsed.port) {
        const port = Number(parsed.port);
        if (Number.isInteger(port) && port > 0 && port <= 65535) {
          const nextOpts = { ...opts, createConnection: () => createLoopbackH2Socket(port) };
          return cb
            ? origConnect.call(this, authority, nextOpts, cb)
            : origConnect.call(this, authority, nextOpts);
        }
      }
    } catch {}
  }
  return Reflect.apply(origConnect, this, [authority, options, listener]);
};
syncBuiltinESMExports();
`;

export const deviceHubNodeArgs = (entryPath: string, platform: NodeJS.Platform): string[] => {
  const preload =
    platform === "win32"
      ? `${WINDOWS_EMULATOR_PRELOAD}\n${LOOPBACK_H2_PRELOAD}`
      : LOOPBACK_H2_PRELOAD;
  return ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, entryPath];
};
