# Delivery code (OTP) door flow and the SMS decision

## How the code reaches the recipient today (free)

1. When the rider confirms pickup, a 6-digit delivery code is generated
   per assignment. Only its hash is stored on the assignment; the
   plaintext lives in a recipient-addressed `DELIVERY_OTP` notification
   row until it is delivered, locked, superseded, or expired, and is
   then scrubbed.
2. The rider, warehouse staff, vendor, and support **never see the
   code**. No rider/staff/vendor response contains it.
3. The recipient reads the code themselves on the public tracking
   page: open `/track/<trackingId>`, enter the recipient phone number
   from the booking, and the live code is shown while the parcel is
   out for delivery. Phone verification, per-code lockout, and per-IP
   failure budgets guard that view.
4. Staff, the vendor, support, or the rider can send the recipient
   the tracking link through a free WhatsApp deep link (`wa.me`)
   from the booking detail or the rider's assignment. The message
   contains the tracking link and instructions only — never the code.
5. At the door, the recipient tells the rider the code and the rider
   enters it to confirm delivery. The recipient is told, in the
   WhatsApp message and on the tracking page, to share the code only
   at the door and never by phone or message in advance. BLA staff
   will never ask for it in advance.
6. If the code expires or locks, the rider issues a new code from
   the assignment ("New delivery code"); the recipient re-enters
   their phone number on the tracking page to see the fresh code.

## What does not happen today

- No SMS is sent. The notification system records an SMS-channel row
  as `NOT_SENT_NO_PROVIDER` because no SMS provider is connected.
  UI copy must not claim a code was "sent" to the recipient.
- WhatsApp delivery is manual: the deep link opens WhatsApp with a
  prefilled message; a person taps send. There is no WhatsApp
  Business API automation in BLA.

## Future paid decision (needs Meena's approval)

Sending the code (or the tracking link) automatically by SMS would
close the gap for recipients without WhatsApp or data, but it is a
paid, per-message service and needs:

- a chosen provider and per-message price for Nepal numbers,
- sender ID / registration requirements with the provider,
- a monthly budget cap and per-parcel message limit (generation,
  regeneration, and reminder messages each cost money),
- a decision on content: tracking link only (safer, code stays
  behind phone verification) versus the code itself in SMS
  (convenient, but anyone holding the phone/SIM sees it and SMS is
  not a secure channel).

Recommendation until that decision is made: keep the free flow
above — WhatsApp deep link plus the phone-verified tracking page —
and do not add a paid provider, API keys, or automated messaging.
