ALTER TABLE "Shipment"
ADD COLUMN "submissionState" TEXT NOT NULL DEFAULT 'NOT_SUBMITTED';

UPDATE "Shipment"
SET "submissionState" = CASE
    WHEN "shiprocketOrderId" IS NOT NULL OR "shiprocketShipmentId" IS NOT NULL
        THEN 'CONFIRMED_CREATED'
    WHEN "status" IN ('PENDING', 'RETRY_SCHEDULED')
        AND "processingStartedAt" IS NULL
        AND "processingLeaseToken" IS NULL
        THEN 'NOT_SUBMITTED'
    ELSE 'UNKNOWN'
END,
"status" = CASE
    WHEN ("shiprocketOrderId" IS NOT NULL OR "shiprocketShipmentId" IS NOT NULL)
        AND "status" IN ('PENDING', 'RETRY_SCHEDULED')
        THEN 'RECONCILIATION_REQUIRED'
    ELSE "status"
END,
"lastError" = CASE
    WHEN ("shiprocketOrderId" IS NOT NULL OR "shiprocketShipmentId" IS NOT NULL)
        AND "status" IN ('PENDING', 'RETRY_SCHEDULED')
        THEN COALESCE("lastError", 'Existing Shiprocket identifiers require reconciliation.')
    ELSE "lastError"
END;

ALTER TABLE "Shipment"
ADD CONSTRAINT "Shipment_submissionState_check"
CHECK ("submissionState" IN (
    'NOT_SUBMITTED',
    'IN_FLIGHT',
    'UNKNOWN',
    'CONFIRMED_CREATED',
    'CONFIRMED_ABSENT'
));

CREATE TABLE "ShipmentReconciliationAudit" (
    "id" SERIAL NOT NULL,
    "shipmentId" INTEGER NOT NULL,
    "administratorId" INTEGER NOT NULL,
    "attemptCount" INTEGER NOT NULL,
    "decision" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "evidenceReference" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ShipmentReconciliationAudit_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ShipmentReconciliationAudit_attemptCount_check" CHECK ("attemptCount" >= 0),
    CONSTRAINT "ShipmentReconciliationAudit_decision_check"
        CHECK ("decision" IN (
            'PROVIDER_ORDER_FOUND',
            'PROVIDER_ABSENCE_CONFIRMED',
            'OUTCOME_UNRESOLVED'
        )),
    CONSTRAINT "ShipmentReconciliationAudit_shipmentId_fkey"
        FOREIGN KEY ("shipmentId") REFERENCES "Shipment"("id")
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT "ShipmentReconciliationAudit_administratorId_fkey"
        FOREIGN KEY ("administratorId") REFERENCES "User"("id")
        ON DELETE RESTRICT ON UPDATE CASCADE
);

CREATE INDEX "ShipmentReconciliationAudit_shipmentId_createdAt_idx"
ON "ShipmentReconciliationAudit"("shipmentId", "createdAt");

CREATE INDEX "ShipmentReconciliationAudit_administratorId_createdAt_idx"
ON "ShipmentReconciliationAudit"("administratorId", "createdAt");

CREATE FUNCTION "reject_shipment_reconciliation_audit_mutation"()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'Shipment reconciliation audit records are append-only'
        USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER "ShipmentReconciliationAudit_append_only"
BEFORE UPDATE OR DELETE ON "ShipmentReconciliationAudit"
FOR EACH ROW
EXECUTE FUNCTION "reject_shipment_reconciliation_audit_mutation"();
