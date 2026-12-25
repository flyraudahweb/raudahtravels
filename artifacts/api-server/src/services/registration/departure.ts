import { type db, packageDatesTable } from "@workspace/db";
import { eq } from "drizzle-orm";

// Package departures are date-only values for the Nigerian departure city.
const calendar = new Intl.DateTimeFormat("sv-SE", { timeZone: "Africa/Lagos" });

// Call after checking for an existing checkout, inside the booking transaction.
// A shared lock keeps the selected flight open until the reservation commits.
export async function departureAvailable(
  tx: Pick<typeof db, "select">,
  packageId: string,
  packageType: string,
  dateId: string,
) {
  const [flight] = await tx.select().from(packageDatesTable)
    .where(eq(packageDatesTable.id, dateId)).for("share");
  return !!flight && flight.status === "open" &&
    flight.outbound >= calendar.format(new Date()) && flight.returnDate >= flight.outbound &&
    (flight.packageId === packageId || (flight.packageId === null && packageType === "umrah"));
}

export const unavailableDeparture = "This flight schedule is no longer available. Choose another departure.";
