import { requireActor } from "@/lib/auth/permissions";
import { CreateBatchPage } from "@/components/deliveries/pages";

export default async function Page({ searchParams }: {
  searchParams: Promise<{ kind?: string; warehouseId?: string; orderId?: string }>;
}) {
  const params = await searchParams;
  const actor = await requireActor();
  return <CreateBatchPage actor={actor} basePath="/warehouse" initialPickup={params.kind === "PICKUP"} warehouseId={params.warehouseId} orderId={params.orderId} />;
}
