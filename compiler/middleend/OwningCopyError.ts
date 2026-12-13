import { CompilerError, type SourceLocation } from "../common/CompilerError";

export const OWNING_VALUE_COPIED_CODE = "BPL_OWNING_VALUE_COPIED";

/**
 * Aggregates are copied bitwise and there are no move semantics, so copying a
 * value that owns a destructor would release its resource twice, and
 * replacing one would not release the old resource at all.
 */
export function owningCopyError(
  owner: string,
  position: string,
  replaces: boolean,
  location: SourceLocation,
): CompilerError {
  return new CompilerError(
    replaces
      ? `Cannot assign owning '${owner}' ${position}: replacement cleanup is not supported`
      : `Cannot copy '${owner}', which has an '@[auto_destroy]' destructor, ${position}`,
    replaces
      ? "Initialize an owning value in its declaration instead of replacing existing owning storage."
      : "Copying it would leave two owners and free the same resource twice. Pass a pointer to it, or produce a new value instead of copying this one.",
    location,
    OWNING_VALUE_COPIED_CODE,
  );
}
