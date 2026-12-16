import { requireActor } from "@/lib/auth/permissions";
import { TransferDetailPage } from "@/components/transfers/pages";

/** Support transfer detail (transfer.read_all). Action controls in
 *  the shared component are permission-gated; Support holds none of
 *  the transfer write permissions, so this renders read-only. */
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const actor = await requireActor();
  const { id } = await params;
  return <TransferDetailPage actor={actor} basePath="/support" transferId={id} />;
}
