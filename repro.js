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
  // Launch regtest bitcoind with a temp datadir.
  const datadir = fs.mkdtempSync("/tmp/hedgehog-bitcoind-");
  const conf = path.join(datadir, "bitcoin.conf");
  fs.writeFileSync(conf, "regtest=1\nfallbackfee=0.0002\n");
  const bitcoind = spawn("bitcoind", ["-regtest", `-datadir=${datadir}`], { stdio: "ignore" });
  // Wait for RPC ready
  for (let i = 0; i < 30; i++) {
    try {
      await run("bitcoin-cli", ["-regtest", `-datadir=${datadir}`, "getblockcount"]);
      break;
    } catch {
      await new Promise(r => setTimeout(r, 500));
    }
  }
  await run("bitcoin-cli", ["-regtest", `-datadir=${datadir}`, "createwallet", "demo"]);
  const addr = await run("bitcoin-cli", ["-regtest", `-datadir=${datadir}`, "-rpcwallet=demo", "getnewaddress"]);
  await run("bitcoin-cli", ["-regtest", `-datadir=${datadir}`, "-rpcwallet=demo", "generatetoaddress", "101", addr]);
  return { datadir, bitcoind };
}

async function startServer() {
  const srv = spawn("python3", ["-m", "http.server", "8000"], { cwd: hedgehogDir, stdio: "ignore" });
  await new Promise(r => setTimeout(r, 500));
  return srv;
}

async function main() {
  const { datadir, bitcoind } = await startBitcoind();
  const server = await startServer();

  const browser = await puppeteer.launch({
    headless: true,
    executablePath: process.env.PUPPETEER_EXECUTABLE_PATH,
    args: ["--no-sandbox"],
  });

  const context = await browser.createIncognitoBrowserContext();
  const alice = await context.newPage();
  const bob = await context.newPage();

  // Capture console logs.
  const logsAlice = [];
  const logsBob = [];
  alice.on("console", msg => logsAlice.push(msg.text()));
  bob.on("console", msg => logsBob.push(msg.text()));

  await alice.goto("http://localhost:8000/index.html");
  await bob.goto("http://localhost:8000/index.html?bob=true");

  // Alice generates key/hash; grab it.
  await new Promise(r => setTimeout(r, 300));
  const pairLine = logsAlice.find(l => l.startsWith("["));
  if (!pairLine) throw new Error("Alice pubkey/hash not found");
  const alicePair = JSON.parse(pairLine);

  // Bob dialog handler: txid, vout, amount prompts.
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
      const txid = await run("bitcoin-cli", ["-regtest", `-datadir=${datadir}`, "-rpcwallet=demo", "sendtoaddress", fundAddr, "0.0001"]);
      const mineAddr = await run("bitcoin-cli", ["-regtest", `-datadir=${datadir}`, "-rpcwallet=demo", "getnewaddress"]);
      await run("bitcoin-cli", ["-regtest", `-datadir=${datadir}`, "-rpcwallet=demo", "generatetoaddress", "1", mineAddr]);
      await dialog.accept(txid);
    } else if (msg.includes("vout")) {
      await dialog.accept("0");
    } else if (msg.includes("amount")) {
      await dialog.accept("10000");
    } else {
      throw new Error(`Unexpected dialog on Bob page: ${msg}`);
    }
  });

  // Override prompt on Alice page to supply blob when requested.
  await alice.exposeFunction("getBobBlob", () => lastBlobFromBob);
  await alice.evaluateOnNewDocument(() => {
    const origPrompt = window.prompt;
    window.prompt = function (msg) {
      if (msg.includes("Enter the data your counterparty sent you")) {
        // get blob via injected function
        return window.getBobBlob();
      }
      return origPrompt(msg);
    };
  });

  let lastBlobFromBob = null;
  let lastAlert = "";

  // Alice dialog handler for confirm and alerts.
  alice.on("dialog", async dialog => {
    const msg = dialog.message();
    if (msg.includes("channel opening info")) {
      await dialog.accept();
    } else if (msg.includes("Enter the data your counterparty sent you")) {
      await dialog.accept(window.getBobBlob ? await window.getBobBlob() : "");
    } else {
      lastAlert = msg;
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

  // Bob sends first payment (creates state 2).
  const send1 = await bob.evaluate(() => hedgehog.send(Object.keys(hedgehog.state)[0], 2000));
  const recv1 = alice.evaluate(data => hedgehog.receive(data), send1);
  await recv1;

  // Alice sends back (state 3 attempt, should fail on full revocation).
  const send2 = await alice.evaluate(() => hedgehog.send(Object.keys(hedgehog.state)[0], 1000));
  try {
    await bob.evaluate(data => hedgehog.receive(data), send2);
  } catch {
    // receive returns undefined after alert, ignore
  }

  if (!lastAlert.includes("invalid full-rev data")) {
    throw new Error("Expected full-revocation alert, got: " + lastAlert);
  }

  console.log("BUG REPRODUCED: third state rejected with alert:", lastAlert);
  await browser.close();
  server.kill("SIGINT");
  bitcoind.kill("SIGINT");
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
