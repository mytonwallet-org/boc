# boc

A single offline page that reads any TON bag of cells (`.boc`) and names every bit of it.

Open https://mytonwallet-org.github.io/boc/, drop a `.boc` file onto it or paste its base64 or hex. The page shows:

- messages: internal, external, outgoing, with their amounts, send modes, state init and body;
- wallet v3, v4 and v5 external messages and the messages they send;
- jetton and NFT transfers, with the real recipient behind the jetton wallet;
- orders of multisig v1 and v2 and the hash their owners sign;
- commands of the TON liquid staking pool and its controllers;
- contract code, disassembled down to its methods;
- exotic cells: merkle proofs and updates, pruned branches, libraries.

The page opens on a plain account of what the file does. Its tree of fields shows which bits of the file each value comes from: every bit of the file belongs to exactly one row, and anything the page cannot read is counted and flagged instead of guessed.

The page loads nothing from the network: its Content Security Policy is `default-src 'none'`, so files never leave the browser. A saved copy works from disk.

## Build and verify

```sh
npm ci
npm test
npm run build
```

`npm run build` writes `dist/index.html` and prints its sha256. The build is deterministic, so the hash of the page you build matches the one published from the same commit.

## Extending

`src/index.ts` exports the reader. A page built on top of it can pass an `Extension` to `buildLayout` to read formats of its own and override warning texts.
