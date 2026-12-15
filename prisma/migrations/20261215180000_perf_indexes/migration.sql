-- Performance audit H-P3: indexes for the hot report/dashboard/
-- tracking query shapes. None of these existed before (checked
-- against schema.prisma @@index lists); all tables live in the
-- "app" schema and carry their model names (no @@map).

-- CreateIndex
CREATE INDEX "Order_originWarehouseId_createdAt_idx" ON "app"."Order"("originWarehouseId", "createdAt");

-- CreateIndex
CREATE INDEX "Package_orderId_idx" ON "app"."Package"("orderId");

-- CreateIndex
CREATE INDEX "AuditLog_warehouseId_createdAt_idx" ON "app"."AuditLog"("warehouseId", "createdAt");

-- CreateIndex
CREATE INDEX "DriverLocationPing_trackingSessionId_receivedAt_sequenceId_idx" ON "app"."DriverLocationPing"("trackingSessionId", "receivedAt" DESC, "sequenceId" DESC);

-- CreateIndex
CREATE INDEX "DriverLocationPing_receivedAt_idx" ON "app"."DriverLocationPing"("receivedAt");

-- CreateIndex
CREATE INDEX "ProofOfDelivery_deliveredAt_idx" ON "app"."ProofOfDelivery"("deliveredAt");

-- CreateIndex
CREATE INDEX "Invoice_customerId_issuedAt_idx" ON "app"."Invoice"("customerId", "issuedAt");

-- CreateIndex
CREATE INDEX "DeliveryCodCollection_shipmentId_collectedAt_idx" ON "app"."DeliveryCodCollection"("shipmentId", "collectedAt");

-- CreateIndex
CREATE INDEX "DeliveryCodCollection_status_collectedAt_idx" ON "app"."DeliveryCodCollection"("status", "collectedAt");
