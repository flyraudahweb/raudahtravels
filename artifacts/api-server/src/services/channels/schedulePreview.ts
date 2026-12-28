import { aircraft } from "../../lib/aircraft";
import type { OutboundReply } from "./ChannelAdapter";
import { otaAppOrigin } from "../ota/appOrigin";

// Keep the original controls. Only retry as text on an explicit media rejection,
// never on a timeout or ambiguous delivery.
export async function sendSchedulePreview(
  reply: OutboundReply,
  text: string,
  send: (photo?: string) => Promise<void>,
) {
  if (
    reply.schedulePreview &&
    text.length <= 1024 &&
    process.env.CHANNEL_SCHEDULE_PHOTOS !== "false"
  ) {
    const origin = otaAppOrigin() || "https://flyraudah.com.ng";
    try {
      await send(origin + "/schedules/" + aircraft(reply.scheduleAirline) + ".jpg");
      return;
    } catch (error) {
      if (
        !(
          error instanceof Error &&
          /^(Telegram|Twilio|WhatsApp) send failed: HTTP (400|415|422)\b/.test(
            error.message,
          )
        )
      )
        throw error;
    }
  }
  await send();
}
