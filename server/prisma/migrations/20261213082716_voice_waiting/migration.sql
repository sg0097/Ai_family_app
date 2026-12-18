-- AlterTable
ALTER TABLE "SpecialDay" ADD COLUMN     "voiceClipId" TEXT;

-- CreateTable
CREATE TABLE "VoiceWaiting" (
    "id" TEXT NOT NULL,
    "parentId" TEXT NOT NULL,
    "voiceClipId" TEXT NOT NULL,
    "occurrenceId" TEXT,
    "checkInId" TEXT,
    "then" JSONB,
    "status" TEXT NOT NULL DEFAULT 'waiting',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "sentAt" TIMESTAMP(3),

    CONSTRAINT "VoiceWaiting_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "VoiceWaiting_parentId_status_idx" ON "VoiceWaiting"("parentId", "status");

-- AddForeignKey
ALTER TABLE "VoiceWaiting" ADD CONSTRAINT "VoiceWaiting_parentId_fkey" FOREIGN KEY ("parentId") REFERENCES "ParentProfile"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "VoiceWaiting" ADD CONSTRAINT "VoiceWaiting_voiceClipId_fkey" FOREIGN KEY ("voiceClipId") REFERENCES "VoiceClip"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "SpecialDay" ADD CONSTRAINT "SpecialDay_voiceClipId_fkey" FOREIGN KEY ("voiceClipId") REFERENCES "VoiceClip"("id") ON DELETE SET NULL ON UPDATE CASCADE;
