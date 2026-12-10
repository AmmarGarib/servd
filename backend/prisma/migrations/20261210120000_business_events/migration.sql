-- Events (owner, 2026-12-10): tag POs / cash vouchers / typed costs to an event, log its sales, see the profit.
-- A label + report only — nothing here posts. modules/events.
SET lock_timeout = '10s';

CREATE TABLE "business_events" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "conceptId" TEXT,
  "name" TEXT NOT NULL,
  "venue" TEXT,
  "startDate" DATE NOT NULL,
  "endDate" DATE,
  "notes" TEXT,
  "status" TEXT NOT NULL DEFAULT 'open',
  "salesCents" BIGINT,
  "salesNote" TEXT,
  "closedAt" TIMESTAMP(3),
  "closedById" TEXT,
  "createdById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "business_events_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "business_events_tenantId_status_idx" ON "business_events"("tenantId", "status");

CREATE TABLE "business_event_costs" (
  "id" TEXT NOT NULL,
  "tenantId" TEXT NOT NULL,
  "eventId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "refId" TEXT,
  "description" TEXT,
  "amountCents" BIGINT NOT NULL DEFAULT 0,
  "addedById" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "business_event_costs_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "business_event_costs_kind_refId_key" ON "business_event_costs"("kind", "refId");
CREATE INDEX "business_event_costs_tenantId_idx" ON "business_event_costs"("tenantId");
CREATE INDEX "business_event_costs_eventId_idx" ON "business_event_costs"("eventId");
ALTER TABLE "business_event_costs" ADD CONSTRAINT "business_event_costs_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "business_events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

DO $do$
DECLARE t TEXT;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'app_is_service_mode')
     AND EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'app_tenant_ids') THEN
    FOREACH t IN ARRAY ARRAY['business_events', 'business_event_costs'] LOOP
      IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = current_schema() AND tablename = t) THEN
        EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('CREATE POLICY %I ON %I FOR ALL USING (app_is_service_mode() OR "tenantId" = ANY(app_tenant_ids())) WITH CHECK (app_is_service_mode() OR "tenantId" = ANY(app_tenant_ids()))', t || '_rls', t);
      END IF;
    END LOOP;
  END IF;
END
$do$;
