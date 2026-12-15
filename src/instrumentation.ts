import type { Instrumentation } from "next";

/**
 * Server error logging (Next.js instrumentation hook). Fires for
 * unhandled errors in renders, route handlers, server actions and
 * proxy — the paths that never reach apiErrorResponse. Logs the
 * error with its route context to stderr (container logs); no
 * external error-tracking service is configured in this deployment.
 * Request headers are deliberately not logged (they carry cookies).
 */
export const onRequestError: Instrumentation.onRequestError = (
  error,
  request,
  context,
) => {
  console.error(
    `Unhandled server error: ${request.method} ${request.path} ` +
      `(${context.routerKind} ${context.routeType} ${context.routePath})`,
    error,
  );
};
