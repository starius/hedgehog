#!/usr/bin/env node
// Integration tests for hedgehog flows on regtest:
// 1) Honest close: latest tx0/tx1 accepted (with CSV).
// 2) Stale N-1: conditional revocation overrides.
// 3) Stale N-2: full revocation penalty succeeds.
import fs from "fs";
import path from "path";
import { spawn } from "child_process";
import puppeteer from "puppeteer-core";

const repoRoot = path.resolve(".");
const hedgehogDir = repoRoot;

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], ...opts });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", d => (stdout += d.toString()));
    child.stderr.on("data", d => (stderr += d.toString()));
    child.on("exit", code => {
      if (code === 0) resolve(stdout.trim());
      else reject(new Error(`${cmd} ${args.join(" ")} failed (${code}): ${stderr.trim()}`));
    });
  });
}

async function startBitcoind() {
  const datadir = fs.mkdtempSync("/tmp/hedgehog-bitcoind-");
  const baseP2P = 18444;
  const baseRPC = 18443;
  const offset = Math.floor(Date.now() / 1000) % 1000;
  const p2pPort = baseP2P + offset;
  const rpcPort = baseRPC + offset;
  fs.writeFileSync(path.join(datadir, "bitcoin.conf"), `regtest=1\nfallbackfee=0.0002\nserver=1\nport=${p2pPort}\nrpcport=${rpcPort}\n`);
  const args = ["-regtest", `-datadir=${datadir}`, `-rpcport=${rpcPort}`, `-port=${p2pPort}`];
  console.log("Starting bitcoind:", ["bitcoind", ...args].join(" "));
  const bitcoind = spawn("bitcoind", args, { stdio: ["ignore", "pipe", "pipe"] });
  bitcoind.stdout.on("data", d => process.stdout.write(`[bitcoind] ${d}`));
  bitcoind.stderr.on("data", d => process.stderr.write(`[bitcoind] ${d}`));
  const cookiePath = path.join(datadir, "regtest", ".cookie");
  for (let i = 0; i < 100 && !fs.existsSync(cookiePath); i++) await new Promise(r => setTimeout(r, 100));
  for (let i = 0; i < 100; i++) {
    try {
      await run("bitcoin-cli", ["-regtest", `-datadir=${datadir}`, `-rpcport=${rpcPort}`, "getblockcount"]);
      break;
    } catch {
      await new Promise(r => setTimeout(r, 200));
      if (bitcoind.exitCode !== null) throw new Error("bitcoind exited early");
    }
  }
  const base = ["-regtest", `-datadir=${datadir}`, `-rpcport=${rpcPort}`];
  await run("bitcoin-cli", [...base, "createwallet", "demo"]);
  const addr = await run("bitcoin-cli", [...base, "-rpcwallet=demo", "getnewaddress"]);
  await run("bitcoin-cli", [...base, "-rpcwallet=demo", "generatetoaddress", "101", addr]);
  return { datadir, rpcPort, cliBase: base, bitcoind };
}

async function startServer() {
  const srv = spawn("python3", ["-m", "http.server", "8000"], { cwd: hedgehogDir, stdio: "ignore" });
  await new Promise(r => setTimeout(r, 300));
  return srv;
}

async function launchBrowser() {
  const candidates = ["chromium", "chromium-browser", process.env.CHROME, "google-chrome", "google-chrome-stable"].filter(Boolean);
  let executablePath = process.env.PUPPETEER_EXECUTABLE_PATH || null;
  if (!executablePath) {
    for (const c of candidates) {
      try {
        const found = await run("which", [c]);
        if (found) {
          executablePath = found.trim();
          break;
        }
      } catch {
        continue;
      }
    }
  }
  if (!executablePath) {
    const puppeteerBundled = await import("puppeteer");
    executablePath = puppeteerBundled.executablePath();
  }
  return puppeteer.launch({ headless: true, executablePath, args: ["--no-sandbox"] });
}

