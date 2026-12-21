/*
  Warnings:

  - You are about to drop the column `bkashTransactionId` on the `payments` table. All the data in the column will be lost.

*/
-- AlterTable
ALTER TABLE "payments" DROP COLUMN "bkashTransactionId",
ADD COLUMN     "bkashTrxId" TEXT;
