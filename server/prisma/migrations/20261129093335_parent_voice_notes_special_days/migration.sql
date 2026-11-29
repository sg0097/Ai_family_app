-- AlterTable
ALTER TABLE "Message" ADD COLUMN     "mediaId" TEXT;

-- AlterTable
ALTER TABLE "VoiceClip" ADD COLUMN     "kind" TEXT NOT NULL DEFAULT 'library';

-- CreateTable
CREATE TABLE "ParentVoiceNote" (
    "id" TEXT NOT NULL,
    "parentId" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "mime" TEXT NOT NULL,
    "data" BYTEA NOT NULL,
    "seconds" INTEGER NOT NULL,
    "occurrenceId" TEXT,
    "listenedAt" TIMESTAMP(3),
    "repliedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ParentVoiceNote_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "SpecialDay" (
    "id" TEXT NOT NULL,
    "parentId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "label" TEXT NOT NULL,
    "month" INTEGER NOT NULL,
    "day" INTEGER NOT NULL,
    "wish" TEXT,
    "lastSentYear" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SpecialDay_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ParentVoiceNote_messageId_key" ON "ParentVoiceNote"("messageId");

-- CreateIndex
CREATE INDEX "ParentVoiceNote_parentId_createdAt_idx" ON "ParentVoiceNote"("parentId", "createdAt");

-- CreateIndex
CREATE INDEX "SpecialDay_parentId_idx" ON "SpecialDay"("parentId");

-- AddForeignKey
ALTER TABLE "ParentVoiceNote" ADD CONSTRAINT "ParentVoiceNote_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "ParentProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ParentVoiceNote" ADD CONSTRAINT "ParentVoiceNote_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "Message"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpecialDay" ADD CONSTRAINT "SpecialDay_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "ParentProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;
