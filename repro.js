#!/usr/bin/env node
// Drives the existing hedgehog/index.html in headless Chromium and shows the
// full-revocation preimage bug: a third state update is rejected with
// "invalid full-rev data (wrg pmg)".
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
  // Launch regtest bitcoind with a temp datadir and unique ports.
  const datadir = fs.mkdtempSync("/tmp/hedgehog-bitcoind-");
  const baseP2P = 18444;
  const baseRPC = 18443;
  // Pick a free-ish offset based on time to avoid conflicts.
  const offset = Math.floor(Date.now() / 1000) % 1000;
  const p2pPort = baseP2P + offset;
  const rpcPort = baseRPC + offset;
  const conf = path.join(datadir, "bitcoin.conf");
  fs.writeFileSync(conf, `regtest=1\nfallbackfee=0.0002\nserver=1\nport=${p2pPort}\nrpcport=${rpcPort}\n`);
  const bitcoindArgs = ["-regtest", `-datadir=${datadir}`, `-rpcport=${rpcPort}`, `-port=${p2pPort}`];
  console.log("Starting bitcoind:", ["bitcoind", ...bitcoindArgs].join(" "));
  const bitcoind = spawn("bitcoind", bitcoindArgs, { stdio: ["ignore", "pipe", "pipe"] });
  bitcoind.stdout.on("data", d => process.stdout.write(`[bitcoind] ${d}`));
  bitcoind.stderr.on("data", d => process.stderr.write(`[bitcoind] ${d}`));
  // Wait for RPC ready (cookie-based auth).
  const cookiePath = path.join(datadir, "regtest", ".cookie");
  let cookieReady = false;
  for (let i = 0; i < 100; i++) {
    if (fs.existsSync(cookiePath)) break;
    await new Promise(r => setTimeout(r, 200));
    if (bitcoind.exitCode !== null) throw new Error("bitcoind exited early");
  }
  for (let i = 0; i < 100; i++) {
    try {
      await run("bitcoin-cli", ["-regtest", `-datadir=${datadir}`, `-rpcport=${rpcPort}`, "getblockcount"]);
      cookieReady = true;
      break;
    } catch {
      await new Promise(r => setTimeout(r, 500));
      if (bitcoind.exitCode !== null) throw new Error("bitcoind exited early");
    }
  }
  if (!cookieReady) throw new Error("bitcoind RPC not ready");
  const base = ["-regtest", `-datadir=${datadir}`, `-rpcport=${rpcPort}`];
  console.log("bitcoin-cli base:", ["bitcoin-cli", ...base].join(" "));
  await run("bitcoin-cli", [...base, "createwallet", "demo"]);
  const addr = await run("bitcoin-cli", [...base, "-rpcwallet=demo", "getnewaddress"]);
  await run("bitcoin-cli", [...base, "-rpcwallet=demo", "generatetoaddress", "101", addr]);
  return { datadir, bitcoind, rpcPort, cliBase: base };
}

async function startServer() {
  const srv = spawn("python3", ["-m", "http.server", "8000"], { cwd: hedgehogDir, stdio: "ignore" });
  await new Promise(r => setTimeout(r, 500));
  return srv;
}

