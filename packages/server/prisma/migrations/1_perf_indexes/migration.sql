-- CreateIndex
CREATE INDEX "IdeSession_updatedAt_idx" ON "IdeSession"("updatedAt");

-- CreateIndex
CREATE INDEX "Room_name_idx" ON "Room"("name");

-- CreateIndex
CREATE INDEX "Room_examId_idx" ON "Room"("examId");

-- CreateIndex
CREATE INDEX "Exam_ownerId_idx" ON "Exam"("ownerId");

-- CreateIndex
CREATE INDEX "ExamSession_examId_userId_startTime_idx" ON "ExamSession"("examId", "userId", "startTime");

-- CreateIndex
CREATE INDEX "ExamLog_examId_createdAt_idx" ON "ExamLog"("examId", "createdAt");

-- CreateIndex
CREATE INDEX "Submission_status_createdAt_idx" ON "Submission"("status", "createdAt");

-- CreateIndex
CREATE INDEX "Submission_problemId_idx" ON "Submission"("problemId");

-- CreateIndex
CREATE INDEX "Submission_contestId_status_idx" ON "Submission"("contestId", "status");

