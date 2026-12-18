# onggi-trade-bot

Random buy/sell trades against an Onggi launch on GIWA Sepolia (chain 91342), through the token's bonding curve.

    bun install
    cp .env.example .env        # put TEST wallet keys in PRIVATE_KEYS
    bun index.ts launches       # recent launches
    bun index.ts info GIWACAT   # symbol or token address: curve, quote, fees, preview
    bun index.ts trade GIWACAT  # run the trades (DRY_RUN=true to preview only)

Each wallet approves the curve once, wraps ETH to WETH as needed, then does TRADES random buys/sells
with random sizes and delays. Every trade is simulated first, so reverts print the contract error
(e.g. InsufficientOutput, AlreadyGraduated) without spending gas.
