// Onggi launchpad test trader for GIWA Sepolia.
// Buys and sells a launched token through its bonding curve, a few random trades per wallet.
//
//   bun index.ts launches            list recent launches (read-only)
//   bun index.ts info <token>        show curve, quote asset, price preview (read-only)
//   bun index.ts trade <token>       run the trade loop (needs PRIVATE_KEYS in .env)

import {
  createPublicClient, createWalletClient, http, parseEther, formatEther, formatUnits,
  maxUint256, parseAbi, getAddress, type Address, type Hex, BaseError, ContractFunctionRevertedError,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { defineChain } from "viem";

const giwaSepolia = defineChain({
  id: 91342,
  name: "GIWA Sepolia",
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [process.env.RPC_URL || "https://sepolia-rpc.giwa.io"] } },
  blockExplorers: { default: { name: "GIWA Explorer", url: "https://sepolia-explorer.giwa.io" } },
  testnet: true,
});

const LAUNCH_FACTORY: Address = "0x6758e597F7D78E24EDE4f429AE3F379FEE7cE557";
const WETH: Address = "0x4200000000000000000000000000000000000006";
const FACTORY_BLOCK = 44014719n;

const factoryAbi = parseAbi([
  "function launchOf(address token) view returns ((address curve, address vesting, address creator, address quote))",
  "event LaunchCreated(address indexed token, address indexed curve, address indexed creator, address quote, address vesting, string name, string symbol, bytes32 metadataHash, uint256 creatorAllocation, uint256 launchFee)",
]);

const curveAbi = parseAbi([
  "function previewBuy(uint256 quoteIn) view returns (uint256 tokens, uint256 fee)",
  "function previewSell(uint256 tokensIn) view returns (uint256 quoteOut, uint256 fee)",
  "function buy(uint256 quoteIn, uint256 minTokensOut, address recipient, uint256 deadline) returns (uint256 tokensOut)",
  "function sell(uint256 tokensIn, uint256 minQuoteOut, address recipient, uint256 deadline) returns (uint256 quoteOut)",
  "function graduated() view returns (bool)",
  "function buysPaused() view returns (bool)",
  "function inLaunchWindow() view returns (bool)",
  "function currentFeeBps() view returns (uint16)",
  "function MAX_BUY_PER_WALLET() view returns (uint256)",
  "function MAX_BUY_PER_BLOCK() view returns (uint256)",
  "function boughtInWindow(address buyer) view returns (uint256)",
  "error AlreadyGraduated()",
  "error BuysPaused()",
  "error DeadlinePassed()",
  "error InsufficientOutput(uint256 minimum, uint256 actual)",
  "error CreatorPurchaseCapReached(uint256 cap, uint256 attempted)",
]);

const erc20Abi = parseAbi([
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function deposit() payable",
]);

const env = (k: string, d?: string) => process.env[k] ?? d ?? "";
const num = (k: string, d: number) => Number(env(k, String(d)));

const cfg = {
  trades: num("TRADES", 6),                    // trades per wallet
  minBuyEth: num("MIN_BUY_ETH", 0.0005),
  maxBuyEth: num("MAX_BUY_ETH", 0.002),
  minSellPct: num("MIN_SELL_PCT", 20),         // % of the wallet's token balance per sell
  maxSellPct: num("MAX_SELL_PCT", 60),
  buyBias: num("BUY_BIAS", 0.6),               // chance a trade is a buy when both are possible
  minDelay: num("MIN_DELAY_SEC", 5),
  maxDelay: num("MAX_DELAY_SEC", 20),
  slippageBps: BigInt(num("SLIPPAGE_BPS", 300)),
  dryRun: env("DRY_RUN", "false") === "true",
};

const pub = createPublicClient({ chain: giwaSepolia, transport: http() });
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const sleep = (s: number) => new Promise((r) => setTimeout(r, s * 1000));
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const tx = (h: Hex) => `${giwaSepolia.blockExplorers.default.url}/tx/${h}`;

function why(e: unknown): string {
  if (e instanceof BaseError) {
    const r = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
    if (r?.data?.errorName) return `${r.data.errorName}(${(r.data.args ?? []).join(", ")})`;
    return e.shortMessage;
  }
  return e instanceof Error ? e.message : String(e);
}

async function loadLaunch(token: Address) {
  const l = await pub.readContract({ address: LAUNCH_FACTORY, abi: factoryAbi, functionName: "launchOf", args: [token] });
  if (l.curve === "0x0000000000000000000000000000000000000000") throw new Error(`No launch found for ${token} in LaunchFactory`);
  const [symbol, decimals, qSymbol, qDecimals] = await Promise.all([
    pub.readContract({ address: token, abi: erc20Abi, functionName: "symbol" }),
    pub.readContract({ address: token, abi: erc20Abi, functionName: "decimals" }),
    pub.readContract({ address: l.quote, abi: erc20Abi, functionName: "symbol" }),
    pub.readContract({ address: l.quote, abi: erc20Abi, functionName: "decimals" }),
  ]);
  return { token, curve: l.curve, quote: l.quote, creator: l.creator, symbol, decimals, qSymbol, qDecimals };
}

