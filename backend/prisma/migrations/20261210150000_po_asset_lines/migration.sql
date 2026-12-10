-- Fixed assets through a PO (owner, 2026-12-10: "Build route for fixed assets through PO"): a received line may be
-- marked EQUIPMENT with its asset class. It is held on 1345 until the CEO approves the GRN, which raises the
-- register request (fixed_asset add_existing from the chart account).
ALTER TABLE "goods_receipt_lines" ADD COLUMN "assetClassId" TEXT;
ALTER TABLE "goods_receipt_lines" ADD COLUMN "assetLocationId" TEXT;
ALTER TABLE "goods_receipt_lines" ADD COLUMN "assetRequestId" TEXT;
