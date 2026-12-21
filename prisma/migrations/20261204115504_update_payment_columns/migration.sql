/*
  Warnings:

  - You are about to drop the column `pyarReference` on the `payments` table. All the data in the column will be lost.

*/
-- AlterTable
ALTER TABLE "payments" DROP COLUMN "pyarReference",
ADD COLUMN     "payarReference" TEXT;