async function cmdLaunches() {
  const head = await pub.getBlockNumber();
  const out: string[] = [];
  // walk back in chunks until we have ~10 launches or reach the factory's deploy block
  for (let to = head; to > FACTORY_BLOCK && out.length < 10; to -= 10_000n) {
    const from = to - 9_999n > FACTORY_BLOCK ? to - 9_999n : FACTORY_BLOCK;
    const logs = await pub.getContractEvents({ address: LAUNCH_FACTORY, abi: factoryAbi, eventName: "LaunchCreated", fromBlock: from, toBlock: to });
    for (const l of logs.reverse()) out.push(`${l.args.symbol?.padEnd(10)} token ${l.args.token}  curve ${l.args.curve}  block ${l.blockNumber}`);
  }
  console.log(out.length ? out.slice(0, 10).join("\n") : "No launches found.");
}

async function cmdInfo(token: Address) {
  const L = await loadLaunch(token);
  const c = { address: L.curve, abi: curveAbi } as const;
  const opt = (p: Promise<any>) => p.catch(() => "n/a");
  const [grad, paused, fee, maxWallet, maxBlock, window] = await Promise.all([
    opt(pub.readContract({ ...c, functionName: "graduated" })),
    opt(pub.readContract({ ...c, functionName: "buysPaused" })),
    opt(pub.readContract({ ...c, functionName: "currentFeeBps" })),
    opt(pub.readContract({ ...c, functionName: "MAX_BUY_PER_WALLET" })),
    opt(pub.readContract({ ...c, functionName: "MAX_BUY_PER_BLOCK" })),
    opt(pub.readContract({ ...c, functionName: "inLaunchWindow" })),
  ]);
  const probe = parseEther("0.001");
  const [tokens] = await pub.readContract({ ...c, functionName: "previewBuy", args: [probe] });
  console.log(`${L.symbol}  token ${L.token}
curve        ${L.curve}
quote asset  ${L.qSymbol} ${L.quote}${L.quote.toLowerCase() === WETH.toLowerCase() ? " (WETH, bot wraps ETH for you)" : ""}
graduated    ${grad}   buys paused ${paused}   fee ${fee} bps   launch window ${window}
anti-bot     max/wallet ${typeof maxWallet==="bigint"?formatUnits(maxWallet, L.decimals):maxWallet}  max/block ${typeof maxBlock==="bigint"?formatUnits(maxBlock, L.decimals):maxBlock} tokens (in launch window)
preview      0.001 ${L.qSymbol} -> ${formatUnits(tokens, L.decimals)} ${L.symbol}`);
}

// GIWA RPC is load-balanced: a node can lag a block behind, so a call right after a tx may not see it yet.
async function waitForBalance(asset: Address, owner: Address, atLeast: bigint) {
  for (let i = 0; i < 20; i++) {
    const b = await pub.readContract({ address: asset, abi: erc20Abi, functionName: "balanceOf", args: [owner] });
    if (b >= atLeast) return;
    await sleep(0.5);
  }
}
async function simulateWithRetry<T>(fn: () => Promise<T>, tries = 4): Promise<T> {
  for (let i = 1; ; i++) {
    try { return await fn(); } catch (e) { if (i >= tries) throw e; await sleep(1.5); }
  }
}

async function ensureApproval(wallet: any, owner: Address, asset: Address, spender: Address) {
  const a = await pub.readContract({ address: asset, abi: erc20Abi, functionName: "allowance", args: [owner, spender] });
  if (a > maxUint256 / 2n) return;
  const h = await wallet.writeContract({ address: asset, abi: erc20Abi, functionName: "approve", args: [spender, maxUint256] });
  await pub.waitForTransactionReceipt({ hash: h });
  console.log(`  approved ${short(asset)} for curve`);
}

