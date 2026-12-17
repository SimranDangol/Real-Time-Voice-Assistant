CREATE TABLE "reminders" (
    "id" TEXT NOT NULL,
    "task" TEXT NOT NULL,
    "dueText" TEXT,
    "completed" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "reminders_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "reminders_completed_createdAt_idx" ON "reminders"("completed", "createdAt");
