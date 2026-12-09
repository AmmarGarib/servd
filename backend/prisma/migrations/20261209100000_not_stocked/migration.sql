-- Not a stock item (owner, 2026-12-09: "Water needs to be blacked out from stock. Some ingredients are not a stock item").
ALTER TABLE "ingredient_masters" ADD COLUMN "notStocked" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "inventory_items" ADD COLUMN "notStocked" BOOLEAN NOT NULL DEFAULT false;
