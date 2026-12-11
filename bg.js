/**
 * Background control for the server: `npm run start:bg` (and `npm run stop` / `status` / `restart`).
 *
 * The server process is detached from the terminal (it survives closing the shell) and its output
 * goes to `logs/server.log`. The pid is recorded in `logs/server.pid`.
 *
 * This is a launcher only — it does not change how the server itself runs.
 */
import { spawn, execFileSync } from "child_process";
import fs from "fs";
import net from "net";
import path from "path";
import { fileURLToPath } from "url";

const root = path.dirname(fileURLToPath(import.meta.url));
const dir = path.join(root, "logs");
const pidFile = path.join(dir, "server.pid");
const logFile = path.join(dir, "server.log");

const PORT = Number(process.env.PORT) || 3847;
const STARTUP_WAIT_MS = 8000;

const action = process.argv[2] && !process.argv[2].startsWith("-") ? process.argv[2] : "start";

function readPid() {
  try {
    const n = Number(fs.readFileSync(pidFile, "utf8").trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/** True when a process with that pid exists and is one of ours (matched on its command line). */
function isOurServer(pid) {
  try {
    const cmd = execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
    return cmd.includes("server.js");
  } catch {
    return false; // no such process
  }
}

function runningPid() {
  const pid = readPid();
  if (pid && isOurServer(pid)) return pid;
  if (pid) fs.rmSync(pidFile, { force: true }); // stale pid file
  return null;
}

/** True if something accepts TCP connections on PORT (ours or someone else's). */
function portInUse() {
  return new Promise((resolve) => {
    const sock = net.connect({ host: "127.0.0.1", port: PORT });
    sock.once("connect", () => {
      sock.destroy();
      resolve(true);
    });
    sock.once("error", () => resolve(false));
  });
}

/** Is the process alive? (signal 0 sends nothing; EPERM still means it exists.) */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

async function healthy() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch {
    return false;
  }
}

function logTail(lines = 15) {
  try {
    return fs.readFileSync(logFile, "utf8").trimEnd().split("\n").slice(-lines).join("\n");
  } catch {
    return "(no log)";
  }
}

async function start() {
  const existing = runningPid();
  if (existing) {
    console.log(`Already running (pid ${existing}). Log: ${logFile}`);
    return;
  }
  if (await portInUse()) {
    console.error(
      `Port ${PORT} is already in use by another process, so the server was NOT started.\n` +
        `  If it is a server started with "npm start" in another terminal, stop it there (Ctrl+C) and retry.\n` +
        `  Or pick another port: PORT=8080 npm run start:bg\n` +
        `  Find the process with: lsof -nP -iTCP:${PORT} -sTCP:LISTEN`
    );
    process.exitCode = 1;
    return;
  }

  fs.mkdirSync(dir, { recursive: true });
  const out = fs.openSync(logFile, "a");
  fs.writeSync(out, `\n--- start ${new Date().toISOString()} (port ${PORT}) ---\n`);
  const child = spawn(process.execPath, [path.join(root, "server.js")], {
    cwd: root,
    detached: true,
    stdio: ["ignore", out, out],
    env: process.env,
  });
  child.unref();
  fs.closeSync(out);

  // Don't report success until the server is actually answering (or has died trying).
  const deadline = Date.now() + STARTUP_WAIT_MS;
  while (Date.now() < deadline) {
    if (!alive(child.pid)) {
      console.error(`The server exited during startup (pid ${child.pid}). Last log lines:\n${logTail()}`);
      process.exitCode = 1;
      return;
    }
    if (await healthy()) break;
    await new Promise((r) => setTimeout(r, 300));
  }

  if (!alive(child.pid)) {
    console.error(`The server exited during startup (pid ${child.pid}). Last log lines:\n${logTail()}`);
    process.exitCode = 1;
    return;
  }
  fs.writeFileSync(pidFile, `${child.pid}\n`);
  const ok = await healthy();
  console.log(`Started in background (pid ${child.pid}${ok ? "" : ", not answering yet"}).`);
  console.log(`  url:  http://127.0.0.1:${PORT}`);
  console.log(`  log:  ${logFile}`);
  console.log(`  stop: npm run stop`);
}

function stop() {
  const pid = runningPid();
  if (!pid) {
    console.log("Not running.");
    return null;
  }
  process.kill(pid, "SIGTERM");
  fs.rmSync(pidFile, { force: true });
  console.log(`Stopped (pid ${pid}).`);
  return pid;
}

/**
 * After a stop, the process can take a moment to exit and release its listening socket (the kernel holds it in
 * TIME_WAIT). Wait until the port is actually free so a restart doesn't trip the "port already in use" check.
 * @returns {Promise<boolean>} false if it was still held when the deadline passed
 */
async function waitForPortFree(pid, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await portInUse())) return true;
    if (pid && alive(pid)) process.kill(pid, "SIGTERM"); // in case the first signal was missed
    await new Promise((r) => setTimeout(r, 250));
  }
  return !(await portInUse());
}

switch (action) {
  case "start":
    await start();
    break;
  case "stop":
    stop();
    break;
  case "status": {
    const pid = runningPid();
    console.log(pid ? `Running (pid ${pid}). Log: ${logFile}` : "Not running.");
    if (!pid) process.exitCode = 1;
    break;
  }
  case "restart": {
    const stopped = stop();
    if (stopped && !(await waitForPortFree(stopped))) {
      console.error(
        `Port ${PORT} is still in use 8s after stopping pid ${stopped}, so the server was NOT started.\n` +
          `  Find what holds it: lsof -nP -iTCP:${PORT} -sTCP:LISTEN`
      );
      process.exitCode = 1;
      break;
    }
    await start();
    break;
  }
  default:
    console.error(`Unknown action "${action}". Use: start (default) | stop | status | restart`);
    process.exitCode = 2;
}
