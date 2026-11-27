-- DropIndex
DROP INDEX "ProviderCredential_userId_provider_label_key";

-- AlterTable
ALTER TABLE "ConnectionJob" ADD COLUMN     "provider" TEXT NOT NULL DEFAULT 'codex';
