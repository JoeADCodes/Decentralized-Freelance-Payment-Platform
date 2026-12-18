/**
 * deliverables.ts
 *
 * Shared deliverable authorization, eligibility validation, creation, listing,
 * and replacement/versioning service used by both `/api/jobs/:jobId/milestones/:index/deliverables`
 * and `/api/milestones/:id/deliverables` (issues #521, #522, #523).
 */

import type { DeliverableStatus, JobStatus, MilestoneStatus } from "@prisma/client";
import { prisma } from "../db";
import { AppError } from "../middleware/errorHandler";
import { isListed } from "./access";
import { getArbitratorPanel } from "./arbitratorPanel";

export interface DeliverableInput {
  fileName: string;
  fileUrl: string;
  fileSize?: number;
  fileType?: string;
  description?: string;
}

export interface ReplaceDeliverableInput extends DeliverableInput {
  expectedVersion?: number;
}

export interface DeliverableJobContext {
  id: string;
  status: JobStatus;
  expiresAt?: Date | null;
  client?: { id?: string; stellarAddress: string } | null;
  freelancer?: { id?: string; stellarAddress: string } | null;
}

export interface DeliverableMilestoneContext {
  id: string;
  jobId: string;
  index?: number;
  status: MilestoneStatus;
  deadline?: Date | null;
}

const UPLOADABLE_JOB_STATUSES = new Set<JobStatus>(["FUNDED", "ACTIVE"]);

const DISALLOWED_JOB_STATUS_MESSAGES: Partial<Record<JobStatus, string>> = {
  CREATED: "Cannot attach deliverables before the job escrow is funded",
  DISPUTED:
    "Cannot attach deliverables while the job is in dispute; submit dispute evidence instead",
  COMPLETED: "Cannot attach deliverables to a completed job",
  REFUNDED: "Cannot attach deliverables to a refunded job",
  CANCELLED: "Cannot attach deliverables to a cancelled job",
};

/**
 * Enforces deliverable upload/replacement eligibility for a job and milestone:
 *  - Caller must be the job's assigned freelancer (403).
 *  - Job must be funded/active (`FUNDED` or `ACTIVE`), not terminal/disputed/unfunded (400).
 *  - Milestone must be `PENDING`, not `RELEASED` or `REFUNDED` (400).
 *  - Neither `job.expiresAt` nor `milestone.deadline` may have elapsed (400).
 */
export function assertDeliverableUploadAllowed(
  job: DeliverableJobContext,
  milestone: DeliverableMilestoneContext,
  callerAddress: string,
  now: Date = new Date(),
): void {
  if (job.freelancer?.stellarAddress !== callerAddress) {
    throw new AppError(
      403,
      "Only the assigned freelancer can attach deliverables to this milestone",
    );
  }

  if (!UPLOADABLE_JOB_STATUSES.has(job.status)) {
    throw new AppError(
      400,
      DISALLOWED_JOB_STATUS_MESSAGES[job.status] ??
        `Cannot attach deliverables when job status is ${job.status}`,
    );
  }

  if (milestone.status === "RELEASED") {
    throw new AppError(400, "Cannot attach deliverables to an already released milestone");
  }

  if (milestone.status === "REFUNDED") {
    throw new AppError(400, "Cannot attach deliverables to a refunded or reclaimed milestone");
  }

  if (job.expiresAt && job.expiresAt.getTime() <= now.getTime()) {
    throw new AppError(400, "Cannot attach deliverables after the job has expired");
  }

  if (milestone.deadline && milestone.deadline.getTime() <= now.getTime()) {
    throw new AppError(400, "Cannot attach deliverables after the milestone deadline has passed");
  }
}

export async function resolveMilestoneById(milestoneId: string) {
  const milestone = await prisma.milestone.findUnique({
    where: { id: milestoneId },
    include: { job: { include: { freelancer: true, client: true } } },
  });
  if (!milestone) throw new AppError(404, "Milestone not found");
  return { job: milestone.job, milestone };
}

export async function resolveMilestoneByJobIndex(
  jobId: string,
  index: number,
  callerAddressForReadCheck?: string,
) {
  if (Number.isNaN(index)) throw new AppError(400, "Invalid milestone index");

  const job = await prisma.job.findUnique({
    where: { id: jobId },
    include: { freelancer: true, client: true },
  });
  if (!job) throw new AppError(404, "Job not found");

  if (callerAddressForReadCheck !== undefined) {
    await assertDeliverableReadAllowed(job, callerAddressForReadCheck);
  }

  const milestone = await prisma.milestone.findFirst({
    where: { jobId: job.id, index },
  });
  if (!milestone) throw new AppError(404, "Milestone not found");

  return { job, milestone };
}

