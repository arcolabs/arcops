export function threadHasExternalParticipant(
  existingParticipants: string[],
  inboundFromEmail: string,
): boolean {
  const from = inboundFromEmail.trim().toLowerCase();
  return (
    Boolean(from) &&
    existingParticipants.some((participant) => participant.trim().toLowerCase() === from)
  );
}
