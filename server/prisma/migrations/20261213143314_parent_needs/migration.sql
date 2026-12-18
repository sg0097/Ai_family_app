-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "understood" JSONB;

-- AlterTable
ALTER TABLE "RoutineOccurrence" ADD COLUMN     "snoozedUntil" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "Need" (
    "id" TEXT NOT NULL,
    "parentId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "quote" TEXT NOT NULL,
    "item" TEXT,
    "messageId" TEXT,
    "medicineId" TEXT,
    "at" TIMESTAMP(3),
    "status" TEXT NOT NULL DEFAULT 'open',
    "doneById" TEXT,
    "doneAt" TIMESTAMP(3),
    "toldParentAt" TIMESTAMP(3),
    "appointmentId" TEXT,
    "mentions" INTEGER NOT NULL DEFAULT 1,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "Need_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Need_parentId_status_idx" ON "Need"("parentId", "status");

-- AddForeignKey
ALTER TABLE "Need" ADD CONSTRAINT "Need_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "ParentProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Need" ADD CONSTRAINT "Need_medicineId_fkey" FOREIGN KEY ("medicineId") REFERENCES "Medicine"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Need" ADD CONSTRAINT "Need_doneById_fkey" FOREIGN KEY ("doneById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