async function resolveUploaderId(
  job: DeliverableJobContext,
  callerAddress: string,
): Promise<string> {
  if (job.freelancer?.id && job.freelancer.stellarAddress === callerAddress) {
    return job.freelancer.id;
  }
  const user = await prisma.user.findUnique({
    where: { stellarAddress: callerAddress },
    select: { id: true },
  });
  if (!user) throw new AppError(404, "User not found");
  return user.id;
}

const DELIVERABLE_INCLUDE = {
  uploadedBy: true,
  replaces: { select: { id: true, version: true, fileName: true } },
  replacedBy: { select: { id: true, version: true, fileName: true, createdAt: true } },
} as const;

export async function createMilestoneDeliverable(params: {
  job: DeliverableJobContext;
  milestone: DeliverableMilestoneContext;
  callerAddress: string;
  input: DeliverableInput;
  now?: Date;
}) {
  const { job, milestone, callerAddress, input, now = new Date() } = params;
  assertDeliverableUploadAllowed(job, milestone, callerAddress, now);
  const uploaderId = await resolveUploaderId(job, callerAddress);

  return prisma.$transaction(async (tx) => {
    const latest = await tx.deliverable.findFirst({
      where: { milestoneId: milestone.id },
      orderBy: { version: "desc" },
      select: { version: true },
    });
    const nextVersion = (latest?.version ?? 0) + 1;

    return tx.deliverable.create({
      data: {
        milestoneId: milestone.id,
        version: nextVersion,
        status: "CURRENT",
        fileName: input.fileName,
        fileUrl: input.fileUrl,
        fileSize: input.fileSize,
        fileType: input.fileType,
        description: input.description,
        uploadedById: uploaderId,
      },
      include: DELIVERABLE_INCLUDE,
    });
  });
}

export async function replaceMilestoneDeliverable(params: {
  job: DeliverableJobContext;
  milestone: DeliverableMilestoneContext;
  deliverableId: string;
  callerAddress: string;
  input: ReplaceDeliverableInput;
  now?: Date;
}) {
  const { job, milestone, deliverableId, callerAddress, input, now = new Date() } = params;
  assertDeliverableUploadAllowed(job, milestone, callerAddress, now);
  const uploaderId = await resolveUploaderId(job, callerAddress);

  return prisma.$transaction(async (tx) => {
    const target = await tx.deliverable.findFirst({
      where: { id: deliverableId, milestoneId: milestone.id },
    });
    if (!target) throw new AppError(404, "Deliverable not found");

    if (target.status !== "CURRENT") {
      throw new AppError(
        409,
        "Deliverable has already been superseded; refresh and replace the current version",
      );
    }

    if (input.expectedVersion !== undefined && target.version !== input.expectedVersion) {
      throw new AppError(409, "Deliverable version conflict; refresh and try again");
    }

    const updated = await tx.deliverable.updateMany({
      where: { id: target.id, status: "CURRENT" },
      data: { status: "SUPERSEDED", replacedAt: now },
    });
    if (updated.count !== 1) {
      throw new AppError(409, "Deliverable was concurrently replaced; please refresh");
    }

    const latest = await tx.deliverable.findFirst({
      where: { milestoneId: milestone.id },
      orderBy: { version: "desc" },
      select: { version: true },
    });
    const nextVersion = (latest?.version ?? target.version) + 1;

    return tx.deliverable.create({
      data: {
        milestoneId: milestone.id,
        version: nextVersion,
        status: "CURRENT",
        replacesId: target.id,
        fileName: input.fileName,
        fileUrl: input.fileUrl,
        fileSize: input.fileSize,
        fileType: input.fileType,
        description: input.description,
        uploadedById: uploaderId,
      },
      include: DELIVERABLE_INCLUDE,
    });
  });
}

export async function assertDeliverableReadAllowed(
  job: DeliverableJobContext,
  callerAddress: string,
): Promise<void> {
  const isParticipant =
    job.client?.stellarAddress === callerAddress ||
    job.freelancer?.stellarAddress === callerAddress;

  if (!isParticipant && !isListed(callerAddress, await getArbitratorPanel())) {
    throw new AppError(403, "Access denied: you must be the client, freelancer, or arbitrator");
  }
}

export async function listMilestoneDeliverables(params: {
  job: DeliverableJobContext;
  milestone: DeliverableMilestoneContext;
  callerAddress: string;
  status?: DeliverableStatus;
}) {
  const { job, milestone, callerAddress, status } = params;
  await assertDeliverableReadAllowed(job, callerAddress);

  return prisma.deliverable.findMany({
    where: {
      milestoneId: milestone.id,
      ...(status ? { status } : {}),
    },
    include: DELIVERABLE_INCLUDE,
    orderBy: [{ version: "desc" }, { createdAt: "desc" }],
  });
}
