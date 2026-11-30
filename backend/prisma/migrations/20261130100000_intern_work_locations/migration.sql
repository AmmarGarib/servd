-- Work locations for interns (owner, 2026-11-30: "How can HR set for Haider?" → "Yes, build it"). The ONE store
-- hr_work_locations now belongs to an employee OR an intern (exactly one); no new table — it keeps its tenantId, RLS
-- policy and company-merge repoint. Re-runnable.
ALTER TABLE "hr_work_locations" ALTER COLUMN "employeeId" DROP NOT NULL;
ALTER TABLE "hr_work_locations" ADD COLUMN IF NOT EXISTS "internId" TEXT;
ALTER TABLE "hr_work_locations" DROP CONSTRAINT IF EXISTS "hr_work_locations_internId_fkey";
ALTER TABLE "hr_work_locations" ADD CONSTRAINT "hr_work_locations_internId_fkey" FOREIGN KEY ("internId") REFERENCES "interns"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE UNIQUE INDEX IF NOT EXISTS "hr_work_locations_internId_locationId_key" ON "hr_work_locations"("internId", "locationId");
CREATE INDEX IF NOT EXISTS "hr_work_locations_internId_idx" ON "hr_work_locations"("internId");
-- ─── SQL-only objects
ALTER TABLE "hr_work_locations" DROP CONSTRAINT IF EXISTS "hr_work_locations_owner_chk";
ALTER TABLE "hr_work_locations" ADD CONSTRAINT "hr_work_locations_owner_chk" CHECK (("employeeId" IS NOT NULL) <> ("internId" IS NOT NULL));
-- ─── end SQL-only objects
