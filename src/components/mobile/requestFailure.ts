// A network error can arrive after the server has committed the write.
export function unknownOutcome() {
  return {
    success: false as const,
    error: "We couldn’t confirm the update. Check the latest record before trying again.",
  };
}
