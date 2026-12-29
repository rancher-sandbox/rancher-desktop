/**
 * Parse JSON that can contain credentials.
 * @param text The JSON text.
 * @param source Where the text comes from, for the error message.
 */
export function parseJSONWithCredentials(text: string, source: string): any {
  try {
    return JSON.parse(text);
  } catch {
    // The original error can quote the text, and callers log errors.
    throw new Error(`${ source } is not valid JSON`);
  }
}
