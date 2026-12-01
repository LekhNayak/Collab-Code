-- Which backend judges a contest (pinned at its first judged submission), and which judged each submission.
-- Expand-only: old instances ignore the new columns.
ALTER TABLE "Contest" ADD COLUMN "judgeBackend" TEXT;
ALTER TABLE "Submission" ADD COLUMN "backend" TEXT;
