-- AlterTable
ALTER TABLE "ProviderCredential" ADD COLUMN     "accountEmail" TEXT,
ADD COLUMN     "authType" TEXT NOT NULL DEFAULT 'apikey',
ADD COLUMN     "expiresAt" TIMESTAMP(3),
ADD COLUMN     "idToken" TEXT,
ADD COLUMN     "refreshToken" TEXT;
