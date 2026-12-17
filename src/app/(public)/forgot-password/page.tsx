import { AuthShell } from "@/components/auth/AuthShell";
import { ForgotPasswordForm } from "@/components/auth/ForgotPasswordForm";

/**
 * Forgot-password request page. The response is always generic — the
 * page never reveals whether an account exists for the email entered.
 * Only the account email receives the reset link.
 */
export default function ForgotPasswordPage() {
  return (
    <AuthShell
      title="Forgot password"
      subtitle="Enter your account email and we will send you a reset link."
    >
      <ForgotPasswordForm />
    </AuthShell>
  );
}
