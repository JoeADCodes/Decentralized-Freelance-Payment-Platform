import { Router } from "express";
import type { DeliverableStatus } from "@prisma/client";
import { requireAuth } from "../middleware/auth";
import { validate } from "../middleware/validate";
import { createDeliverableSchema, replaceDeliverableSchema } from "../lib/schemas";
import {
  createMilestoneDeliverable,
  listMilestoneDeliverables,
  replaceMilestoneDeliverable,
  resolveMilestoneById,
  type DeliverableInput,
  type ReplaceDeliverableInput,
} from "../lib/deliverables";

export const milestonesRouter = Router();

// POST /api/milestones/:id/deliverables
milestonesRouter.post(
  "/:id/deliverables",
  requireAuth,
  validate(createDeliverableSchema),
  async (req, res, next) => {
    try {
      const { job, milestone } = await resolveMilestoneById(req.params.id);
      const deliverable = await createMilestoneDeliverable({
        job,
        milestone,
        callerAddress: res.locals.stellarAddress,
        input: req.body as DeliverableInput,
      });

      res.status(201).json(deliverable);
    } catch (err) {
      next(err);
    }
  },
);

// POST /api/milestones/:id/deliverables/:deliverableId/replace
milestonesRouter.post(
  "/:id/deliverables/:deliverableId/replace",
  requireAuth,
  validate(replaceDeliverableSchema),
  async (req, res, next) => {
    try {
      const { job, milestone } = await resolveMilestoneById(req.params.id);
      const deliverable = await replaceMilestoneDeliverable({
        job,
        milestone,
        deliverableId: req.params.deliverableId,
        callerAddress: res.locals.stellarAddress,
        input: req.body as ReplaceDeliverableInput,
      });

      res.status(201).json(deliverable);
    } catch (err) {
      next(err);
    }
  },
);

// GET /api/milestones/:id/deliverables
milestonesRouter.get("/:id/deliverables", requireAuth, async (req, res, next) => {
  try {
    const { job, milestone } = await resolveMilestoneById(req.params.id);
    const statusParam =
      req.query.status === "CURRENT" || req.query.status === "SUPERSEDED"
        ? (req.query.status as DeliverableStatus)
        : undefined;

    const deliverables = await listMilestoneDeliverables({
      job,
      milestone,
      callerAddress: res.locals.stellarAddress,
      status: statusParam,
    });

    res.json(deliverables);
  } catch (err) {
    next(err);
  }
});
