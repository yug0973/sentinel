/** Projects (§8.2): the owner's grouping of monitors and status pages. */
import { z } from "zod";
import { slugSchema, timestampSchema } from "./primitives.js";

const projectNameSchema = z.string().trim().min(1).max(100);

export const createProjectBodySchema = z.object({ name: projectNameSchema, slug: slugSchema });

export const patchProjectBodySchema = z.object({
  name: projectNameSchema.optional(),
  slug: slugSchema.optional(),
});

export const projectSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    slug: z.string(),
    createdAt: timestampSchema,
  })
  .meta({ id: "Project" });

export type Project = z.infer<typeof projectSchema>;
