// Converts optional boolean query values into true or false and rejects malformed values.

import { InvalidInputError } from "./errors";

export function optionalBoolean(value: unknown, name: string): boolean {
  if (value === undefined || value === false || value === "false") return false;
  if (value === true || value === "true") return true;
  throw new InvalidInputError(`${name} must be true or false.`);
}
