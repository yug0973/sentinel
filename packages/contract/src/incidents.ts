/** Incidents, their public updates and notification deliveries (§5, §6, §8.2). */
import {
  DELIVERY_STATUSES,
  ERROR_CLASSES,
  INCIDENT_SEVERITIES,
  INCIDENT_STATUSES,
  INCIDENT_UPDATE_STATUSES,
  NOTIFICATION_EVENT_TYPES,
} from "@sentinel/core/domain";
import { z } from "zod";
import { pageQuerySchema, timestampSchema } from "./primitives.js";

export const incidentSchema = z
  .object({
    id: z.uuid(),
    monitorId: z.uuid(),
    status: z.enum(INCIDENT_STATUSES),
    severity: z.enum(INCIDENT_SEVERITIES),
    startedAt: timestampSchema,
    resolvedAt: timestampSchema.nullable(),
    durationSeconds: z.int().nullable(),
    causeErrorClass: z.enum(ERROR_CLASSES).nullable(),
    causeMessage: z.string().nullable(),
    acknowledgedAt: timestampSchema.nullable(),
    escalationCount: z.int(),
  })
  .meta({ id: "Incident" });

export const incidentUpdateSchema = z
  .object({
    id: z.uuid(),
    status: z.enum(INCIDENT_UPDATE_STATUSES),
    message: z.string(),
    createdAt: timestampSchema,
  })
  .meta({ id: "IncidentUpdate" });

export const deliverySchema = z
  .object({
    id: z.uuid(),
    incidentId: z.uuid(),
    channelId: z.uuid(),
    eventType: z.enum(NOTIFICATION_EVENT_TYPES),
    sequence: z.int().describe("0 for a state change; n for the n-th escalation reminder."),
    status: z.enum(DELIVERY_STATUSES),
    attempts: z.int(),
    lastError: z.string().nullable(),
    deliverAfter: timestampSchema,
    deliveredAt: timestampSchema.nullable(),
    createdAt: timestampSchema,
  })
  .meta({ id: "Delivery" });

export const incidentMonitorSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  target: z.string(),
});

export const incidentDetailSchema = z
  .object({
    incident: incidentSchema,
    monitor: incidentMonitorSchema,
    updates: z.array(incidentUpdateSchema).describe("Oldest first."),
    deliveries: z.array(deliverySchema).describe("Newest first."),
  })
  .meta({ id: "IncidentDetail" });

export const incidentPageQuerySchema = pageQuerySchema.extend({
  status: z.enum(INCIDENT_STATUSES).optional(),
});

const updateMessageSchema = z.string().trim().min(1).max(5000);

export const postIncidentUpdateBodySchema = z.object({
  status: z.enum(INCIDENT_UPDATE_STATUSES),
  message: updateMessageSchema,
});

export const postIncidentUpdateResponseSchema = z.object({
  incident: incidentSchema,
  update: incidentUpdateSchema,
});

export const resolveIncidentBodySchema = z
  .object({ message: updateMessageSchema.optional() })
  .nullish()
  .describe("Optional public note; a default one is posted without it.");

export type Incident = z.infer<typeof incidentSchema>;
export type IncidentUpdate = z.infer<typeof incidentUpdateSchema>;
export type Delivery = z.infer<typeof deliverySchema>;
export type IncidentDetail = z.infer<typeof incidentDetailSchema>;
