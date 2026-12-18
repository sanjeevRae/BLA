import { requireActor } from "@/lib/auth/permissions";
import { DeliveryBatchDetailPage } from "@/components/deliveries/pages";

export default async function Page({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ orderId?: string }>;
}) {
  const actor = await requireActor();
  const { id } = await params;
  return <DeliveryBatchDetailPage actor={actor} basePath="/warehouse" batchId={id} orderId={(await searchParams).orderId} />;
}
