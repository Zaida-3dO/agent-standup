-- Per-figure reading times and window reset times on an account.
ALTER TABLE "Account"
  ADD COLUMN "usage5hAt" TIMESTAMPTZ(3),
  ADD COLUMN "usageWeeklyAt" TIMESTAMPTZ(3),
  ADD COLUMN "usage5hResetsAt" TIMESTAMPTZ(3),
  ADD COLUMN "usageWeeklyResetsAt" TIMESTAMPTZ(3);
