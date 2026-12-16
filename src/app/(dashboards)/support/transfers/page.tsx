import { requireActor } from "@/lib/auth/permissions";
import { TransfersListPage } from "@/components/transfers/pages";

/** Support transfer reads (transfer.read_all), read-only. */
export default async function Page() {
  const actor = await requireActor();
  return <TransfersListPage actor={actor} basePath="/support" />;
}