async function runWallet(pk: Hex, L: Awaited<ReturnType<typeof loadLaunch>>, idx: number) {
  const account = privateKeyToAccount(pk);
  const me = account.address;
  const wallet = createWalletClient({ account, chain: giwaSepolia, transport: http() });
  const tag = `[w${idx} ${short(me)}]`;
  const isWeth = L.quote.toLowerCase() === WETH.toLowerCase();
  const curve = { address: L.curve, abi: curveAbi } as const;
  const deadline = () => BigInt(Math.floor(Date.now() / 1000) + 300);

  const eth = await pub.getBalance({ address: me });
  console.log(`${tag} ETH ${formatEther(eth)}`);
  if (!cfg.dryRun) {
    await ensureApproval(wallet, me, L.quote, L.curve);
    await ensureApproval(wallet, me, L.token, L.curve);
  }

  for (let i = 1; i <= cfg.trades; i++) {
    const tokBal = await pub.readContract({ address: L.token, abi: erc20Abi, functionName: "balanceOf", args: [me] });
    const doBuy = tokBal === 0n || Math.random() < cfg.buyBias;
    try {
      if (doBuy) {
        const amt = parseEther(rand(cfg.minBuyEth, cfg.maxBuyEth).toFixed(6));
        if (isWeth && !cfg.dryRun) {
          const wbal = await pub.readContract({ address: WETH, abi: erc20Abi, functionName: "balanceOf", args: [me] });
          if (wbal < amt) {
            const h = await wallet.writeContract({ address: WETH, abi: erc20Abi, functionName: "deposit", value: amt - wbal });
            await pub.waitForTransactionReceipt({ hash: h });
            await waitForBalance(WETH, me, amt);
          }
        }
        const [expect] = await pub.readContract({ ...curve, functionName: "previewBuy", args: [amt] });
        const min = (expect * (10_000n - cfg.slippageBps)) / 10_000n;
        console.log(`${tag} #${i} BUY  ${formatUnits(amt, L.qDecimals)} ${L.qSymbol} -> ~${formatUnits(expect, L.decimals)} ${L.symbol}`);
        if (!cfg.dryRun) {
          const { request } = await simulateWithRetry(() => pub.simulateContract({ account, ...curve, functionName: "buy", args: [amt, min, me, deadline()] }));
          const h = await wallet.writeContract(request);
          const r = await pub.waitForTransactionReceipt({ hash: h });
          console.log(`   ${r.status}  ${tx(h)}`);
        }
      } else {
        const pct = rand(cfg.minSellPct, cfg.maxSellPct);
        const amt = (tokBal * BigInt(Math.round(pct * 100))) / 10_000n;
        const [expect] = await pub.readContract({ ...curve, functionName: "previewSell", args: [amt] });
        const min = (expect * (10_000n - cfg.slippageBps)) / 10_000n;
        console.log(`${tag} #${i} SELL ${formatUnits(amt, L.decimals)} ${L.symbol} (${pct.toFixed(0)}%) -> ~${formatUnits(expect, L.qDecimals)} ${L.qSymbol}`);
        if (!cfg.dryRun) {
          const { request } = await simulateWithRetry(() => pub.simulateContract({ account, ...curve, functionName: "sell", args: [amt, min, me, deadline()] }));
          const h = await wallet.writeContract(request);
          const r = await pub.waitForTransactionReceipt({ hash: h });
          console.log(`   ${r.status}  ${tx(h)}`);
        }
      }
    } catch (e) {
      console.log(`   ✗ ${why(e)}`);
    }
    if (i < cfg.trades) await sleep(rand(cfg.minDelay, cfg.maxDelay));
  }
}

async function cmdTrade(token: Address) {
  const keys = env("PRIVATE_KEYS").split(",").map((k) => k.trim()).filter(Boolean) as Hex[];
  if (!keys.length) throw new Error("Set PRIVATE_KEYS in .env (comma-separated test-wallet keys)");
  const L = await loadLaunch(token);
  console.log(`Trading ${L.symbol} on curve ${L.curve} with ${keys.length} wallet(s), ${cfg.trades} trades each${cfg.dryRun ? " (DRY RUN)" : ""}\n`);
  // wallets run side by side so the chart gets interleaved trades
  await Promise.all(keys.map((k, i) => sleep(i * rand(1, 4)).then(() => runWallet(k.startsWith("0x") ? k : (`0x${k}` as Hex), L, i + 1))));
  console.log("\nDone.");
}

// Accepts a token address or a launch symbol (e.g. GIWACAT), case-insensitive.
async function resolveToken(arg?: string): Promise<Address> {
  if (!arg) throw new Error("Give a token address or symbol, e.g.  bun index.ts info GIWACAT   (see: bun index.ts launches)");
  if (/^0x[0-9a-fA-F]{40}$/.test(arg)) return getAddress(arg);
  const head = await pub.getBlockNumber();
  for (let to = head; to > FACTORY_BLOCK; to -= 10_000n) {
    const from = to - 9_999n > FACTORY_BLOCK ? to - 9_999n : FACTORY_BLOCK;
    const logs = await pub.getContractEvents({ address: LAUNCH_FACTORY, abi: factoryAbi, eventName: "LaunchCreated", fromBlock: from, toBlock: to });
    const hit = logs.reverse().find((l) => l.args.symbol?.toLowerCase() === arg.toLowerCase());
    if (hit?.args.token) return hit.args.token;
  }
  throw new Error(`No launch with symbol "${arg}". Run: bun index.ts launches`);
}

const [cmd, arg] = process.argv.slice(2);
const main = {
  launches: () => cmdLaunches(),
  info: async () => cmdInfo(await resolveToken(arg)),
  trade: async () => cmdTrade(await resolveToken(arg)),
}[cmd ?? ""];
if (!main) {
  console.log("usage: bun index.ts launches | info <token-or-symbol> | trade <token-or-symbol>");
  process.exit(1);
}
main().catch((e) => { console.error("Error:", why(e)); process.exit(1); });
