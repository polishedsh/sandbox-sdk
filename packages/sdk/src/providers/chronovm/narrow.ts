/**
 * Type guards for decoded ChronoVM JSON, modelled on the E2B adapter's `narrow.ts`. Kept in the
 * adapter so it depends on nothing but `/provider` and `../../shared/*`. Every guard checks the
 * value it is handed, so no unchecked `as` casts appear anywhere in this package.
 */
import type { JsonValue } from "../../provider.js";
import { isNumber, isObject, isString } from "../../shared/narrow.js";

export { isNumber, isObject, isString };

/** A JSON array, narrowed so its members can be guarded one by one. */
export const isArray = (value: JsonValue | undefined): value is JsonValue[] =>
  Array.isArray(value);

/** A non-empty string, which is what an ID field must be to be usable. */
export const isNonEmptyString = (value: unknown): value is string =>
  isString(value) && value.length > 0;

/** A finite number, such as a size or a timestamp in milliseconds. */
export const isFiniteNumber = (value: unknown): value is number =>
  isNumber(value) && Number.isFinite(value);

/** A whole number of 0 or more, such as an exit code, a vCPU count or a memory size in MiB. */
export const isWholeNumber = (value: unknown): value is number =>
  isFiniteNumber(value) && Number.isSafeInteger(value) && value >= 0;

/** ChronoVM answers errors as `{ "error": "..." }`; only a plain-string message is ever kept. */
export const isErrorMessage = (value: unknown): value is string =>
  isNonEmptyString(value) && value.length <= 500;