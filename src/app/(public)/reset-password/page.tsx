import { AuthShell } from "@/components/auth/AuthShell";
import { ResetPasswordForm } from "@/components/auth/ResetPasswordForm";

/**
 * Password-reset redemption page. The token in the link is the
 * credential — single-use, expires after 1 hour, only its hash is
 * stored (src/server/services/password-reset.ts). Resetting revokes
 * every session and never disables MFA.
 */
export default async function ResetPasswordPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: string }>;
}) {
  const { token } = await searchParams;
  return (
    <AuthShell
      title="Reset password"
      subtitle="Choose a new password for your account."
    >
      <ResetPasswordForm token={token ?? ""} />
    </AuthShell>
  );
}
