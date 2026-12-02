/** Preserve line boundaries while making terminal and bidi controls visible. */
export function sanitizeReplDisplayText(text: string): string {
  return text
    .replace(/\r\n?|[\u2028\u2029]/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Bidi_Control}]/gu, '�')
}
