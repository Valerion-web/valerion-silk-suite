ALTER TYPE "PaymentWebhookEventStatus" ADD VALUE 'REJECTED';

ALTER TABLE "PaymentWebhookEvent"
ADD COLUMN "rejectionReason" TEXT;
