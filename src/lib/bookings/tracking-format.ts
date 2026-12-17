export const TRACKING_ID_PATTERN = /^BLA-\d{10}$/;

export function luhnCheckDigit(payloadDigits: string): number {
  // Compute the digit that makes the full number pass Luhn: walking the
  // payload right-to-left, double every digit at an odd offset from the
  // right (the check digit itself occupies offset 0 and is not doubled).
  let sum = 0;
  const digits = payloadDigits.split("").map(Number);
  for (let i = 0; i < digits.length; i++) {
    let d = digits[digits.length - 1 - i];
    if (i % 2 === 0) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return (10 - (sum % 10)) % 10;
}

export function isValidTrackingId(value: string): boolean {
  if (!TRACKING_ID_PATTERN.test(value)) return false;
  const digits = value.slice(4);
  const payload = digits.slice(0, 9);
  return luhnCheckDigit(payload) === Number(digits[9]);
}