async function main() {
  let bitcoind, server, browser;
  try {
    const started = await startBitcoind();
    bitcoind = started.bitcoind;
    const datadir = started.datadir;
    const rpcPort = started.rpcPort;
    const cliBase = started.cliBase;
    server = await startServer();

    // Find a chromium binary automatically; prefer bundled puppeteer download, then env, then path search.
    let executablePath = null;
    if (process.env.PUPPETEER_EXECUTABLE_PATH) executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
    if (!executablePath) {
      const candidates = [
        "chromium", // prefer Nix/dev-shell chromium on PATH
        "chromium-browser",
        process.env.CHROME,
        "google-chrome",
        "google-chrome-stable",
      ].filter(Boolean);
      for (const c of candidates) {
        try {
          const found = await run("which", [c]);
          if (found) {
            executablePath = found.trim();
            break;
          }
        } catch (_e) {
          continue;
        }
      }
    }
    if (!executablePath) {
      try {
        const puppeteerBundled = await import("puppeteer");
        const bundledPath = puppeteerBundled.executablePath();
        if (bundledPath && fs.existsSync(bundledPath)) executablePath = bundledPath;
      } catch (_e) {
        // ignore
      }
    }
    if (!executablePath) throw new Error("Could not find a Chromium/Chrome executable. Set PUPPETEER_EXECUTABLE_PATH.");

    browser = await puppeteer.launch({
      headless: true,
      executablePath,
      args: ["--no-sandbox"],
    });

  const alice = await browser.newPage();
  const bob = await browser.newPage();

  // Capture console logs.
  const logsAlice = [];
  const logsBob = [];
  alice.on("console", msg => logsAlice.push(msg.text()));
  bob.on("console", msg => logsBob.push(msg.text()));

  await alice.goto("http://localhost:8000/index.html");
  await bob.goto("http://localhost:8000/index.html?bob=true");

  const patchInternalKey = page => page.evaluate(() => {
    const priv = "1".padEnd(64, "1"); // simple fixed valid privkey
    const internalKey = nobleSecp256k1.getPublicKey(priv, true).substring(2);
    hedgehog.__internalKey = internalKey;
    const origGetPubKey = tapscript.Tap.getPubKey;
    tapscript.Tap.getPubKey = (pubkey, opts) => {
      if (pubkey === "ab".repeat(32)) return origGetPubKey(internalKey, opts);
      return origGetPubKey(pubkey, opts);
    };
    hedgehog.makeAddress = (chan_id, scripts) => {
      var tree = scripts.map(s => tapscript.Tap.encodeScript(s));
      var [tpubkey] = tapscript.Tap.getPubKey(internalKey, { tree });
      return tapscript.Address.p2tr.fromPubKey(tpubkey, hedgehog.network);
    };
  });

  await patchInternalKey(alice);
  await patchInternalKey(bob);

  // Instrument full-revocation checks to capture expected/provided hashes.
  const instrumentReceive = page => page.evaluate(() => {
    if (hedgehog.__instrumented) return;
    hedgehog.__instrumented = true;
    const origReceive = hedgehog.receive;
    hedgehog.receive = async data => {
      const log = hedgehog.__fullRevLogs || [];
      hedgehog.__fullRevLogs = log;
      try {
        // run original function but intercept full-revocation variables by monkey patching alert
        let lastAlert = null;
        const origAlert = window.alert;
        window.alert = msg => { lastAlert = msg; throw new Error(msg); };
        try {
          const res = await origReceive(data);
          window.alert = origAlert;
          return res;
        } catch (e) {
          window.alert = origAlert;
          if (lastAlert && lastAlert.includes("full-rev")) {
            log.push({ alert: lastAlert });
            return;
          }
          throw e;
        }
      } catch (e) {
        log.push({ error: e.message || String(e) });
        throw e;
      }
    };
  });

  await instrumentReceive(alice);
  await instrumentReceive(bob);

  // Alice generates key/hash; grab it.
  await new Promise(r => setTimeout(r, 300));
  const pairLine = logsAlice.find(l => l.startsWith("["));
  if (!pairLine) throw new Error("Alice pubkey/hash not found");
  const alicePair = JSON.parse(pairLine);

  // Bob dialog handler: txid, vout, amount prompts and alerts.
  const rpcBase = cliBase;
  let lastBobAlert = "";
  const bobAlerts = [];

  const queueForAlice = [];
  const queueForBob = [];

  bob.on("dialog", async dialog => {
    const msg = dialog.message();
    if (msg.includes("txid")) {
      // Wait until the address is logged, then fund and respond with txid.
      let addrLine;
      for (let i = 0; i < 20; i++) {
        addrLine = logsBob.find(l => l.startsWith("address:"));
        if (addrLine) break;
        await new Promise(r => setTimeout(r, 100));
      }
      if (!addrLine) throw new Error("Bob funding address not logged");
      const fundAddr = addrLine.split("address:")[1].trim();
      console.log("Funding Bob address via:", ["bitcoin-cli", ...rpcBase, "-rpcwallet=demo", "sendtoaddress", fundAddr, "0.0001"].join(" "));
      const txid = await run("bitcoin-cli", [...rpcBase, "-rpcwallet=demo", "sendtoaddress", fundAddr, "0.0001"]);
      const mineAddr = await run("bitcoin-cli", [...rpcBase, "-rpcwallet=demo", "getnewaddress"]);
      await run("bitcoin-cli", [...rpcBase, "-rpcwallet=demo", "generatetoaddress", "1", mineAddr]);
      await dialog.accept(txid);
    } else if (msg.includes("vout")) {
      await dialog.accept("0");
    } else if (msg.includes("amount")) {
      await dialog.accept("10000");
    } else if (msg.includes("Alice's pubkey and revocation hash")) {
      await dialog.accept(JSON.stringify(alicePair));
    } else if (msg.toLowerCase().includes("yay")) {
      await dialog.accept();
    } else if (msg.includes("Enter the data from your counterparty")) {
      const next = queueForBob.shift();
      await dialog.accept(JSON.stringify(next));
    } else {
      lastBobAlert = msg;
      bobAlerts.push(msg);
      await dialog.accept();
    }
  });

  let lastBlobFromBob = null;
  let lastAlert = "";
  const aliceAlerts = [];

  // Alice dialog handler for confirm and alerts.
  alice.on("dialog", async dialog => {
    const msg = dialog.message();
    if (msg.includes("channel opening info")) {
      await dialog.accept();
    } else if (msg.includes("Enter the data your counterparty sent you")) {
      await dialog.accept(lastBlobFromBob || "");
    } else if (msg.includes("Enter the data from your counterparty")) {
      const next = queueForAlice.shift();
      await dialog.accept(JSON.stringify(next));
    } else {
      lastAlert = msg;
      aliceAlerts.push(msg);
      await dialog.accept();
    }
  });

  // Bob opens channel, needs to see address then answer prompts.
  await bob.evaluate(() => hedgehog.openChannel(true));

  // Bob now prints channel blob to console.
  let chanBlobLine;
  for (let i = 0; i < 50; i++) {
    chanBlobLine = logsBob.find(l => l.includes('"sig_1"'));
    if (chanBlobLine) break;
    await new Promise(r => setTimeout(r, 100));
  }
  if (!chanBlobLine) throw new Error("Channel blob not found");
  lastBlobFromBob = chanBlobLine;

  // Alice accepts channel.
  await alice.evaluate(() => hedgehog.openChannel(false));

  const logState = async label => {
    const a = await alice.evaluate(() => {
      const [chanId, st] = Object.entries(hedgehog.state)[0];
      return { chanId, balances: st.balances, aliceHashes: st.alices_revocation_hashes.length, bobHashes: st.bobs_revocation_hashes.length, iWasLast: st.i_was_last_to_send };
    });
    const b = await bob.evaluate(() => {
      const [chanId, st] = Object.entries(hedgehog.state)[0];
      return { chanId, balances: st.balances, aliceHashes: st.alices_revocation_hashes.length, bobHashes: st.bobs_revocation_hashes.length, iWasLast: st.i_was_last_to_send };
    });
    console.log(label, { alice: a, bob: b });
  };

  await logState("post-open");
  const chanId = await alice.evaluate(() => Object.keys(hedgehog.state)[0]);

  // Alice sends first payment to Bob (state 2).
  const send1 = await alice.evaluate(() => hedgehog.send(Object.keys(hedgehog.state)[0], 6000));
  console.log("send1", send1);
  queueForBob.push(send1);
  await bob.evaluate(() => hedgehog.receive());
  await logState("after send1->bob receive");
  // Capture Bob's stale tx0 (the one he could later broadcast) while he is richest.
  const bobStaleTx0 = await bob.evaluate(() => {
    const st = Object.values(hedgehog.state)[0];
    const tx0Hex = st.latest_force_close_txs[0];
    const txid = tapscript.Tx.util.getTxid(tapscript.Tx.decode(tx0Hex));
    return { tx0Hex, txid };
  });
  console.log("Captured Bob stale tx0", bobStaleTx0);

  // Also capture Alice's view of that same state (may differ if witness ordering differs).
  const aliceViewStaleTx0 = await alice.evaluate(txid => {
    const st = Object.values(hedgehog.state)[0];
    const tx0Hex = st.latest_force_close_txs[0];
    const txidLocal = tapscript.Tx.util.getTxid(tapscript.Tx.decode(tx0Hex));
    return { tx0Hex, txidLocal };
  });
  console.log("Alice view of stale tx0", aliceViewStaleTx0);
  try {
    const decA = await run("bitcoin-cli", [...rpcBase, "decoderawtransaction", aliceViewStaleTx0.tx0Hex]);
    const decB = await run("bitcoin-cli", [...rpcBase, "decoderawtransaction", bobStaleTx0.tx0Hex]);
    console.log("Decoded Alice-view stale tx0:", decA);
    console.log("Decoded Bob stale tx0:", decB);
  } catch (e) {
    console.log("Failed to decode stale tx0 views:", e.message);
  }

  // Bob sends back (state 3).
  const send2 = await bob.evaluate(() => hedgehog.send(Object.keys(hedgehog.state)[0], 1000));
  console.log("send2", send2);
  queueForAlice.push(send2);
  await alice.evaluate(() => hedgehog.receive());
  await logState("after send2->alice receive");

  // Alternate sends until Alice builds a full_revocation_tx for the stale tx0.
  let fullRevHex = null;
  let lastSender = "bob";
  for (let i = 0; i < 10 && !fullRevHex; i++) {
    if (lastSender === "bob") {
      const sendA = await alice.evaluate(() => hedgehog.send(Object.keys(hedgehog.state)[0], 500));
      console.log("send-next (alice)", sendA);
      queueForBob.push(sendA);
      await bob.evaluate(() => hedgehog.receive());
      lastSender = "alice";
      await logState(`after alice send ${i}`);
    } else {
      const sendB = await bob.evaluate(() => hedgehog.send(Object.keys(hedgehog.state)[0], 500));
      console.log("send-next (bob)", sendB);
      queueForAlice.push(sendB);
      try {
        await alice.evaluate(() => hedgehog.receive());
      } catch {
        // ignore alert; continue
      }
      lastSender = "bob";
      await logState(`after bob send ${i}`);
      fullRevHex = await alice.evaluate((txid, cid) => {
        const st = hedgehog.state[cid];
        return st.txids_to_watch_for[txid] && st.txids_to_watch_for[txid].full_revocation_tx;
      }, bobStaleTx0.txid, chanId);
    }
  }

  if (!fullRevHex) {
    throw new Error("Did not obtain full_revocation_tx for stale tx0");
  }

  const aliceRevLogs = await alice.evaluate(() => hedgehog.__fullRevLogs || []);
  const bobRevLogs = await bob.evaluate(() => hedgehog.__fullRevLogs || []);
  console.log("Alice full-rev logs:", aliceRevLogs);
  console.log("Bob full-rev logs:", bobRevLogs);
  console.log("Alice alerts:", aliceAlerts);
  console.log("Bob alerts:", bobAlerts);

  // Inspect the latest (non-stale) force-close tx to ensure it is valid.
  const latestTx = await bob.evaluate(() => {
    const st = Object.values(hedgehog.state)[0];
    const tx0Hex = st.latest_force_close_txs[0];
    const txid = tapscript.Tx.util.getTxid(tapscript.Tx.decode(tx0Hex));
    return { tx0Hex, txid };
  });
  console.log("Latest force-close tx0", latestTx.txid);
  try {
    const res = await run("bitcoin-cli", [...rpcBase, "testmempoolaccept", JSON.stringify([latestTx.tx0Hex])]);
    console.log("latest tx0 testmempoolaccept:", res);
  } catch (e) {
    console.log("latest tx0 testmempoolaccept failed:", e.message);
  }
  try {
    const decoded = await run("bitcoin-cli", [...rpcBase, "decoderawtransaction", latestTx.tx0Hex]);
    console.log("Decoded latest tx0:", decoded);
  } catch (e) {
    console.log("Failed to decode latest tx0:", e.message);
  }

  // Broadcast stale tx0 (Bob cheating) then attempt Alice's justice tx on regtest.
  console.log("Broadcasting Bob's stale tx0", bobStaleTx0.txid);
  let tx0Accepted = false;
  try {
    const res = await run("bitcoin-cli", [...rpcBase, "testmempoolaccept", JSON.stringify([bobStaleTx0.tx0Hex])]);
    console.log("stale tx0 testmempoolaccept:", res);
  } catch (e) {
    console.log("stale tx0 testmempoolaccept failed:", e.message);
  }
  try {
    const broadcastTx0 = await run("bitcoin-cli", [...rpcBase, "sendrawtransaction", bobStaleTx0.tx0Hex]);
    console.log("tx0 broadcast result:", broadcastTx0);
    tx0Accepted = true;
  } catch (e) {
    console.log("tx0 REJECTED:", e.message);
  }
  try {
    const decoded = await run("bitcoin-cli", [...rpcBase, "decoderawtransaction", bobStaleTx0.tx0Hex]);
    console.log("Decoded stale tx0:", decoded);
  } catch (e) {
    console.log("Failed to decode stale tx0:", e.message);
  }
  let justiceResult = null;
  if (tx0Accepted) {
    const mineAddr = await run("bitcoin-cli", [...rpcBase, "-rpcwallet=demo", "getnewaddress"]);
    await run("bitcoin-cli", [...rpcBase, "-rpcwallet=demo", "generatetoaddress", "1", mineAddr]);
    try {
      justiceResult = await run("bitcoin-cli", [...rpcBase, "sendrawtransaction", fullRevHex]);
      console.log("Justice tx ACCEPTED:", justiceResult);
    } catch (e) {
      console.log("Justice tx REJECTED:", e.message);
    }
  } else {
    console.log("Skipping justice broadcast because tx0 was rejected.");
  }

  console.log("Done. Stale tx0", bobStaleTx0.txid, "justice tx result", justiceResult);
  } finally {
    if (browser) await browser.close();
    if (server) server.kill("SIGINT");
    if (bitcoind) bitcoind.kill("SIGINT");
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
