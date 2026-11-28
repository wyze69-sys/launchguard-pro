import test from "node:test";
import assert from "node:assert/strict";
import { buildCoverageReceipt } from "../src/lib/report.js";

test("A-10: core report coverage receipt avoids 'free version' framing and states separated Pro reporting", () => {
  const receipt = buildCoverageReceipt({
    mintAuthorityActive: false,
    freezeAuthorityActive: false,
    topHolderPct: 40,
    top10HolderPct: 80,
    top20HolderPct: 80,
    holderCount: 3,
    holderCountIsFloor: false,
    supplyUi: 1,
    programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
    extensions: { hasConfidentialTransfer: false },
    liquidity: { status: "detected", poolCount: 1 },
  });

  assert.deepEqual(receipt.notChecked, [
    "Whether liquidity pool (LP) tokens are locked or burned: not covered by this core report; Pro LP evidence, when supplied, is reported separately.",
    "Whether several holder accounts belong to the same owner (owner clusters): not covered by this core report; Pro deep evidence, when supplied, is reported separately.",
    "The token deployer's history with other tokens: not covered by this core report; Pro deep evidence, when supplied, is reported separately.",
  ]);
  for (const line of receipt.notChecked) {
    assert.ok(!line.includes("free version"), `unexpected 'free version' in: ${line}`);
  }
});
