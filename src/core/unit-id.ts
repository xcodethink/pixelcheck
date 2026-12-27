/**
 * What a persona's or a scenario's id may look like. The two name the
 * folder a unit's files go to (`<run>/<persona>__<scenario>/`), so an id
 * must be a plain file name: a persona or scenario file someone else wrote
 * could otherwise place files outside the report folder.
 */

import { z } from "zod";

const UNIT_ID = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,79}$/;

export const UnitIdSchema = z
  .string()
  .refine((id) => UNIT_ID.test(id), {
    message:
      'use only letters, digits, "-", "_" and "."; it cannot start with "." and holds 1 to 80 characters',
  });

/** `id` as part of a file name: a path separator in it cannot lead elsewhere. */
export function fileNamePart(id: string): string {
  return id.replace(/[\\/]/g, "_");
}
