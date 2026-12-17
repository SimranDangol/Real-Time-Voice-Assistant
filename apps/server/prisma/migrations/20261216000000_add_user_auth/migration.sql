-- Add password auth to users and scope reminders to users.

ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "passwordHash" TEXT;

-- Make email required for new auth users; existing null-email rows (if any) are untouched.
-- Application enforces email+passwordHash on registration.

ALTER TABLE "reminders"
  ADD COLUMN IF NOT EXISTS "userId" TEXT;

CREATE INDEX IF NOT EXISTS "sessions_userId_startedAt_idx" ON "sessions"("userId", "startedAt");
CREATE INDEX IF NOT EXISTS "reminders_userId_completed_createdAt_idx" ON "reminders"("userId", "completed", "createdAt");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'reminders_userId_fkey'
  ) THEN
    ALTER TABLE "reminders"
      ADD CONSTRAINT "reminders_userId_fkey"
      FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
