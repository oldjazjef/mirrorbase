-- AlterTable
ALTER TABLE "run" ADD COLUMN "copy_permissions" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "run" ADD COLUMN "missing_roles" TEXT NOT NULL DEFAULT 'create';
UPDATE "run" SET "copy_permissions" = false;
