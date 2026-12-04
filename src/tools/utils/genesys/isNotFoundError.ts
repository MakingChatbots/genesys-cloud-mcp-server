/**
 * Checks if an object is a Not Found error.
 */
export function isNotFoundError(obj: unknown): boolean {
  if (typeof obj === "object" && obj !== null) {
    const error = obj as { status?: number };

    return error.status === 404;
  }
  return false;
}
