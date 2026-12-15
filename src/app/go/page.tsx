import { redirect } from "next/navigation";

import { getActorContext } from "@/lib/auth/permissions";

/**
 * Post-login router. The landing decision is made server-side from the
 * current database roles (docs/security-architecture.md §2) — never from
 * client-side state like the legacy localStorage routing.
 */
export default async function GoPage() {
  // A transient DB failure here must not strand the user on an
  // error page right after login — send them back to /login, which
  // re-resolves the session cleanly. Auth is not weakened: no
  // actor, no dashboard.
  let actor;
  try {
    actor = await getActorContext();
  } catch {
    redirect("/login");
  }
  if (!actor) redirect("/login");
  if (actor.mustChangePassword) redirect("/set-password");
  // Phase 10 (F13): MFA obligations route before the role landing.
  if (actor.mfaEnrolmentRequired) redirect("/mfa-setup");
  if (actor.mfaPending) redirect("/login/mfa");
  redirect(actor.landingPath);
}
