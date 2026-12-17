// A network error can arrive after the server has committed the write.
export function unknownOutcome() {
  return {
    success: false as const,
    error: "Update unconfirmed. Check the latest record before retrying.",
  };
}
