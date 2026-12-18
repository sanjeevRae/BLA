import { requireActor } from "@/lib/auth/permissions";
import { BookingCreatePage } from "@/components/bookings/pages";

export default async function Page() {
  return <BookingCreatePage actor={await requireActor()} basePath="/staff" />;
}