async function setupHarness() {
  const bitcoind = await startBitcoind();
  const server = await startServer();
  const browser = await launchBrowser();
  const alice = await browser.newPage();
  const bob = await browser.newPage();
  alice.on("dialog", async d => {
    const msg = d.message();
    if (msg.includes("channel opening info")) return d.accept();
    if (msg.includes("Enter the data your counterparty sent you")) return d.accept(globalThis.lastBlob || "");
    if (msg.includes("Enter the data from your counterparty")) return d.accept(JSON.stringify(globalThis.queueForAlice.shift()));
    return d.accept();
  });
  bob.on("dialog", async d => {
    const msg = d.message();
    if (msg.includes("txid")) {
      const addrLine = globalThis.logsBob.find(l => l.startsWith("address:"));
      const fundAddr = addrLine.split("address:")[1].trim();
      const txid = await run("bitcoin-cli", [...bitcoind.cliBase, "-rpcwallet=demo", "sendtoaddress", fundAddr, "0.0001"]);
      const mineAddr = await run("bitcoin-cli", [...bitcoind.cliBase, "-rpcwallet=demo", "getnewaddress"]);
      await run("bitcoin-cli", [...bitcoind.cliBase, "-rpcwallet=demo", "generatetoaddress", "1", mineAddr]);
      return d.accept(txid);
    }
    if (msg.includes("vout")) return d.accept("0");
    if (msg.includes("amount")) return d.accept("10000");
    if (msg.includes("Alice's pubkey and revocation hash")) return d.accept(globalThis.alicePair);
    if (msg.includes("Enter the data from your counterparty")) return d.accept(JSON.stringify(globalThis.queueForBob.shift()));
    return d.accept();
  });
  globalThis.logsAlice = [];
  globalThis.logsBob = [];
  alice.on("console", m => globalThis.logsAlice.push(m.text()));
  bob.on("console", m => globalThis.logsBob.push(m.text()));
  await alice.goto("http://localhost:8000/index.html");
  await bob.goto("http://localhost:8000/index.html?bob=true");
  // Extract Alice's pubkey/hash directly from the page.
  globalThis.alicePair = await alice.evaluate(() => {
    const pub = Object.keys(hedgehog.keypairs)[0];
    const rh = hedgehog.keypairs[pub].revocation_hash;
    return JSON.stringify([pub, rh]);
  });
  globalThis.queueForAlice = [];
  globalThis.queueForBob = [];
  return { bitcoind, server, browser, alice, bob };
}

async function openChannel(alice, bob) {
  await bob.evaluate(() => hedgehog.openChannel(true));
  for (let i = 0; i < 50 && !globalThis.lastBlob; i++) {
    const line = globalThis.logsBob.find(l => l.includes('"sig_1"'));
    if (line) {
      globalThis.lastBlob = line;
      break;
    }
    await new Promise(r => setTimeout(r, 100));
  }
  await alice.evaluate(() => hedgehog.openChannel(false));
  const chanId = await alice.evaluate(() => Object.keys(hedgehog.state)[0]);
  return chanId;
}

async function stateSnapshot(page) {
  return page.evaluate(() => {
    const [cid, st] = Object.entries(hedgehog.state)[0];
    return { cid, balances: st.balances, hashesA: st.alices_revocation_hashes.length, hashesB: st.bobs_revocation_hashes.length };
  });
}

async function scenarioRunner(name, fn) {
  console.log(`\n=== ${name} ===`);
  let ctx;
  try {
    ctx = await setupHarness();
    await fn(ctx);
    console.log(`${name}: PASS`);
  } catch (e) {
    console.error(`${name}: FAIL -> ${e.message}`);
  } finally {
    if (ctx?.browser) await ctx.browser.close();
    if (ctx?.server) ctx.server.kill("SIGINT");
    if (ctx?.bitcoind?.bitcoind) ctx.bitcoind.bitcoind.kill("SIGINT");
  }
}

