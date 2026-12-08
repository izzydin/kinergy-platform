-- CreateEnum
CREATE TYPE "InitialKnowledgeCategory" AS ENUM (
  'BUSINESS_PROCEDURES',
  'INTERNAL_PLATFORM_DOCUMENTATION',
  'OPERATIONAL_GUIDES',
  'ADMINISTRATIVE_PROCEDURES',
  'GENERAL_SERVICE_DESCRIPTIONS',
  'ORGANIZATIONAL_DOCUMENTATION'
);

-- CreateEnum
CREATE TYPE "DataClassification" AS ENUM (
  'PUBLIC',
  'INTERNAL',
  'CONFIDENTIAL',
  'RESTRICTED'
);

-- CreateEnum
CREATE TYPE "KnowledgeApprovalStatus" AS ENUM (
  'PENDING_CLASSIFICATION',
  'PENDING_REVIEW',
  'APPROVED_FOR_RAG',
  'REJECTED',
  'QUARANTINED'
);

-- AlterTable
ALTER TABLE "knowledge_documents"
  ADD COLUMN "category" "InitialKnowledgeCategory" NOT NULL DEFAULT 'BUSINESS_PROCEDURES',
  ADD COLUMN "data_classification" "DataClassification" NOT NULL DEFAULT 'INTERNAL',
  ADD COLUMN "approval_status" "KnowledgeApprovalStatus" NOT NULL DEFAULT 'APPROVED_FOR_RAG',
  ADD COLUMN "quarantine_reason" VARCHAR(255),
  ADD COLUMN "reviewed_by" TEXT,
  ADD COLUMN "reviewed_at" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "knowledge_documents_tenant_id_approval_status_idx"
  ON "knowledge_documents"("tenant_id", "approval_status");

