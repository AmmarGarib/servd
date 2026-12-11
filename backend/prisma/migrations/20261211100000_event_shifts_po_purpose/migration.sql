-- Events (owner, 2026-12-11): a PO says what it is for (regular operations or an event) and the day it is for;
-- a till drawer may be opened as an EVENT shift, whose bills are that event's sales. Labels only - nothing posts.
ALTER TABLE "purchase_orders" ADD COLUMN "forDate" DATE;
ALTER TABLE "shifts" ADD COLUMN "businessEventId" TEXT;
CREATE INDEX "shifts_businessEventId_idx" ON "shifts"("businessEventId");
