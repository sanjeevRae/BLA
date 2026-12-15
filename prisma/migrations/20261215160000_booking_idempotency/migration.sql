-- AlterTable
ALTER TABLE "app"."Order" ADD COLUMN     "idempotencyKey" TEXT,
ADD COLUMN     "requestFingerprint" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Order_idempotencyKey_key" ON "app"."Order"("idempotencyKey");