async function testHonestClose({ alice, bob, bitcoind }) {
  const chanId = await openChannel(alice, bob);
  // simple send to create latest tx0
  const send = await alice.evaluate(() => hedgehog.send(Object.keys(hedgehog.state)[0], 1000));
  globalThis.queueForBob.push(send);
  await bob.evaluate(() => hedgehog.receive());
  const latest = await bob.evaluate(() => {
    const st = Object.values(hedgehog.state)[0];
    return st.latest_force_close_txs[0];
  });
  const latestTxid = await run("bitcoin-cli", [...bitcoind.cliBase, "sendrawtransaction", latest]);
  console.log("latest tx0 broadcast", latestTxid);
  const mineAddr = await run("bitcoin-cli", [...bitcoind.cliBase, "-rpcwallet=demo", "getnewaddress"]);
  await run("bitcoin-cli", [...bitcoind.cliBase, "-rpcwallet=demo", "generatetoaddress", "6", mineAddr]);
  const tx1 = await bob.evaluate(() => Object.values(hedgehog.state)[0].latest_force_close_txs[1]);
  const res1 = await run("bitcoin-cli", [...bitcoind.cliBase, "sendrawtransaction", tx1]);
  console.log("tx1 broadcast", res1);
}

async function testCondRevoke({ alice, bob, bitcoind }) {
  await openChannel(alice, bob);
  const send1 = await alice.evaluate(() => hedgehog.send(Object.keys(hedgehog.state)[0], 6000));
  globalThis.queueForBob.push(send1);
  await bob.evaluate(() => hedgehog.receive());
  const stale = await bob.evaluate(() => {
    const st = Object.values(hedgehog.state)[0];
    return { tx0: st.latest_force_close_txs[0], txid: tapscript.Tx.util.getTxid(tapscript.Tx.decode(st.latest_force_close_txs[0])) };
  });
  const send2 = await bob.evaluate(() => hedgehog.send(Object.keys(hedgehog.state)[0], 1000));
  globalThis.queueForAlice.push(send2);
  await alice.evaluate(() => hedgehog.receive());
  const cond = await alice.evaluate(txid => {
    const st = Object.values(hedgehog.state)[0];
    return st.txids_to_watch_for[txid]?.conditional_revocation_tx;
  }, stale.txid);
  if (!cond) throw new Error("no conditional revocation tx");
  await run("bitcoin-cli", [...bitcoind.cliBase, "sendrawtransaction", stale.tx0]);
  const res = await run("bitcoin-cli", [...bitcoind.cliBase, "sendrawtransaction", cond]);
  console.log("conditional revoke broadcast", res);
}

async function testFullRevoke({ alice, bob, bitcoind }) {
  await openChannel(alice, bob);
  const send1 = await alice.evaluate(() => hedgehog.send(Object.keys(hedgehog.state)[0], 6000));
  globalThis.queueForBob.push(send1);
  await bob.evaluate(() => hedgehog.receive());
  const stale = await bob.evaluate(() => {
    const st = Object.values(hedgehog.state)[0];
    return { tx0: st.latest_force_close_txs[0], txid: tapscript.Tx.util.getTxid(tapscript.Tx.decode(st.latest_force_close_txs[0])) };
  });
  const send2 = await bob.evaluate(() => hedgehog.send(Object.keys(hedgehog.state)[0], 1000));
  globalThis.queueForAlice.push(send2);
  await alice.evaluate(() => hedgehog.receive());
  // Alternate a couple of sends to get full_revocation_tx
  for (let i = 0; i < 4; i++) {
    const sA = await alice.evaluate(() => hedgehog.send(Object.keys(hedgehog.state)[0], 500));
    globalThis.queueForBob.push(sA);
    await bob.evaluate(() => hedgehog.receive());
    const sB = await bob.evaluate(() => hedgehog.send(Object.keys(hedgehog.state)[0], 500));
    globalThis.queueForAlice.push(sB);
    try { await alice.evaluate(() => hedgehog.receive()); } catch {}
  }
  const full = await alice.evaluate(txid => {
    const st = Object.values(hedgehog.state)[0];
    return st.txids_to_watch_for[txid]?.full_revocation_tx;
  }, stale.txid);
  if (!full) throw new Error("no full revocation tx");
  await run("bitcoin-cli", [...bitcoind.cliBase, "sendrawtransaction", stale.tx0]);
  const res = await run("bitcoin-cli", [...bitcoind.cliBase, "sendrawtransaction", full]);
  console.log("full revoke broadcast", res);
}

async function main() {
  await scenarioRunner("Honest close", testHonestClose);
  await scenarioRunner("Conditional revoke N-1", testCondRevoke);
  await scenarioRunner("Full revoke N-2", testFullRevoke);
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});
