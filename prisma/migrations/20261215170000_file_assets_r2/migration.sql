-- CreateTable
CREATE TABLE "app"."FileAsset" (
    "id" TEXT NOT NULL,
    "purpose" TEXT NOT NULL,
    "storageKey" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "vendorId" TEXT,
    "uploadedById" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FileAsset_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "FileAsset_purpose_check" CHECK ("purpose" IN ('VENDOR_DOCUMENT', 'POD_PHOTO', 'POD_SIGNATURE', 'INCIDENT_EVIDENCE'))
);

-- AlterTable
ALTER TABLE "app"."VendorDocument" ADD COLUMN     "fileAssetId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "FileAsset_storageKey_key" ON "app"."FileAsset"("storageKey");

-- CreateIndex
CREATE INDEX "FileAsset_purpose_createdAt_idx" ON "app"."FileAsset"("purpose", "createdAt");

-- CreateIndex
CREATE INDEX "FileAsset_vendorId_idx" ON "app"."FileAsset"("vendorId");

-- AddForeignKey
ALTER TABLE "app"."FileAsset" ADD CONSTRAINT "FileAsset_vendorId_fkey" FOREIGN KEY ("vendorId") REFERENCES "app"."Vendor"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app"."FileAsset" ADD CONSTRAINT "FileAsset_uploadedById_fkey" FOREIGN KEY ("uploadedById") REFERENCES "app"."User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "app"."VendorDocument" ADD CONSTRAINT "VendorDocument_fileAssetId_fkey" FOREIGN KEY ("fileAssetId") REFERENCES "app"."FileAsset"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
